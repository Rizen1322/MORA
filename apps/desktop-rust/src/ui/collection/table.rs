use super::*;
use rand::seq::SliceRandom;
use std::collections::HashSet;

fn added(timestamp: i64) -> String {
    if timestamp <= 0 {
        return "—".into();
    }
    let Ok(d) = ::time::OffsetDateTime::from_unix_timestamp(timestamp / 1000) else {
        return "—".into();
    };
    const MONTHS: [&str; 12] = [
        "янв.",
        "февр.",
        "мар.",
        "апр.",
        "мая",
        "июн.",
        "июл.",
        "авг.",
        "сент.",
        "окт.",
        "нояб.",
        "дек.",
    ];
    format!("{} {}", d.day(), MONTHS[d.month() as usize - 1])
}

struct Columns {
    cover: f32,
    album: f32,
    beat: f32,
    date: f32,
    duration: f32,
}

impl Columns {
    fn new(w: f32) -> Self {
        let cover = if w >= 650. { 66. } else { 38. };
        let duration = w - if w >= 470. { 162. } else { 93. };
        let date = if w >= 860. { duration - 116. } else { duration };
        let beat = if w >= 620. { date - 100. } else { date };
        let album = if w >= 760. {
            (w * 0.398).min(beat - 110.)
        } else {
            beat
        };
        Self {
            cover,
            album,
            beat,
            date,
            duration,
        }
    }

    fn header(&self, ui: &mut Ui, b: &mut Browser, w: f32, fav: bool, custom: bool) {
        let r = row(ui, w, 35.);
        let p = r.left_center();
        ui.painter()
            .hline(r.x_range(), r.bottom(), Stroke::new(1_f32, LINE));
        glyph(ui, p + vec2(self.cover / 2., 0.), "#", 11., MUTED);
        for (x, to, text, key) in [
            (self.cover, self.album, "Название", Sort::Title),
            (self.album, self.beat, "Альбом", Sort::Album),
            (self.beat, self.date, "BPM · тон", Sort::Bpm),
            (
                self.date,
                self.duration,
                if fav {
                    "Нравится"
                } else {
                    "Добавлен"
                },
                Sort::Added,
            ),
            (self.duration, w - 51., "Время", Sort::Duration),
        ] {
            if to <= x {
                continue;
            }
            let resp = hit(
                ui,
                rect(r.min + vec2(x, 0.), to - x, r.height()),
                ("column", text),
                "",
            );
            if resp.clicked() {
                b.set_sort(key);
            }
            let arrow = if key != b.sort || key == Sort::Added && custom {
                ""
            } else if b.ascending {
                " ↑"
            } else {
                " ↓"
            };
            bold(
                ui,
                p + vec2(x, 0.),
                &format!("{text}{arrow}"),
                11.,
                if resp.hovered() { WHITE } else { MUTED },
                to - x - 4.,
            );
        }
    }

    fn metadata(&self, ui: &Ui, r: Rect, t: &Track, fav: bool, active: bool) {
        let p = r.left_center();
        let x = self.cover + 52.;
        bold(
            ui,
            p + vec2(x, -10.),
            &t.title,
            14.5,
            if active { SOFT } else { WHITE },
            self.album - x - 12.,
        );
        label(
            ui,
            p + vec2(x, 10.),
            &t.artist,
            13.,
            TEXT,
            self.album - x - 12.,
        );
        if self.album < self.beat {
            label(
                ui,
                p + vec2(self.album, 0.),
                &t.album,
                13.,
                TEXT,
                self.beat - self.album - 15.,
            );
        }
        if self.beat < self.date {
            let text = if !t.available {
                "Недоступен".into()
            } else if let Some(a) = &t.features {
                let bpm = a.bpm.map_or_else(|| "—".into(), |v| format!("{v:.0}"));
                match &a.camelot {
                    Some(k) => format!("{bpm} · {k}"),
                    None => bpm,
                }
            } else if audio::Scan::eligible(t) {
                "Ожидает".into()
            } else {
                "—".into()
            };
            label(ui, p + vec2(self.beat, 0.), &text, 12., MUTED, 94.);
        }
        if self.date < self.duration {
            label(
                ui,
                p + vec2(self.date, 0.),
                &added(if fav { t.liked_at } else { t.added_at }),
                12.,
                MUTED,
                106.,
            );
        }
        if t.duration > 0. {
            label(
                ui,
                p + vec2(self.duration, 0.),
                &time(t.duration),
                13.,
                TEXT,
                51.,
            );
        }
    }
}

enum Pick {
    Play(usize),
    Queue,
    List,
    Hide,
    One(usize, controls::Action),
    HideOne(usize),
    Album(usize),
    Artist(usize),
}

fn selection(
    ui: &mut Ui,
    b: &mut Browser,
    list: &[Track],
    indices: &[usize],
    allow_queue: bool,
) -> Option<Pick> {
    let mut event = None;
    let active = b.selection.is_some();
    let w = ui.available_width();
    let r = row(ui, w, if active && w < 640. { 77. } else { 38. });
    let toggle = rect(r.min + vec2(0., 2.), if active { 83. } else { 126. }, 34.);
    if solid_button(
        ui,
        toggle,
        "select",
        "",
        if active {
            "Готово"
        } else {
            "Выбрать треки"
        },
        false,
        true,
    ) {
        b.selection = (!active).then(HashSet::new);
        return None;
    }
    if let Some(ids) = &mut b.selection {
        let count = indices
            .iter()
            .filter(|i| ids.contains(&list[**i].id))
            .count();
        let all = !indices.is_empty() && count == indices.len();
        let area = rect(toggle.right_top() + vec2(9., 0.), 118., 34.);
        if solid_button(
            ui,
            area,
            "select-all",
            "",
            if all {
                "Снять выбор"
            } else {
                "Выбрать все"
            },
            false,
            true,
        ) {
            if all {
                ids.clear()
            } else {
                ids.extend(indices.iter().map(|i| list[*i].id.clone()));
            }
        }
        label(
            ui,
            area.right_center() + vec2(12., 0.),
            &format!("Выбрано {count}"),
            12.,
            TEXT,
            99.,
        );
        let hidden = b.tab == Tab::Hidden;
        let mut p = if w < 640. {
            toggle.min + vec2(0., 41.)
        } else {
            r.min + vec2(320., 2.)
        };
        for (name, width, enabled, action) in [
            ("В очередь", 91., allow_queue, Pick::Queue),
            ("В плейлист", 99., true, Pick::List),
            (
                if hidden {
                    "Вернуть"
                } else {
                    "Скрыть"
                },
                82.,
                true,
                Pick::Hide,
            ),
        ] {
            if solid_button(
                ui,
                rect(p, width, 34.),
                name,
                "",
                name,
                false,
                count > 0 && enabled,
            ) {
                event = Some(action);
            }
            p.x += width + 8.;
        }
    }
    event
}

impl Mora {
    fn hide_library_tracks(&mut self, ids: Vec<String>) {
        let remove = self.shell.collection.tab == Tab::Hidden;
        let mut updated = self.shell.hidden.clone();
        for id in ids {
            if remove {
                updated.remove(&id);
            } else {
                updated.insert(id);
            }
        }
        if let Err(e) = self.store.set_hidden_tracks(&updated) {
            self.player.error = e.to_string();
            return;
        }
        self.shell.hidden = updated;
        self.shell.home_stamp = None;
        self.shell.collection.selection = None;
    }

    pub(super) fn collection_table(
        &mut self,
        ui: &mut Ui,
        fav: bool,
        custom: bool,
        start: Option<bool>,
    ) {
        let w = ui.available_width();
        let columns = Columns::new(w);
        let list = if custom { &self.results } else { &self.tracks };
        let b = &mut self.shell.collection;
        let indices = b.tracks(list, &self.shell.hidden, &self.filter, fav, custom);
        let mut event = selection(
            ui,
            b,
            list,
            &indices,
            self.player.external_queue().is_none(),
        );
        let seconds = indices.iter().map(|i| list[*i].duration).sum();
        let status = row(ui, w, 38.);
        label(
            ui,
            status.left_center(),
            &format!("{} · {}", home::count_text(indices.len()), length(seconds)),
            12.,
            MUTED,
            w,
        );
        ui.add_space(9.);
        columns.header(ui, b, w, fav, custom);
        if indices.is_empty() {
            let r = row(ui, w, 75.);
            let msg = if b.filters.duplicates {
                "Дубликатов не найдено."
            } else if b.tab == Tab::Hidden {
                "Нет скрытых треков"
            } else if list.is_empty() {
                "Добавьте музыку с устройства или из поиска"
            } else {
                "По этому запросу треков нет"
            };
            medium(ui, r.left_center(), msg, 14., TEXT, w);
            return;
        }
        for (i, r) in visible_rows(ui, w, indices.len(), 56.) {
            let j = indices[i];
            let t = &list[j];
            let p = r.left_center();
            let x = columns.cover;
            let active = self.player.current().is_some_and(|s| s.source == t.source);
            let area = hit(ui, r, ("library-track", i, &t.id), "");
            let selected = self
                .shell
                .collection
                .selection
                .as_ref()
                .is_some_and(|ids| ids.contains(&t.id));
            if active || selected {
                ui.painter().rect_filled(r, 10, MINT.gamma_multiply(0.13));
            } else if area.contains_pointer() {
                ui.painter().rect_filled(r, 10, wash(14));
            }
            let middle = p + vec2(x / 2., 0.);
            if self.shell.collection.selection.is_some() {
                symbol(
                    ui,
                    middle,
                    if selected {
                        icon::CHECK_SQUARE
                    } else {
                        icon::SQUARE
                    },
                    18.,
                    if selected { MINT } else { TEXT },
                    selected,
                );
            } else if active {
                glyph(ui, middle, icon::WAVEFORM, 17., MINT);
            } else {
                glyph(ui, middle, &(i + 1).to_string(), 12., MUTED);
            }
            let art = r.min + vec2(x, 8.);
            self.cover(ui, t, art, 40.);
            if area.hovered() {
                ui.painter()
                    .rect_filled(rect(art, 40., 40.), 7, Color32::from_black_alpha(120));
                symbol(ui, art + vec2(20., 20.), icon::PLAY, 17., WHITE, true);
            }
            columns.metadata(ui, r, t, fav, active);
            if area.clicked() {
                if let Some(ids) = &mut self.shell.collection.selection {
                    if !ids.remove(&t.id) {
                        ids.insert(t.id.clone());
                    }
                } else {
                    event = Some(Pick::Play(i));
                }
            }
            if self.shell.collection.selection.is_none() {
                for (offset, width, top, name, cmd) in [
                    (
                        x + 52.,
                        columns.album - x - 65.,
                        29.,
                        &t.artist,
                        Pick::Artist(j),
                    ),
                    (
                        columns.album,
                        columns.beat - columns.album - 15.,
                        18.,
                        &t.album,
                        Pick::Album(j),
                    ),
                ] {
                    if width <= 0. || name.is_empty() {
                        continue;
                    }
                    let width = width.min(
                        ui.painter()
                            .layout_no_wrap(name.clone(), FontId::proportional(13.), TEXT)
                            .size()
                            .x,
                    );
                    let link = rect(r.min + vec2(offset, top), width, 20.);
                    let resp = hit(ui, link, ("collection-link", i, top as u8), name);
                    if resp.hovered() {
                        ui.painter()
                            .hline(link.x_range(), link.bottom(), Stroke::new(1_f32, SOFT));
                    }
                    if resp.clicked() {
                        event = Some(cmd);
                    }
                }
            }
            if w >= 470. {
                let p = r.right_center() - vec2(70., 0.);
                let liked = t.reaction > 0;
                let heart = hit(
                    ui,
                    Rect::from_center_size(p, Vec2::splat(33.)),
                    ("library-heart", i),
                    if liked {
                        "Убрать из любимого"
                    } else {
                        "Нравится"
                    },
                );
                symbol(
                    ui,
                    p,
                    icon::HEART,
                    18.,
                    if liked {
                        MINT
                    } else if heart.hovered() {
                        WHITE
                    } else {
                        MUTED
                    },
                    liked,
                );
                if heart.clicked() {
                    event = Some(Pick::One(
                        j,
                        controls::Action::React(if liked { 0 } else { 1 }),
                    ));
                }
            }
            let p = r.right_center() - vec2(30., 0.);
            let dots = hit(
                ui,
                Rect::from_center_size(p, Vec2::splat(32.)),
                ("library-options", i),
                "Ещё",
            );
            glyph(
                ui,
                p,
                icon::DOTS_THREE,
                20.,
                if dots.hovered() { WHITE } else { MUTED },
            );
            let mut menu = |ui: &mut Ui| {
                ui.set_min_width(218.);
                ui.spacing_mut().item_spacing.y = 4.;
                if custom && let Some(cmd) = self.lists.entry_menu(ui, list, j) {
                    event = Some(Pick::One(j, cmd));
                }
                if let Some(cmd) = controls::actions(ui, t, &self.player, None) {
                    event = Some(Pick::One(j, cmd));
                }
                if !custom
                    && ui
                        .button(if self.shell.collection.tab == Tab::Hidden {
                            "Вернуть в медиатеку"
                        } else {
                            "Скрыть из медиатеки"
                        })
                        .clicked()
                {
                    event = Some(Pick::HideOne(j));
                    ui.close_menu();
                }
            };
            area.context_menu(&mut menu);
            let id = dots.id.with("menu");
            if dots.clicked() {
                ui.memory_mut(|m| m.toggle_popup(id));
            }
            popup::popup_above_or_below_widget(
                ui,
                id,
                &dots,
                AboveOrBelow::Above,
                popup::PopupCloseBehavior::CloseOnClickOutside,
                |ui| {
                    menu(ui);
                    if ui.input(|i| i.pointer.any_click())
                        && ui.rect_contains_pointer(ui.min_rect())
                    {
                        ui.memory_mut(|m| m.close_popup());
                    }
                },
            );
        }
        let selected = || {
            indices.iter().map(|&i| &list[i]).filter(|t| {
                self.shell
                    .collection
                    .selection
                    .as_ref()
                    .is_some_and(|ids| ids.contains(&t.id))
            })
        };
        match event.or_else(|| start.map(|_| Pick::Play(0))) {
            Some(Pick::Play(i)) => {
                let mut queue: Vec<_> = indices.iter().map(|&j| list[j].clone()).collect();
                if start == Some(true) {
                    for (n, t) in queue.iter_mut().enumerate() {
                        t.original_index = Some(n);
                    }
                    queue.shuffle(&mut rand::rng());
                }
                self.player.start(queue, i);
                self.player.shuffled = start == Some(true);
            }
            Some(Pick::One(j, cmd)) => self.apply_action(list[j].clone(), cmd),
            Some(Pick::HideOne(j)) => self.hide_library_tracks(vec![list[j].id.clone()]),
            Some(Pick::Hide) => {
                let ids = selected().map(|t| t.id.clone()).collect();
                self.hide_library_tracks(ids);
            }
            Some(Pick::List) => self.lists.new_playlist(selected().cloned().collect()),
            Some(Pick::Queue) => {
                for t in selected() {
                    self.player.enqueue(t.clone(), false);
                }
                self.shell.collection.selection = None;
            }
            Some(Pick::Album(j)) => {
                self.open_album(list[j].album.clone(), home::album_artist(&list[j]).into())
            }
            Some(Pick::Artist(j)) => {
                let name = list[j].artist.clone();
                self.open_tab(Tab::Artists);
                self.shell.collection.group = Some((name, String::new()));
            }
            None => {}
        }
    }
}
