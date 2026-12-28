//! Folder monitoring uses the same importer as drag-and-drop. A new scan
//! waits for the current batch, so manual imports and timers cannot race.
use super::*;
use ::time::OffsetDateTime;
use std::time::Instant;

const INTERVAL: Duration = Duration::from_secs(60);
type Selection = Result<PathBuf, String>;

struct Folder {
    path: PathBuf,
    scanned: Option<OffsetDateTime>,
    running: bool,
}

#[derive(Default)]
pub(super) struct Folders {
    items: Vec<Folder>,
    input: String,
    message: String,
    picker: Option<mpsc::Receiver<Selection>>,
    next: Option<Instant>,
}

fn validate(path: PathBuf) -> Selection {
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    if !path.is_dir() {
        return Err(crate::i18n::tr("Укажите папку с музыкой.", "Choose a music folder.").into());
    }
    if path.to_str().is_none() {
        return Err(crate::i18n::tr("Не удалось сохранить путь. Выберите папку с именем в UTF-8.", "Could not save path. Choose a folder with a UTF-8 name.").into());
    }
    Ok(path)
}

impl Folders {
    pub(super) fn restore(settings: &Value) -> Self {
        let mut state = Self::default();
        for path in settings
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let path = PathBuf::from(path);
            if path.is_absolute() {
                state.add(path);
            }
        }
        state
    }

    fn add(&mut self, path: PathBuf) -> bool {
        if self.items.iter().any(|f| f.path == path) {
            self.message = crate::i18n::tr("Эта папка уже отслеживается.", "This folder is already watched.").into();
            return false;
        }
        self.message.clear();
        self.input.clear();
        self.items.push(Folder {
            path,
            scanned: None,
            running: false,
        });
        true
    }

    fn select(&mut self, ctx: &Context, browse: bool) {
        let (tx, rx) = mpsc::channel();
        self.picker = Some(rx);
        self.message.clear();
        let input = self.input.trim().to_owned();
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let path = if browse {
                rfd::AsyncFileDialog::new()
                    .set_title(crate::i18n::tr("Отслеживать папку с музыкой", "Watch music folder"))
                    .pick_folder()
                    .await
                    .map(|p| p.path().to_owned())
            } else {
                Some(input.into())
            };
            if let Some(path) = path {
                let folder = tokio::task::spawn_blocking(move || validate(path))
                    .await
                    .unwrap_or_else(|e| Err(e.to_string()));
                let _ = tx.send(folder);
            }
            drop(tx);
            ctx.request_repaint();
        });
    }

    fn poll(&mut self) -> bool {
        let Some(rx) = &self.picker else {
            return false;
        };
        let res = rx.try_recv();
        if matches!(res, Err(mpsc::TryRecvError::Empty)) {
            return false;
        }
        self.picker = None;
        match res {
            Ok(Ok(path)) => self.add(path),
            Ok(Err(message)) => {
                self.message = message;
                false
            }
            Err(_) => false,
        }
    }

    fn due(&mut self, now: Instant) -> Vec<PathBuf> {
        let all = self.next.is_none_or(|next| now >= next);
        if all {
            self.next = Some(now + INTERVAL);
        }
        self.items
            .iter_mut()
            .filter_map(|folder| {
                if folder.running {
                    folder.running = false;
                    folder.scanned = Some(
                        OffsetDateTime::now_local().unwrap_or_else(|_| OffsetDateTime::now_utc()),
                    );
                }
                if all || folder.scanned.is_none() {
                    folder.running = true;
                    Some(folder.path.clone())
                } else {
                    None
                }
            })
            .collect()
    }

    pub(super) fn show(&mut self, ui: &mut Ui, tracks: &[Track]) -> bool {
        let c = palette(ui.ctx());
        let mut remove = None;
        group(ui, crate::i18n::tr("Отслеживаемые папки", "Watched folders"), |ui| {
            setting(
                ui,
                crate::i18n::tr("Добавить папку", "Add folder"),
                crate::i18n::tr("Укажите путь на диске или выберите папку в проводнике.", "Enter a path or browse for a folder."),
                0.,
            );
            let active = self.picker.is_none();
            let w = ui.available_width() - 30.;
            let inline = w >= 416.;
            let area = row(ui, ui.available_width(), if inline { 60. } else { 102. });
            let p = area.min + vec2(15., 0.);
            let field = rect(p, if inline { w - 230. } else { w }, 44.);
            let mut input = ui.new_child(UiBuilder::new().max_rect(field));
            let placeholder = if cfg!(windows) {
                r"Например, D:\Music"
            } else {
                crate::i18n::tr("Например, /home/user/Music", "e.g. /home/user/Music")
            };
            let response = entry(
                &mut input,
                crate::i18n::tr("Путь к отслеживаемой папке", "Watched folder path"),
                placeholder,
                &mut self.input,
                active,
                false,
            );
            let submit = response.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
            let p = if inline {
                field.right_top() + vec2(8., 5.)
            } else {
                field.left_bottom() + vec2(0., 8.)
            };
            if solid_button(
                ui,
                rect(p, 112., 34.),
                "pick-watch",
                icon::FOLDER_PLUS,
                crate::i18n::tr("Выбрать…", "Browse…"),
                false,
                active,
            ) {
                self.select(ui.ctx(), true);
            }
            let can_add = active && !self.input.trim().is_empty();
            if solid_button(
                ui,
                rect(p + vec2(120., 0.), 102., 34.),
                "add-watch",
                "",
                crate::i18n::tr("Добавить", "Add"),
                true,
                can_add,
            ) || can_add && submit
            {
                self.select(ui.ctx(), false);
            }
            if !self.message.is_empty() {
                setting(ui, crate::i18n::tr("Не удалось добавить папку", "Could not add folder"), &self.message, 0.);
            }
            for (i, folder) in self.items.iter_mut().enumerate() {
                ui.push_id(&folder.path, |ui| {
                    let count = tracks.iter().filter(|t| t.available && matches!(&t.source,library::Source::File(path) if path.starts_with(&folder.path))).count();
                    let mut status = home::count_text(count);
                    if folder.running || folder.scanned.is_none() {
                        status.push_str(crate::i18n::tr(" · проверяем…", " · scanning…"));
                    } else if let Some(last) = folder.scanned {
                        status.push_str(&crate::i18n::format_tr!(" · проверена {:02}:{:02}", " · scanned at {:02}:{:02}",last.hour(),last.minute()));
                    }
                    let name = folder.path.to_string_lossy();
                    let r = setting(ui, name.strip_prefix(r"\\?\").unwrap_or(&name), &status, 78.);
                    if icon_button(ui,r.center()-vec2(20.,0.),crate::i18n::tr("Пересканировать", "Rescan"),icon::ARROWS_CLOCKWISE,17.,folder.running).clicked() {
                        folder.scanned = None;
                        ui.ctx().request_repaint();
                    }
                    if icon_button(ui,r.center()+vec2(20.,0.),crate::i18n::tr("Удалить из отслеживаемых", "Stop watching"),icon::TRASH,17.,false).clicked() {
                        remove = Some(i);
                    }
                });
            }
        });
        if let Some(i) = remove {
            self.items.remove(i);
        }
        ui.add_space(-17.);
        note(
            ui,
            crate::i18n::tr("Новые аудиофайлы в этих папках автоматически попадают в медиатеку. Если убрать папку из списка, треки останутся на месте.", "New audio files in these folders are added to your library automatically. Removing a folder from this list keeps the tracks in your library."),
            c.text,
        );
        ui.add_space(24.);
        remove.is_some()
    }
}

impl Shell {
    pub(crate) fn watched_folders(&self) -> Vec<&PathBuf> {
        self.prefs.folders.items.iter().map(|f| &f.path).collect()
    }
}

impl Mora {
    pub(crate) fn poll_folder_watch(&mut self, ctx: &Context) {
        if self.shell.prefs.folders.poll() {
            self.save_settings();
        }
        let folders = &mut self.shell.prefs.folders;
        if folders.items.is_empty() || !self.imports.is_empty() {
            return;
        }
        let now = Instant::now();
        let paths = folders.due(now);
        if !paths.is_empty() {
            self.imports.push_back(library::Import::start(
                paths,
                self.store.dir.clone(),
                &self.tracks,
            ));
        }
        if let Some(next) = folders.next {
            ctx.request_repaint_after(next.saturating_duration_since(now));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn watches_only_selected_folders_and_reuses_the_importer() {
        let dir = tempfile::tempdir().unwrap();
        let folder = validate(dir.path().into()).unwrap();
        let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        let ctx = Context::default();
        let path = folder.join("one.wav");
        std::fs::write(&path, [1, 2, 3]).unwrap();
        assert!(validate(path).is_err());
        assert!(app.shell.prefs.folders.add(folder.clone()));
        assert!(!app.shell.prefs.folders.add(folder.clone()));
        app.save_settings();
        let mut app = Mora::from_store(app.store, String::new(), []);
        assert_eq!(app.shell.watched_folders(), vec![&folder]);
        let poll = |app: &mut Mora| {
            app.poll_folder_watch(&ctx);
            app.poll_folder_watch(&ctx);
            assert_eq!(app.imports.len(), 1);
            let mut job = app.imports.pop_front().unwrap();
            let start = Instant::now();
            loop {
                let (tracks, done) = job.poll();
                app.tracks.extend(tracks);
                if done {
                    break;
                }
                assert!(start.elapsed() < Duration::from_secs(5));
                std::thread::yield_now();
            }
            app.poll_folder_watch(&ctx);
            assert!(app.imports.is_empty());
        };
        poll(&mut app);
        assert_eq!(app.tracks.len(), 1);
        std::fs::write(folder.join("two.wav"), [4, 5, 6]).unwrap();
        app.shell.prefs.folders.next = Some(Instant::now());
        poll(&mut app);
        assert_eq!(app.tracks.len(), 2);
        app.shell.prefs.folders.items.clear();
        app.save_settings();
        app.poll_folder_watch(&ctx);
        assert!(app.imports.is_empty() && folder.join("one.wav").is_file());
        assert_eq!(app.tracks.len(), 2);
    }
}
