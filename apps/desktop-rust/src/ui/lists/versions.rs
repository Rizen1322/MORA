//! Audition a different recording without disturbing the current queue.
use super::*;
use crate::player::versions::Preview;
use tokio::sync::oneshot;

const SOURCES: [Catalog; 4] = [Catalog::Music, Catalog::YouTube, Catalog::SoundCloud, Catalog::Yandex];
const VARIANTS: [(&str, &str); 9] = [
    ("", "Как есть"),
    ("explicit", "Explicit"),
    ("uncensored", "Без цензуры"),
    ("clean", "Clean"),
    ("radio edit", "Radio edit"),
    ("album version", "Альбомная"),
    ("remix", "Ремикс"),
    ("live", "Live"),
    ("slowed", "Slowed"),
];

pub(in crate::ui) struct Versions {
    target: Track,
    bound: bool,
    query: String,
    variant: usize,
    pub(super) sources: [bool; 4],
    groups: Vec<Group>,
    chosen: Option<Track>,
    preview: Option<Preview>,
    note: String,
}

struct Group {
    title: &'static str,
    items: Vec<Track>,
    pending: Option<oneshot::Receiver<anyhow::Result<Vec<Track>>>>,
    note: String,
}

fn words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .replace('ё', "е")
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !matches!(*w, "" | "feat" | "ft" | "featuring"))
        .map(str::to_owned)
        .collect()
}

fn candidates<'a>(
    target: &Track,
    tracks: impl Iterator<Item = &'a Track>,
    limit: usize,
) -> Vec<Track> {
    static SUFFIX: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"\(.*?\)|\[.*?\]").unwrap());
    let mut core = words(&SUFFIX.replace_all(&target.title, " "));
    core.retain(|w| w.chars().count() > 1 || w.chars().any(char::is_numeric));
    tracks
        .filter(|t| {
            t.available
                && t.source.mixable()
                && t.id != target.id
                && !target.source.same_recording(&t.source)
                && {
                    let have = words(&t.title);
                    core.iter().filter(|x| have.contains(x)).count() * 5 >= core.len() * 3
                }
        })
        .take(limit)
        .cloned()
        .collect()
}

impl Mora {
    pub(in crate::ui) fn open_versions(&mut self, target: Track) {
        if let Some(old) = self.lists.versions.take()
            && let Some(p) = old.preview
        {
            p.stop(&mut self.player)
        }
        self.show_queue(false);
        self.show_lyrics(false);
        self.sound_open = false;
        self.lists.versions = Some(Box::new(Versions {
            query: format!("{} {}", target.artist, target.title)
                .trim()
                .chars()
                .take(200)
                .collect(),
            bound: self.store.has_version(&target).unwrap_or_default(),
            target,
            sources: [true, true, true, self.store.accounts.yandex.is_some()],
            groups: vec![],
            chosen: None,
            preview: None,
            variant: 0,
            note: String::new(),
        }));
    }

    pub(super) fn version_picker(&mut self, ctx: &Context) {
        let Some(mut panel) = self.lists.versions.take() else {
            return;
        };
        let close = self.shell.queue
            || self.lyrics.open
            || self.sound_open
            || self.shell.mini.active()
            || ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape));
        if let Some(p) = &mut panel.preview {
            let player = &mut p.player;
            if player.volume != self.player.volume {
                player.volume = self.player.volume;
                player.set_volume();
            }
            let interrupted = close || (!self.player.paused && self.player.current().is_some());
            if interrupted
                || player.tick(&self.store, &mut []).is_some()
                || player.current().is_none()
            {
                panel.note = player.error.clone();
                panel.preview.take().unwrap().stop(&mut self.player)
            } else {
                ctx.request_repaint_after(Duration::from_millis(32));
            }
        }
        if close {
            return;
        }

        let screen = ctx.screen_rect();
        let size = vec2(
            460_f32.min(screen.width() - 16.),
            (screen.height() - 144.).max(400.),
        );
        let id = Id::new("other-version");
        let slide = motion::arrive(ctx, id.with(&panel.target.id), 0., 0.26);
        let pos = screen.right_top() + vec2(-8. - size.x * slide, 48.);
        let c = palette(ctx);
        let close = Area::new(id)
            .order(Order::Foreground)
            .fixed_pos(pos)
            .default_size(size)
            .movable(false)
            .constrain(false)
            .fade_in(false)
            .show(ctx, |ui| {
                ui.set_clip_rect(screen);
                Frame::new()
                    .inner_margin(16)
                    .corner_radius(22)
                    .fill(c.panel)
                    .shadow(epaint::Shadow {
                        offset: [0, 12],
                        blur: 48,
                        spread: 0,
                        color: Color32::from_black_alpha(100),
                    })
                    .stroke((1., c.tint(35)))
                    .show(ui, |ui| {
                        ui.set_min_size(size - Vec2::splat(34.));
                        ui.set_max_size(size - Vec2::splat(34.));
                        ui.spacing_mut().item_spacing = Vec2::ZERO;
                        panel.show(ui, self)
                    })
                    .inner
            })
            .inner;
        if !close {
            self.lists.versions = Some(panel)
        } else if let Some(p) = panel.preview {
            p.stop(&mut self.player)
        }
    }
}

impl Versions {
    fn search(&mut self, app: &Mora, ctx: &Context) {
        let q = format!("{} {}", self.query, VARIANTS[self.variant].0);
        self.groups.clear();
        if self.variant == 0
            && let Some(track) = app.player.alternatives.get(&self.target.id)
            && self.query == format!("{} {}", self.target.artist, self.target.title).trim()
        {
            self.groups.push(Group {
                title: crate::i18n::tr("Резервная запись", "Fallback recording"),
                items: vec![track.as_ref().clone()],
                pending: None,
                note: String::new(),
            });
        }
        let items = candidates(&self.target, app.tracks.iter().filter(|t| !t.unsaved), 6);
        if !items.is_empty() || q.trim().is_empty() || !self.sources.contains(&true) {
            self.groups.push(Group {
                title: crate::i18n::tr("Ваши файлы", "Your files"),
                items,
                pending: None,
                note: String::new(),
            });
        }
        if q.trim().is_empty() {
            return;
        }
        for (src, enabled) in SOURCES.into_iter().zip(self.sources) {
            if !enabled {
                continue;
            }
            let (mut tx, rx) = oneshot::channel();
            let accounts = app.store.accounts.clone();
            let q = q.trim().to_owned();
            let ctx = ctx.clone();
            // Dropping the panel or changing any filter cancels pending requests.
            tokio::spawn(async move {
                tokio::select! {
                    _=tx.closed()=>{},
                    result=async {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        catalog::search(src,&q,&accounts).await
                    } => {
                        let _=tx.send(result);
                        ctx.request_repaint();
                    },
                }
            });
            self.groups.push(Group {
                title: src.name(),
                items: vec![],
                pending: Some(rx),
                note: crate::i18n::tr("Ищем…", "Searching…").to_owned(),
            })
        }
    }

    fn header(&mut self, ui: &mut Ui, app: &mut Mora) -> bool {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let h = row(ui, w, 52.);
        let heading = h.min + vec2(0., 11.);
        display(ui, heading, crate::i18n::tr("Другой источник", "Other source"), 19., c.primary, w - 40.);
        let mut name = format!("{} — {}", self.target.artist, self.target.title);
        if self.bound {
            name.push_str(crate::i18n::tr(" · выбрана другая версия", " · alternate version selected"));
        }
        label(ui, h.min + vec2(0., 34.), &name, 13., c.text, w - 40.);
        let close = h.right_center() - vec2(16., 7.);
        if icon_button(ui, close, crate::i18n::tr("Закрыть", "Close"), icon::X, 20., false).clicked() {
            return true;
        }
        let r = row(ui, w, 42.);
        ui.painter().rect_filled(r, 12, c.control);
        let scope = r.left_center() + vec2(21., 0.);
        glyph(ui, scope, icon::MAGNIFYING_GLASS, 18., c.text);
        let input = Rect::from_min_max(r.min + vec2(40., 6.), r.max - vec2(12., 6.));
        let edit = ui.new_child(UiBuilder::new().max_rect(input)).put(
            input,
            TextEdit::singleline(&mut self.query)
                .id_salt("version-query")
                .frame(false)
                .char_limit(200)
                .desired_width(input.width())
                .font(FontId::proportional(14.)),
        );
        let edge = if edit.has_focus() {
            (2., c.accent)
        } else {
            (1., c.line)
        };
        ui.painter().rect_stroke(r, 12, edge, StrokeKind::Inside);
        let mut changed = edit.changed();
        let chip = |ui: &mut Ui, title: &str, active: bool| {
            let width = ui
                .painter()
                .layout_no_wrap(title.into(), font("bold", 13.), c.text)
                .size()
                .x;
            let r = row(ui, width + 20., 26.);
            solid_button(ui, r, title, "", title, active, true)
        };
        ui.add_space(10.);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(6.);
            for (i, (_, title)) in VARIANTS.iter().enumerate() {
                if chip(ui, crate::i18n::label(title), i == self.variant) && i != self.variant {
                    self.variant = i;
                    changed = true;
                }
            }
        });
        ui.add_space(10.);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(6.);
            for (src, on) in SOURCES.iter().zip(&mut self.sources) {
                if chip(ui, src.name(), *on) {
                    *on = !*on;
                    changed = true;
                }
            }
        });
        ui.add_space(10.);
        if changed || self.groups.is_empty() {
            if let Some(p) = self.preview.take() {
                p.stop(&mut app.player)
            }
            self.chosen = None;
            self.note.clear();
            self.search(app, ui.ctx())
        }
        false
    }

    fn results(&mut self, ui: &mut Ui, app: &Mora) -> Option<(bool, Track)> {
        let c = palette(ui.ctx());
        let w = ui.available_width() - 2.;
        let mut listen = None;
        for group in &mut self.groups {
            if let Some(rx) = &mut group.pending
                && let Ok(result) = rx.try_recv()
            {
                group.pending = None;
                group.note.clear();
                match result {
                    Ok(tracks) => group.items = candidates(&self.target, tracks.iter(), 8),
                    Err(e) => group.note = e.to_string(),
                }
            }
            let r = row(ui, w, 22.);
            bold(ui, r.left_center(), group.title, 13., c.muted, w);
            if group.items.is_empty() {
                let r = row(ui, w, 24.);
                let note = if group.note.is_empty() {
                    crate::i18n::tr("Ничего не нашлось", "Nothing found")
                } else {
                    &group.note
                };
                label(ui, r.left_center(), note, 13., c.text, w);
            }
            for (i, t) in group.items.iter().enumerate() {
                let r = row(ui, w, 60.);
                if !ui.is_rect_visible(r) && self.preview.is_none() {
                    continue;
                }
                let id = (group.title, i, &t.id);
                let line = &ui.new_child(UiBuilder::new().id_salt(id).max_rect(r));
                let same = |x: &Track| x.id == t.id && x.source == t.source;
                let active = self
                    .preview
                    .as_ref()
                    .and_then(|p| p.player.current())
                    .is_some_and(same);
                let main = Rect::from_min_max(r.min, r.max - vec2(40., 0.));
                let resp = hit(line, main, "choose", &t.title);
                if self.chosen.as_ref().is_some_and(same) {
                    let border = (1., c.accent.gamma_multiply(0.35));
                    let fill = c.accent.gamma_multiply(0.13);
                    ui.painter().rect(r, 14, fill, border, StrokeKind::Inside);
                    let check = r.right_center() - vec2(55., 0.);
                    glyph(ui, check, icon::CHECK, 18., c.soft)
                } else if resp.hovered() {
                    ui.painter().rect_filled(r, 14, c.tint(10));
                }
                if resp.clicked() {
                    self.chosen = Some(t.clone());
                    self.note.clear();
                }
                app.cover(line, t, r.min + Vec2::splat(6.), 48.);
                let source = if group.title == crate::i18n::tr("Ваши файлы", "Your files") {
                    crate::i18n::tr("Медиатека", "Library")
                } else {
                    group.title
                };
                let mut artist = format!("{} · {source} · {}", t.artist, time(t.duration));
                let delta = (t.duration - self.target.duration).round() as i32;
                if t.duration > 0. && self.target.duration > 0. && delta.abs() >= 2 {
                    artist.push_str(&crate::i18n::format_tr!(" ({delta:+} с)", " ({delta:+} s)"));
                }
                let p = r.left_center() + vec2(66., 0.);
                let width = w - 136.;
                let tags = t.title.to_lowercase();
                let tag = VARIANTS[1..].iter().find(|(k, _)| tags.contains(k));
                let gap = if let Some((_, tag)) = tag {
                    medium(line, p, crate::i18n::label(tag), 11., c.soft, width);
                    17.
                } else {
                    10.
                };
                bold(line, p - vec2(0., gap), &t.title, 14., c.primary, width);
                label(line, p + vec2(0., gap), &artist, 12., c.text, width);
                let (tip, ico) = if active {
                    (crate::i18n::tr("Остановить прослушивание", "Stop preview"), icon::PAUSE)
                } else {
                    (crate::i18n::tr("Прослушать", "Preview"), icon::PLAY)
                };
                let pos = r.right_center() - vec2(20., 0.);
                if icon_button(line, pos, tip, ico, 18., active).clicked() {
                    listen = Some((active, t.clone()));
                }
                if active && let Some(p) = &mut self.preview {
                    let seek = row(ui, w, 32.);
                    let pos = seek.left_center() + vec2(8., 0.);
                    label(line, pos, &time(p.player.pos), 12., c.text, 48.);
                    let end = p.player.current().map_or(t.duration, |t| t.duration);
                    let region = seek.shrink2(vec2(32., 2.)).translate(vec2(24., 0.));
                    let mut value = p.player.pos;
                    let slider = Slider::new(&mut value, 0.0..=end).show_value(false);
                    ui.spacing_mut().slider_width = region.width();
                    if ui.put(region, slider).changed() {
                        p.player.seek(value)
                    }
                }
            }
            ui.add_space(12.);
        }
        listen
    }

    fn show(&mut self, ui: &mut Ui, app: &mut Mora) -> bool {
        if self.header(ui, app) {
            return true;
        }
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let body = (ui.available_height() - 118.).max(60.);
        let list = ScrollArea::vertical()
            .auto_shrink([false, false])
            .max_height(body);
        if let Some((active, t)) = list.show(ui, |ui| self.results(ui, app)).inner {
            match self.preview.take() {
                Some(p) if active => p.stop(&mut app.player),
                Some(mut p) => {
                    p.player.start(vec![t], 0);
                    self.preview = Some(p);
                }
                None => self.preview = Some(Preview::new(&mut app.player, t)),
            }
        }
        let r = row(ui, w, 42.);
        ui.painter().hline(r.x_range(), r.top(), (1., c.line));
        if self.note.is_empty() {
            let line = |y, s| label(ui, r.min + vec2(0., y), s, 12., c.muted, w);
            line(15., crate::i18n::tr("Метки версий определены по названию.", "Version labels are based on the title."));
            line(30., crate::i18n::tr("Отсутствие цензуры не проверено.", "Explicit content has not been verified."));
        } else {
            label(ui, r.left_center(), &self.note, 12., c.text, w);
        }
        let a = row(ui, w, 32.);
        ui.add_space(8.);
        let b = row(ui, w, 32.);
        let left = |r: Rect, f: f32| Rect::from_min_size(r.min, vec2(w * f - 4., r.height()));
        let right = |r: Rect, f: f32| Rect::from_min_max(r.min + vec2(w * f + 4., 0.), r.max);
        let picked = self.chosen.is_some();
        let action =
            |r, ico, title| solid_button(ui, r, title, ico, title, ico == icon::PLAY, picked);
        if action(left(a, 0.38), icon::PLAY, crate::i18n::tr("Только сейчас", "Just this time"))
            && let Some(t) = self.chosen.take()
        {
            self.preview = None;
            app.player.play_instead(t);
            return true;
        }
        let bind = self.target.source.mixable()
            && action(right(a, 0.38), icon::CHECK, crate::i18n::tr("Использовать для этого трека", "Use for this track"));
        if action(left(b, 0.44), icon::PLUS, crate::i18n::tr("Добавить отдельно", "Add separately"))
            && let Some(t) = &self.chosen
            && app.remember_track(t, true)
        {
            self.note = crate::i18n::format_tr!("«{}» добавлен отдельно", "“{}” added separately", t.title)
        }
        let restore = self.bound
            && solid_button(
                ui,
                right(b, 0.44),
                "restore",
                icon::ARROW_COUNTER_CLOCKWISE,
                crate::i18n::tr("Вернуть исходную запись", "Restore original"),
                false,
                true,
            );
        if bind || restore {
            let version = if restore { None } else { self.chosen.as_ref() };
            match app.store.bind_version(&self.target, version) {
                Ok(()) => {
                    self.bound = bind;
                    self.note = if bind {
                        crate::i18n::tr("Версия выбрана. Лайки и плейлисты сохранены.", "Version selected. Likes and playlists kept.")
                    } else {
                        crate::i18n::tr("Вернули исходную запись", "Original restored")
                    }
                    .to_owned();
                    app.source_changed(&self.target, bind);
                    if app.player.dormant && app.player.current().is_some_and(|t| t.id == self.target.id)
                        && app.player.unavailable_ids.contains(&self.target.id)
                    {
                        app.player.toggle();
                    }
                }
                Err(e) => self.note = e.to_string(),
            }
        }
        false
    }
}
