use super::*;
use crate::{
    lyrics::{self, Line, Sheet},
    store::Store,
};
use tokio::sync::oneshot;

#[derive(Default)]
pub struct Lyrics {
    pub open: bool,
    key: String,
    offset: i32,
    data: Option<Sheet>,
    online: bool,
    pending: Option<oneshot::Receiver<anyhow::Result<Option<Sheet>>>>,
    note: String,
    edit: Option<String>,
    follow: bool,
    centered: Option<usize>,
    expand: bool,
}

impl Lyrics {
    fn load(&mut self, db: &Store, t: &Track) -> anyhow::Result<()> {
        self.key = lyrics::key(t);
        self.data = None;
        self.follow = true;
        self.centered = None;
        self.edit = None;
        self.note.clear();
        self.pending = None;
        self.online = false;
        self.offset = db.lyric_offset(&self.key)?;
        let edit = db.lyric_edit(&self.key)?;
        let cache = db.lyric_cache(&self.key)?;
        let dir = db.dir.clone();
        let track = t.clone();
        let (tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        tokio::task::spawn_blocking(move || {
            let _ = tx.send(Ok(lyrics::local(&track, dir.as_deref(), edit, cache)));
        });
        Ok(())
    }

    fn poll(&mut self, ctx: &Context, db: &Store) {
        let Some(rx) = &mut self.pending else { return };
        let result = match rx.try_recv() {
            Ok(result) => result,
            Err(oneshot::error::TryRecvError::Empty) => {
                ctx.request_repaint_after(std::time::Duration::from_millis(100));
                return;
            }
            Err(_) => Err(anyhow::anyhow!("Не удалось открыть текст")),
        };
        self.pending = None;
        match result {
            Ok(Some(sheet)) => {
                if self.online
                    && let Err(e) = db.save_lyrics(&self.key, Some(&sheet), false)
                {
                    self.note = e.to_string()
                }
                self.centered = None;
                self.data = Some(sheet);
            }
            Ok(None) => self.note = "Текст не найден".into(),
            Err(e) => self.note = e.to_string(),
        }
    }

    pub fn show(&mut self, ctx: &Context, db: &Store, player: &mut Playback) {
        if !self.open {
            self.pending = None;
            self.key.clear();
            return;
        }
        let Some(t) = player.current() else {
            self.open = false;
            return;
        };
        if self.key != lyrics::key(t)
            && let Err(e) = self.load(db, t)
        {
            self.note = e.to_string()
        }
        self.poll(ctx, db);
        let mut open = true;
        let mut seek = None;
        let window = Window::new("Текст песни")
            .id(Id::new(("words", self.expand)))
            .open(&mut open)
            .collapsible(false)
            .frame(Frame::window(&ctx.style()).fill(PANEL));
        let window = if self.expand {
            window.fixed_rect(ctx.screen_rect().shrink(12.))
        } else {
            window
                .default_size(vec2(520., 420.))
                .default_pos(ctx.screen_rect().center() - vec2(260., 210.))
        };
        window.show(ctx, |ui| {
            ui.heading(&t.title);
            ui.weak(&t.artist);
            if self.pending.is_some() {
                ui.spinner();
                return;
            }
            if let Some(raw) = self.edit.as_mut() {
                ui.label("Текст или LRC · изменения сохраняются в профиле MORA");
                ScrollArea::vertical()
                    .max_height((ui.available_height() - 34.).max(60.))
                    .show(ui, |ui| {
                        ui.add(
                            TextEdit::multiline(raw)
                                .desired_width(f32::INFINITY)
                                .desired_rows(14)
                                .char_limit(1 << 20),
                        );
                    });
                let mut close = false;
                ui.horizontal(|ui| {
                    if ui.button("Сохранить").clicked() {
                        if let Some(sheet) = lyrics::parse(raw, "edit") {
                            match db.save_lyrics(&self.key, Some(&sheet), true) {
                                Ok(()) => {
                                    self.data = Some(sheet);
                                    self.centered = None;
                                    close = true;
                                }
                                Err(e) => self.note = e.to_string(),
                            }
                        } else {
                            self.note = "Нужен непустой текст до 1 МиБ".into();
                        }
                    }
                    close |= ui.button("Отмена").clicked();
                    ui.weak(&self.note);
                });
                if close {
                    self.edit = None;
                    self.note.clear();
                }
                return;
            }
            ui.horizontal_wrapped(|ui| {
                if ui
                    .button(if self.expand {
                        "В окне"
                    } else {
                        "Развернуть"
                    })
                    .clicked()
                {
                    self.expand = !self.expand;
                    self.centered = None;
                }
                if ui.button("Изменить").clicked() {
                    self.note.clear();
                    self.edit = Some(
                        self.data
                            .as_ref()
                            .map(|d| d.lrc.as_ref().unwrap_or(&d.plain).clone())
                            .unwrap_or_default(),
                    );
                }
                if let Some(data) = &self.data {
                    let source = data.source.as_deref().unwrap_or_default();
                    if source == "edit" && ui.button("Вернуть исходный текст").clicked()
                    {
                        match db.save_lyrics(&self.key, None, true) {
                            Ok(()) => self.key.clear(),
                            Err(e) => self.note = e.to_string(),
                        }
                    }
                    ui.weak(match source {
                        "lrclib" => "LRCLIB",
                        "file" => "Файл",
                        "tag" => "Теги",
                        "edit" => "Моя правка",
                        "yandex" => "Яндекс",
                        "netease" => "NetEase",
                        _ => "",
                    });
                }
                if ui
                    .button("Найти в LRCLIB")
                    .on_hover_text(
                        "Отправить исполнителя, название, альбом и длительность в LRCLIB",
                    )
                    .clicked()
                {
                    let track = t.clone();
                    let (mut tx, rx) = oneshot::channel();
                    self.online = true;
                    self.pending = Some(rx);
                    self.note.clear();
                    tokio::spawn(async move {
                        tokio::select! {
                            result=lyrics::search(&track)=>{let _=tx.send(result);}
                            _=tx.closed()=>{}
                        }
                    });
                }
            });
            if !self.note.is_empty() {
                ui.weak(&self.note);
            }
            let Some(data) = &self.data else {
                return;
            };
            if !data.lines.is_empty() {
                ui.horizontal_wrapped(|ui| {
                    if ui
                        .checkbox(&mut self.follow, "Следить за текстом")
                        .changed()
                    {
                        self.centered = None
                    }
                    let old = self.offset;
                    ui.label("Сдвиг");
                    if ui.button("−").clicked() {
                        self.offset = (self.offset - 100).max(-30000)
                    }
                    ui.monospace(format!("{:+.2} с", self.offset as f64 / 1000.));
                    if ui.button("+").clicked() {
                        self.offset = (self.offset + 100).min(30000)
                    }
                    if ui.button("Сбросить").clicked() {
                        self.offset = 0;
                    }
                    if old != self.offset
                        && let Err(e) = db.save_lyric_offset(&self.key, self.offset)
                    {
                        self.note = e.to_string()
                    }
                });
            }
            ui.separator();
            let offset = self.offset as f64 / 1000.;
            let now = lyric_time(player.pos, self.offset);
            let active = data.active(now);
            let size = if self.expand { 28. } else { 20. };
            ScrollArea::vertical()
                .id_salt(&self.key)
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    if data.lines.is_empty() {
                        ui.label(RichText::new(&data.plain).size(size).color(WHITE));
                        return;
                    }
                    for (i, line) in data.lines.iter().enumerate() {
                        let selected = active == Some(i);
                        let response = ui
                            .add(
                                Label::new(line_job(line, selected, now, size))
                                    .wrap()
                                    .sense(Sense::click()),
                            )
                            .on_hover_cursor(CursorIcon::PointingHand);
                        if response.clicked() {
                            seek = Some(((line.t - offset) as f32).clamp(0., t.duration.max(0.)));
                            self.follow = true;
                        }
                        if selected && self.follow && self.centered != active {
                            response.scroll_to_me(Some(Align::Center));
                            self.centered = active;
                        }
                        ui.add_space(8.);
                    }
                });
        });
        if let Some(pos) = seek {
            player.seek(pos)
        }
        self.open = open && !ctx.input(|i| i.key_pressed(Key::Escape));
    }
}

fn lyric_time(position: f32, offset_ms: i32) -> f64 {
    // Both LRC and the offset are millisecond based. Round the audio clock
    // before comparing a paused seek with the exact line or word boundary.
    ((position as f64 * 1000.).round() + offset_ms as f64) / 1000.
}

#[test]
fn paused_seek_with_offset_highlights_the_selected_line() {
    let data = lyrics::parse("[00:09]04\n[00:11]05", "file").unwrap();
    assert_eq!(data.active(lyric_time(10.9, 100)), Some(1));
    assert_eq!(data.active(lyric_time(10.899, 100)), Some(0));
    assert_eq!(data.active(lyric_time(11.1, -100)), Some(1));
}

fn line_job(line: &Line, active: bool, now: f64, size: f32) -> text::LayoutJob {
    let mut job = text::LayoutJob::default();
    let mut add = |value: &str, color| {
        job.append(
            value,
            0.,
            TextFormat::simple(FontId::proportional(size), color),
        )
    };
    if active && !line.words.is_empty() {
        for word in &line.words {
            let color = if now < word.t {
                MUTED
            } else if now < word.end {
                MINT
            } else {
                WHITE
            };
            add(&word.text, color);
        }
    } else {
        add(&line.text, if active { MINT } else { MUTED });
    }
    job
}
