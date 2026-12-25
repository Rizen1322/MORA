use super::*;
use crate::{
    lyrics::{self, Line, Sheet},
    store::Store,
};
use tokio::sync::oneshot;
mod party;
mod stage;
use stage::Variant;

#[derive(Default)]
pub struct Lyrics {
    pub open: bool,
    pub(in crate::ui) party: bool,
    leaving: bool,
    key: String,
    offset: i32,
    data: Option<Sheet>,
    online: bool,
    pending: Option<oneshot::Receiver<anyhow::Result<Option<Sheet>>>>,
    note: String,
    edit: Option<Draft>,
    follow: bool,
    centered: Option<usize>,
    rows: Option<(Id, Vec<f32>)>,
    variant: Variant,
    expand: bool,
}

impl Lyrics {
    pub(in crate::ui) fn open_party(&mut self) {
        self.party = true;
        self.leaving = false;
        self.open = false;
        self.follow = true;
        self.centered = None;
    }

    fn refresh(&mut self, ctx: &Context, db: &Store, track: &Track) {
        if self.key != lyrics::key(track)
            && let Err(e) = self.load(db, track)
        {
            self.note = e.to_string()
        }
        self.poll(ctx, db, track.duration);
    }

    fn load(&mut self, db: &Store, t: &Track) -> anyhow::Result<()> {
        self.key = lyrics::key(t);
        self.data = None;
        self.rows = None;
        self.variant = Variant::Original;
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
            let mut data = lyrics::local(&track, dir.as_deref(), edit, cache);
            if let Some(sheet) = &mut data {
                sheet.prepare(track.duration);
            }
            let _ = tx.send(Ok(data));
        });
        Ok(())
    }

    fn poll(&mut self, ctx: &Context, db: &Store, duration: f32) {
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
            Ok(Some(mut sheet)) => {
                if self.online {
                    if let Err(e) = db.save_lyrics(&self.key, Some(&sheet), false) {
                        self.note = e.to_string()
                    }
                    sheet.prepare(duration);
                }
                self.centered = None;
                self.rows = None;
                self.variant = Variant::Original;
                self.data = Some(sheet);
            }
            Ok(None) => self.note = "Текст не найден".into(),
            Err(e) => self.note = e.to_string(),
        }
    }

    pub fn show(&mut self, ctx: &Context, db: &Store, player: &mut Playback) {
        let Some(track) = player.current() else {
            self.open = false;
            self.party = false;
            self.pending = None;
            self.key.clear();
            return;
        };
        self.party &= !self.open;
        if self.party {
            return;
        }
        if self.open
            && ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape))
            && self.edit.take().is_none()
        {
            self.open = false;
        }
        let slide = motion::toggle(ctx, Id::new("lyrics-panel-slide"), self.open, 0.26);
        if slide <= 0. {
            self.pending = None;
            self.key.clear();
            return;
        }
        self.refresh(ctx, db, track);
        let screen = ctx.screen_rect();
        let small = screen.width() < 580.;
        let mut panel = if self.expand {
            screen.shrink2(vec2(12., 40.))
        } else {
            let width = if self.edit.is_some() {
                620_f32.min(screen.width())
            } else if small {
                screen.width()
            } else {
                (screen.width() * 0.275).clamp(312., 398.)
            };
            rect(
                screen.right_top() - vec2(width, -40.),
                width,
                (screen.height() - 126.).max(1.),
            )
        };
        panel = panel.translate(vec2(panel.width() * (1. - slide), 0.));
        let mut seek = None;
        Area::new(Id::new("lyrics-panel"))
            .fixed_pos(panel.min)
            .default_size(panel.size())
            .movable(false)
            .order(Order::Foreground)
            .constrain(false)
            .fade_in(false)
            .show(ctx, |ui| {
                ui.set_min_size(panel.size());
                ui.set_clip_rect(panel.intersect(screen));
                ui.set_opacity(slide);
                if !self.open {
                    ui.disable();
                }
                surface(ui, panel, artwork_tint(ctx, Some(track)), false);
                let mut ui = ui.new_child(UiBuilder::new().max_rect(panel.shrink2(vec2(18., 14.))));
                self.header(&mut ui, track);
                if self.edit.is_some() {
                    self.editor(&mut ui, db, track.duration);
                    return;
                }
                if self.pending.is_none() {
                    self.tools(&mut ui, db, track);
                }
                if !self.note.is_empty() && self.data.is_some() {
                    ui.weak(&self.note);
                }
                seek = self.stage(&mut ui, player.pos, track.duration, !player.paused);
            });
        if let Some(target) = seek {
            player.seek(target);
        }
    }

    fn header(&mut self, ui: &mut Ui, track: &Track) {
        let c = palette(ui.ctx());
        let title = row(ui, ui.available_width(), 37.);
        let right = title.right_center() - vec2(16., 0.);
        bold(
            ui,
            title.left_center(),
            if self.edit.is_some() {
                "Редактор текста"
            } else {
                "Текст"
            },
            20.,
            c.primary,
            title.width() - 100.,
        );
        if icon_button(ui, right, "Закрыть текст", icon::X, 18., false).clicked() {
            self.open = false;
            ui.ctx().request_repaint();
        }
        let expand = if self.expand {
            icon::ARROWS_IN_SIMPLE
        } else {
            icon::ARROWS_OUT_SIMPLE
        };
        if icon_button(
            ui,
            right - vec2(34., 0.),
            if self.expand {
                "Свернуть"
            } else {
                "Развернуть"
            },
            expand,
            18.,
            false,
        )
        .clicked()
        {
            self.expand = !self.expand;
            self.centered = None;
        }
        if self.pending.is_none()
            && self.edit.is_none()
            && icon_button(
                ui,
                right - vec2(68., 0.),
                "Редактировать текст",
                icon::PENCIL_SIMPLE,
                17.,
                false,
            )
            .clicked()
        {
            self.note.clear();
            self.edit = Some(Draft::new(self.data.as_ref()));
        }
        let caption = row(ui, ui.available_width(), 16.);
        label(
            ui,
            caption.left_center(),
            &format!("{} — {}", track.artist, track.title),
            12.,
            c.muted,
            caption.width(),
        );
        ui.add_space(8.);
    }

    fn tools(&mut self, ui: &mut Ui, db: &Store, track: &Track) {
        let colors = palette(ui.ctx());
        self.variants(ui);
        let source = self
            .data
            .as_ref()
            .and_then(|d| d.source.as_deref())
            .unwrap_or_default();
        let source_name = match source {
            "lrclib" => "LRCLIB",
            "file" => "Файл",
            "tag" => "Теги",
            "edit" => "Моя правка",
            "yandex" => "Яндекс",
            "netease" => "NetEase",
            _ => "",
        };
        let mut online = false;
        ui.horizontal_wrapped(|ui| {
            if !source_name.is_empty() {
                ui.weak(source_name);
            }
            online = ui
                .small_button("Найти в LRCLIB")
                .on_hover_text("Отправить исполнителя, название, альбом и длительность в LRCLIB")
                .clicked();
            if source == "edit" && ui.small_button("Вернуть исходный текст").clicked()
            {
                match db.save_lyrics(&self.key, None, true) {
                    Ok(()) => self.key.clear(),
                    Err(e) => self.note = e.to_string(),
                }
            }
        });
        if online {
            let track = track.clone();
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
        if self
            .data
            .as_ref()
            .is_some_and(|s| !self.variant.lines(s).0.is_empty())
        {
            let old = self.offset;
            let controls = row(ui, ui.available_width(), 34.);
            let p = controls.left_center() + vec2(15., 0.);
            // A positive clock offset shows the next lyric earlier.
            if icon_button(ui, p, "Текст раньше на 0,25 с", icon::MINUS, 16., false).clicked()
            {
                self.offset = (self.offset + 250).min(30000);
            }
            let shift = format!("сдвиг {:+.2} с", self.offset as f64 / 1000.).replace('.', ",");
            label(ui, p + vec2(21., 0.), &shift, 13., colors.text, 110.);
            if icon_button(
                ui,
                p + vec2(140., 0.),
                "Текст позже на 0,25 с",
                icon::PLUS,
                16.,
                false,
            )
            .clicked()
            {
                self.offset = (self.offset - 250).max(-30000);
            }
            if icon_button(
                ui,
                p + vec2(174., 0.),
                "Сбросить сдвиг",
                icon::ARROW_COUNTER_CLOCKWISE,
                16.,
                false,
            )
            .clicked()
            {
                self.offset = 0;
            }
            if old != self.offset
                && let Err(e) = db.save_lyric_offset(&self.key, self.offset)
            {
                self.note = e.to_string();
            }
            if icon_button(
                ui,
                controls.right_center() - vec2(16., 0.),
                "Следить за текстом",
                icon::CROSSHAIR,
                17.,
                self.follow,
            )
            .clicked()
            {
                self.follow = !self.follow;
                self.centered = None;
            }
            if !self.follow && ui.button("К текущей строке").clicked() {
                self.follow = true;
                self.centered = None;
            }
        }
    }

    fn editor(&mut self, ui: &mut Ui, db: &Store, duration: f32) {
        let Some(draft) = self.edit.as_mut() else {
            return;
        };
        ui.weak("Текст или LRC · изменения сохраняются в профиле MORA");
        ui.horizontal_wrapped(|ui| {
            for (i, title) in ["Оригинал", "Перевод", "Романизация"].iter().enumerate()
            {
                ui.selectable_value(&mut draft.tab, i, *title);
            }
        });
        let height = (ui.available_height() - 70.).max(60.);
        ScrollArea::vertical()
            .id_salt(("editor", draft.tab))
            .max_height(height)
            .show(ui, |ui| {
                ui.add(
                    TextEdit::multiline(&mut draft.text[draft.tab])
                        .id_salt(("lyrics-editor", draft.tab))
                        .desired_width(f32::INFINITY)
                        .desired_rows(14)
                        .char_limit(1 << 20),
                );
            });
        let mut close = false;
        ui.horizontal(|ui| {
            if ui.button("Сохранить").clicked() {
                match draft.sheet().and_then(|sheet| {
                    db.save_lyrics(&self.key, Some(&sheet), true)?;
                    Ok(sheet)
                }) {
                    Ok(mut sheet) => {
                        sheet.prepare(duration);
                        self.data = Some(sheet);
                        self.rows = None;
                        self.centered = None;
                        self.variant = Variant::Original;
                        close = true;
                    }
                    Err(e) => self.note = e.to_string(),
                }
            }
            close |= ui.button("Отмена").clicked();
        });
        if close {
            self.edit = None;
            self.note.clear();
        } else if !self.note.is_empty() {
            ui.weak(&self.note);
        }
    }
}

#[derive(Default)]
struct Draft {
    text: [String; 3],
    tab: usize,
}

impl Draft {
    fn new(sheet: Option<&Sheet>) -> Self {
        let Some(s) = sheet else {
            return Self::default();
        };
        Self {
            text: [
                s.lrc.as_ref().unwrap_or(&s.plain).clone(),
                s.translation.clone().unwrap_or_default(),
                s.romanized.clone().unwrap_or_default(),
            ],
            tab: 0,
        }
    }

    fn sheet(&self) -> anyhow::Result<Sheet> {
        let [main, translation, romanized] = &self.text;
        let mut sheet = lyrics::parse(main, "edit")
            .ok_or_else(|| anyhow::anyhow!("Нужен непустой текст до 1 МиБ"))?;
        sheet.translation = (!translation.trim().is_empty()).then(|| translation.clone());
        sheet.romanized = (!romanized.trim().is_empty()).then(|| romanized.clone());
        // The native and legacy profile readers limit stored KV values to 4 MiB.
        anyhow::ensure!(
            serde_json::to_vec(&sheet)?.len() <= 4 << 20,
            "Текст и версии превышают 4 МиБ"
        );
        Ok(sheet)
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

#[test]
fn editor_keeps_alternate_versions_without_saving_estimated_word_times() {
    let mut sheet = lyrics::parse("[00:00]A B\n[00:02]C D", "file").unwrap();
    sheet.translation = Some("0\n1".into());
    sheet.romanized = Some("2\n3".into());
    sheet.prepare(4.);
    let mut draft = Draft::new(Some(&sheet));
    draft.text[0].push_str("\n[00:03]5");
    let edit = draft.sheet().unwrap();
    assert_eq!(edit.lines.len(), 3);
    assert_eq!(edit.translation, sheet.translation);
    assert_eq!(edit.romanized, sheet.romanized);
    assert!(edit.lines.iter().all(|l| l.words.is_empty()));
}
