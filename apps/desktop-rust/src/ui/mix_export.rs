use super::*;
use crate::{audio::mix_export, store::Store};
use anyhow::{Context as _, Result, ensure};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
};
use tempfile::NamedTempFile;

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum Format {
    M4a,
    Mp3,
    #[default]
    Wav,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Mp3 => "mp3",
            Self::M4a => "m4a",
        }
    }
}

struct Job {
    cancel: Arc<AtomicBool>,
    progress: Arc<AtomicUsize>,
    result: mpsc::Receiver<Result<Option<PathBuf>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Job {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
        self.task.abort();
    }
}

#[derive(Default)]
pub(super) struct Dialog {
    glass: appearance::glass::Glass,
    name: String,
    format: Format,
    tracks: Vec<Track>,
    error: String,
    saved: Option<PathBuf>,
    job: Option<Job>,
}

impl Mora {
    pub(super) fn open_mix_export(&mut self) {
        if let lists::View::Playlist(p) = &self.lists.view {
            self.shell.mix_export = Some(Dialog {
                name: p.name.clone(),
                tracks: self.results.clone(),
                ..Default::default()
            });
        }
    }

    pub(crate) fn mix_export_panel(&mut self, ctx: &Context) {
        let Some(dialog) = &mut self.shell.mix_export else {
            return;
        };
        let id = Id::new("mix-export");
        if dialog.glass.prepare(ctx, id, 10) {
            return;
        }
        let mut close = false;
        let mut start = false;
        let c = palette(ctx);
        let response = lists::dialog::modal(ctx, id).show(ctx, |ui| {
            ui.set_width(408.);
            ui.spacing_mut().item_spacing.y = 0.;
            lists::dialog::top_wash(ui, 408.);
            let r = row(ui, 408., 32.);
            display(ui, r.left_center(),"Экспорт DJ-микса",20., c.primary,408.);
            ui.add_space(16.);
            ui.label(RichText::new(format!("Сведём весь плейлист «{}» в единый непрерывный микс с DJ-переходами из настроек AutoMix.", dialog.name)).color(c.text).size(14.));
            ui.add_space(18.);
            if let Some(job) = &dialog.job {
                ctx.request_repaint_after(std::time::Duration::from_millis(100));
                match job.result.try_recv() {
                    Ok(outcome) => {
                        dialog.job = None;
                        match outcome {
                            Ok(path) => dialog.saved = path,
                            Err(e) => dialog.error = format!("{e:#}"),
                        }
                    }
                    Err(mpsc::TryRecvError::Disconnected) => {
                        dialog.error = "Экспорт остановлен".into();
                        dialog.job = None;
                    }
                    Err(mpsc::TryRecvError::Empty) => {
                        let n = job.progress.load(Ordering::Relaxed);
                        let count = dialog.tracks.len();
                        let label = if n == 0 { "Выберите файл…".into() } else if n > count { "Сохраняем микс…".into() } else { format!("Сводим трек {n} из {count}…") };
                        ui.add(ProgressBar::new(n as f32 / (count+1) as f32).text(label));
                    }
                }
            }
            if let Some(path) = &dialog.saved {
                ui.label(RichText::new("Микс сохранён").color(c.accent));
                ui.label(path.display().to_string());
            } else if dialog.job.is_none() {
                ui.horizontal(|ui| {
                    for (fmt, name, width) in [(Format::M4a,"M4A (AAC)",100.),(Format::Mp3,"MP3",56.),(Format::Wav,"WAV (без сжатия)",142.)] {
                        let r = row(ui,width,34.);
                        if solid_button(ui,r,name,"",name,dialog.format==fmt,true) {
                            dialog.format=fmt;
                            dialog.error.clear();
                        }
                    }
                });
                if dialog.format != Format::Wav {
                    ui.add_space(7.);
                    ui.label(RichText::new("Для сжатия нужен установленный FFmpeg.").color(c.muted).size(12.));
                }
                if !dialog.error.is_empty() {
                    ui.add_space(9.);
                    ui.colored_label(rgb(0xf97b86), &dialog.error);
                }
            }
            ui.add_space(16.);
            let r=row(ui,408.,42.);
            let running = dialog.job.is_some();
            let ready = dialog.saved.is_some();
            let offset=if running || ready {0.} else {149.};
            close=solid_button(ui,rect(r.right_top()-vec2(offset+104.,0.),104.,42.),"close-export","",if running {"Отменить"} else {"Закрыть"},false,true);
            if !running && !ready {
                start=solid_button(ui,rect(r.right_top()-vec2(139.,0.),139.,42.),"start-export","","Собрать файл",true,true);
            }
        });
        if close || response.should_close() {
            self.shell.mix_export = None;
        } else if start {
            if let Err(e) = dialog.start(&self.store, self.player.mix.clone()) {
                dialog.error = e.to_string();
            }
        }
    }
}

impl Dialog {
    fn start(&mut self, db: &Store, settings: Value) -> Result<()> {
        ensure!(self.tracks.len() >= 2, "Для микса нужно минимум два трека");
        for t in &self.tracks {
            ensure!(
                matches!(t.source, crate::library::Source::File(_)),
                "«{}» недоступен для экспорта. В микс можно сохранить только локальные файлы.",
                t.title
            );
        }
        let db = db.mix_reader()?;
        let tracks = self.tracks.clone();
        let fmt = self.format;
        let title = self
            .name
            .replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_");
        self.error.clear();
        let (tx, result) = mpsc::channel();
        let cancel = Arc::new(AtomicBool::new(false));
        let progress = Arc::new(AtomicUsize::new(0));
        let stop = cancel.clone();
        let done = progress.clone();
        let task = tokio::spawn(async move {
            let result = async {
                let ext = fmt.extension();
                let file = rfd::AsyncFileDialog::new()
                    .add_filter(ext.to_uppercase(), &[ext])
                    .set_file_name(format!("{title}.{ext}"))
                    .save_file()
                    .await;
                let Some(file) = file else { return Ok(None) };
                let mut path = file.path().to_path_buf();
                if path.extension().is_none() {
                    path.set_extension(ext);
                }
                ensure!(
                    path.extension()
                        .is_some_and(|x| x.eq_ignore_ascii_case(ext)),
                    "Выберите файл с расширением .{ext}"
                );
                ensure!(!path.exists(), "Файл уже существует. Выберите новое имя.");
                let dir = path.parent().context("Не удалось определить папку")?;
                let temp = NamedTempFile::new_in(dir)?;
                let wav = tokio::task::spawn_blocking(move || {
                    let result = mix_export::render(&tracks, &db, &settings, temp, &stop, |idx| {
                        done.store(idx + 1, Ordering::Relaxed)
                    });
                    done.store(tracks.len() + 1, Ordering::Relaxed);
                    result
                })
                .await??;
                let result = if fmt == Format::Wav {
                    wav
                } else {
                    let output = NamedTempFile::new_in(dir)?;
                    transcode(&wav, &output, fmt).await?;
                    output
                };
                result.persist_noclobber(&path)?;
                Ok(Some(path))
            }
            .await;
            let _ = tx.send(result);
        });
        self.job = Some(Job {
            cancel,
            progress,
            result,
            task,
        });
        Ok(())
    }
}

async fn transcode(input: &NamedTempFile, dest: &NamedTempFile, format: Format) -> Result<()> {
    let args = match format {
        Format::Mp3 => ["libmp3lame", "-b:a", "320k", "-f", "mp3"],
        Format::M4a => ["aac", "-b:a", "256k", "-f", "ipod"],
        Format::Wav => unreachable!(),
    };
    let exe = std::env::current_exe()
        .ok()
        .and_then(|p| Some(p.parent()?.join("resources/ffmpeg/ffmpeg.exe")))
        .filter(|p| cfg!(windows) && p.is_file())
        .unwrap_or_else(|| "ffmpeg".into());
    let mut ffmpeg = tokio::process::Command::new(exe);
    #[cfg(windows)]
    ffmpeg.creation_flags(0x08000000);
    let status = ffmpeg
        .kill_on_drop(true)
        .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i"])
        .arg(input.path())
        .arg("-c:a")
        .args(args)
        .arg(dest.path())
        .status()
        .await
        .context("Не удалось запустить FFmpeg. Выберите WAV или установите FFmpeg")?;
    ensure!(status.success(), "Ошибка FFmpeg при сжатии файла");
    Ok(())
}
