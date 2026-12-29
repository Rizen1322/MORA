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
    format!("{} {}", d.day(), crate::i18n::label(MONTHS[d.month() as usize - 1]))
}

struct Columns {
    cover: f32,
    album: f32,
    beat: f32,
    date: f32,
    duration: f32,
    actions: f32,
    title: f32,
}

fn camelot_compatible(a: &str, b: &str) -> bool {
    let parse = |s: &str| -> Option<(u8, char)> {
        let s = s.trim();
        let (num, mode) = s.split_at_checked(s.len().checked_sub(1)?)?;
        let n = num.parse::<u8>().ok()?;
        let m = mode.chars().next()?.to_ascii_uppercase();
        ((1..=12).contains(&n) && (m == 'A' || m == 'B')).then_some((n, m))
    };
    let (Some((na, ma)), Some((nb, mb))) = (parse(a), parse(b)) else {
        return false;
    };
    if na == nb {
        return true;
    }
    if ma == mb {
        let diff = (na as i8 - nb as i8).abs();
        return diff == 1 || diff == 11;
    }
    false
}

impl Columns {
    fn new(w: f32, duration_visible: bool, large_cover_button: bool) -> Self {
        // Match the desktop tracklist grid. Removing a column frees its gap, too.
        let wide = w > 950.;
        let cover = if wide { 66. } else { 54. };
        let title = cover + if large_cover_button { 56. } else { 52. };
        let actions = w - if w >= 470. { 86. } else { 49. };
        let duration = actions
            - if !duration_visible || w < 330. {
                0.
            } else if wide {
                76.
            } else {
                54.
            };
        let date = if wide { duration - 116. } else { duration };
        let beat = if wide { date - 100. } else { date };
        let gap = if wide { 12. } else { 8. };
        let album = if w >= 500. {
            let ratio = if wide { 4. / 7. } else { 3. / 5. };
            cover + gap + (beat - cover - 2. * gap) * ratio
        } else {
            beat
        };
        Self {
            cover,
            title,
            album,
            beat,
            date,
            duration,
            actions,
        }
    }

    fn header(&self, ui: &mut Ui, b: &mut Browser, w: f32, fav: bool, custom: bool) {
        let colors = palette(ui.ctx());
        let r = row(ui, w, 35.);
        let p = r.left_center();
        ui.painter().hline(
            r.x_range().shrink(10.),
            r.bottom(),
            Stroke::new(
                1_f32,
                blend(colors.line, colors.accent, 0.16).gamma_multiply(0.55),
            ),
        );
        glyph(ui, p + vec2(self.cover / 2., 0.), "#", 11., colors.muted);
        for (x, to, text, key) in [
            (self.cover, self.album, crate::i18n::tr("Название", "Title"), Sort::Title),
            (self.album, self.beat, crate::i18n::tr("Альбом", "Album"), Sort::Album),
            (self.beat, self.date, crate::i18n::tr("BPM · тон", "BPM · key"), Sort::Bpm),
            (
                self.date,
                self.duration,
                if fav {
                    crate::i18n::tr("Нравится", "Like")
                } else {
                    crate::i18n::tr("Добавлен", "Added")
                },
                Sort::Added,
            ),
            (self.duration, self.actions, crate::i18n::tr("Время", "Time"), Sort::Duration),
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
                blend(colors.muted, colors.primary, motion::hover(&resp)),
                to - x - 4.,
            );
        }
    }

    fn metadata(
        &self,
        ui: &Ui,
        r: Rect,
        t: &Track,
        fav: bool,
        active: bool,
        links: bool,
        current_key: Option<(f64, &str)>,
    ) -> Option<controls::Action> {
        let colors = palette(ui.ctx());
        let p = r.left_center();
        let x = self.title;
        let mut action = None;
        let width = self.album - x - 12.;
        let title = p + vec2(x, -10.);
        let artist = p + vec2(x, 10.);
        let color = if active { colors.soft } else { colors.primary };
        if links {
            if motion::text_link(ui, title, &t.title, font("medium", 15.), color, width) {
                action = Some(controls::Action::Album);
            }
            if let Some(name) = motion::artist_links(ui, artist, t, 13., colors.text, width) {
                action = Some(controls::Action::NamedArtist(name));
            }
        } else {
            medium(ui, title, &t.title, 15., color, width);
            label(ui, artist, &t.artist, 13., colors.text, width);
        }
        if self.album < self.beat {
            let album = p + vec2(self.album, 0.);
            let width = self.beat - self.album - 15.;
            if links {
                if motion::text_link(
                    ui,
                    album,
                    &t.album,
                    FontId::proportional(13.),
                    colors.text,
                    width,
                ) {
                    action = Some(controls::Action::Album);
                }
            } else {
                label(ui, album, &t.album, 13., colors.text, width);
            }
        }
        if self.beat < self.date {
            let mut compatible = false;
            let text = if !t.available {
                crate::i18n::tr("Недоступен", "Unavailable").into()
            } else if let Some(a) = &t.features {
                let bpm = a.bpm.map_or_else(|| "—".into(), |v| format!("{v:.0}"));
                if !active
                    && let (Some((cur_bpm, cur_cam)), Some(tb), Some(tc)) =
                        (current_key, a.bpm, a.camelot.as_deref())
                    && cur_bpm > 0.
                    && tb > 0.
                    && ((tb - cur_bpm) / cur_bpm).abs() <= 0.08
                    && camelot_compatible(cur_cam, tc)
                {
                    compatible = true;
                }
                match &a.camelot {
                    Some(k) if compatible => format!("{bpm} · {k} ✦"),
                    Some(k) => format!("{bpm} · {k}"),
                    None => bpm,
                }
            } else {
                "—".into()
            };
            let pos = p + vec2(self.beat, 0.);
            let color = if compatible {
                colors.accent
            } else {
                colors.muted
            };
            label(ui, pos, &text, 12., color, 94.);
            if compatible {
                ui.interact(rect(pos - vec2(0., 10.), 94., 20.), ui.id().with(("compat", &t.id)), Sense::hover())
                    .on_hover_text(crate::i18n::tr("Гармонически совместим с текущим треком", "Harmonically compatible with the current track"));
            }
        }
        if self.date < self.duration {
            label(
                ui,
                p + vec2(self.date, 0.),
                &added(if fav { t.liked_at } else { t.added_at }),
                12.,
                colors.muted,
                106.,
            );
        }
        if self.duration < self.actions && t.duration > 0. {
            label(
                ui,
                p + vec2(self.duration, 0.),
                &time(t.duration),
                13.,
                colors.text,
                51.,
            );
        }
        action
    }
}

enum Pick {
    Play(usize),
    Toggle,
    Queue,
    List,
    Hide,
    One(usize, controls::Action),
    HideOne(usize),
}

fn selection(
    ui: &mut Ui,
    b: &mut Browser,
    list: &[Track],
    indices: &[usize],
    allow_queue: bool,
) -> Option<Pick> {
    let colors = palette(ui.ctx());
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
            crate::i18n::tr("Готово", "Done")
        } else {
            crate::i18n::tr("Выбрать треки", "Select tracks")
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
                crate::i18n::tr("Снять выбор", "Deselect")
            } else {
                crate::i18n::tr("Выбрать все", "Select all")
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
            &crate::i18n::format_tr!("Выбрано {count}", "Selected {count}"),
            12.,
            colors.text,
            99.,
        );
        let hidden = b.tab == Tab::Hidden;
        let mut p = if w < 640. {
            toggle.min + vec2(0., 41.)
        } else {
            r.min + vec2(320., 2.)
        };
        for (name, width, enabled, action) in [
            (crate::i18n::tr("В очередь", "Queue"), 91., allow_queue, Pick::Queue),
            (crate::i18n::tr("В плейлист", "Add to playlist"), 99., true, Pick::List),
            (
                if hidden {
                    crate::i18n::tr("Вернуть", "Restore")
                } else {
                    crate::i18n::tr("Скрыть", "Hide")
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
        self.shell.collection.suggestions = None;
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
        let colors = palette(ui.ctx());
        let w = ui.available_width();
        let compact = self.shell.compact_rows;
        let artwork = self.shell.track_artwork;
        let columns = Columns::new(w, self.shell.track_duration, compact || !artwork);
        let list = if custom { &self.results } else { &self.tracks };
        let b = &mut self.shell.collection;
        let filtered = b.tracks(list, &self.shell.hidden, &self.filter, fav, custom);
        let indices = &filtered.items;
        let playlist = matches!(self.lists.view, lists::View::Playlist(_));
        let mut event = if fav || playlist && b.selection.is_none() {
            let count = home::count_text(indices.len());
            let p = ui.next_widget_position() + vec2(w - 76., -35.);
            label(ui, p, &count, 12., colors.muted, 76.);
            None
        } else {
            let action = selection(
                ui,
                b,
                list,
                indices,
                self.player.external_queue().is_none(),
            );
            let seconds = filtered.seconds;
            let status = row(ui, w, 38.);
            label(
                ui,
                status.left_center(),
                &format!("{} · {}", home::count_text(indices.len()), length(seconds)),
                12.,
                colors.muted,
                w,
            );
            ui.add_space(9.);
            action
        };
        columns.header(ui, b, w, fav, custom);
        ui.add_space(6.);
        if indices.is_empty() {
            let r = row(ui, w, 75.);
            let msg = if fav {
                crate::i18n::tr("Ничего не нашлось. Попробуйте другое название.", "No matches. Try another title.")
            } else if b.filters.duplicates {
                crate::i18n::tr("Дубликатов не найдено.", "No duplicates found.")
            } else if b.tab == Tab::Hidden {
                crate::i18n::tr("Нет скрытых треков", "No hidden tracks")
            } else if list.is_empty() {
                crate::i18n::tr("Добавьте музыку с устройства или из поиска", "Add music from your device or Search")
            } else {
                crate::i18n::tr("По этому запросу треков нет", "No tracks match your search")
            };
            medium(ui, r.left_center(), msg, 14., colors.text, w);
            return;
        }
        let current_key = self.player.current().and_then(|c| {
            let f = c.features.as_ref()?;
            Some((f.bpm?, f.camelot.as_deref()?))
        });
        let row_height = if compact { 48. } else { 56. };
        for (i, r) in visible_rows(ui, w, indices.len(), row_height) {
            let j = indices[i];
            let t = &list[j];
            let x = columns.cover;
            let active = self
                .player
                .current()
                .is_some_and(|s| match (&s.entry, &t.entry) {
                    (Some(playing), Some(entry)) if playing.playlist == entry.playlist => {
                        playing.id == entry.id
                    }
                    _ => s.source.same_recording(&t.source),
                });
            let area = hit(ui, r, ("library-track", i, &t.id), "");
            let over = area.contains_pointer();
            let hover = motion::toggle(ui.ctx(), area.id.with("row"), over, 0.2);
            let shift = motion::toggle(ui.ctx(), area.id.with("shift"), over, 0.3);
            let r = r.translate(vec2(3. * shift, 0.));
            let p = r.left_center();
            let selected = self
                .shell
                .collection
                .selection
                .as_ref()
                .is_some_and(|ids| ids.contains(&t.id));
            let highlight =
                motion::toggle(ui.ctx(), area.id.with("active"), active || selected, 0.2);
            let background = colors
                .tint(15)
                .gamma_multiply(hover)
                .lerp_to_gamma(colors.accent.gamma_multiply(0.14), highlight);
            if background.a() > 0 {
                ui.painter().rect_filled(r, 10, background);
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
                    if selected { colors.accent } else { colors.text },
                    selected,
                );
            } else if active {
                equalizer(ui, middle, !self.player.paused);
            } else {
                glyph(ui, middle, &(i + 1).to_string(), 12., colors.muted);
            }
            let art_size = if compact { 36. } else { 40. };
            let button_width = columns.title - x - 12.;
            let center = p + vec2(x + button_width / 2., 0.);
            let art = Rect::from_center_size(center, Vec2::splat(art_size));
            let overlay = if artwork {
                self.cover(ui, t, art.min, art_size);
                let fade = motion::toggle(ui.ctx(), area.id.with("art"), over, 0.15);
                if fade > 0. {
                    ui.painter().rect_filled(
                        art,
                        8,
                        Color32::from_rgba_unmultiplied(3, 12, 8, (148. * fade) as u8),
                    );
                }
                fade
            } else {
                1.
            };
            if overlay > 0. {
                symbol(
                    ui,
                    center,
                    if active && !self.player.paused {
                        icon::PAUSE
                    } else {
                        icon::PLAY
                    },
                    17.,
                    if artwork {
                        Color32::WHITE
                    } else {
                        colors.primary
                    }
                    .gamma_multiply(overlay),
                    true,
                );
            }
            if let Some(action) = columns.metadata(
                ui,
                r,
                t,
                fav,
                active,
                self.shell.collection.selection.is_none(),
                current_key,
            ) {
                event = Some(Pick::One(j, action));
            }
            if area.clicked() {
                if let Some(ids) = &mut self.shell.collection.selection {
                    if !ids.remove(&t.id) {
                        ids.insert(t.id.clone());
                    }
                } else if t.available {
                    let button = Rect::from_center_size(center, Vec2::splat(button_width));
                    if area
                        .interact_pointer_pos()
                        .is_some_and(|p| button.contains(p))
                    {
                        event = Some(if active { Pick::Toggle } else { Pick::Play(i) });
                    } else if area.double_clicked() {
                        event = Some(Pick::Play(i));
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
                        crate::i18n::tr("Убрать из любимого", "Remove from Favorites")
                    } else {
                        crate::i18n::tr("Нравится", "Like")
                    },
                );
                symbol(
                    ui,
                    p,
                    icon::HEART,
                    18. * (1. - 0.08 * motion::press(&heart)),
                    if liked {
                        colors.accent
                    } else {
                        blend(colors.muted, colors.primary, motion::hover(&heart))
                            .gamma_multiply(hover)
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
                crate::i18n::tr("Ещё", "More"),
            );
            glyph(
                ui,
                p,
                icon::DOTS_THREE,
                20. * (1. - 0.08 * motion::press(&dots)),
                blend(colors.muted, colors.primary, motion::hover(&dots)).gamma_multiply(hover),
            );
            let mut menu = |ui: &mut Ui| {
                let mut hide = false;
                let cmd = lists::menu::track(ui, t, &self.player, None, |items| {
                    if custom {
                        return self.lists.entry_menu(items, list, j);
                    }
                    items.separator();
                    hide = if self.shell.collection.tab == Tab::Hidden {
                        items.item(icon::EYE, crate::i18n::tr("Вернуть в медиатеку", "Restore to library"))
                    } else {
                        items.item(icon::EYE_SLASH, crate::i18n::tr("Скрыть из медиатеки", "Hide from library"))
                    };
                    None
                });
                if let Some(cmd) = cmd {
                    event = Some(match cmd {
                        controls::Action::Play(_) => Pick::Play(i),
                        _ => Pick::One(j, cmd),
                    });
                } else if hide {
                    event = Some(Pick::HideOne(j));
                    ui.close_menu();
                    ui.memory_mut(|m| m.close_popup());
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
                menu,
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
            Some(Pick::Toggle) => self.play_pause(),
            Some(Pick::Play(i)) => {
                let mut queue: Vec<_> = indices.iter().map(|&j| list[j].clone()).collect();
                if playlist && start.is_some() && queue.iter().any(|t| t.reaction >= 0) {
                    queue.retain(|t| t.reaction >= 0);
                }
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
            None => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_match_ignores_invalid_metadata() {
        assert!(camelot_compatible("12A", "1a"));
        assert!(camelot_compatible(" 8B ", "8A"));
        for invalid in ["8А", "C♯", "🎵", "", "13A"] {
            assert!(!camelot_compatible(invalid, "8A"));
            assert!(!camelot_compatible("8A", invalid));
        }
    }

    #[test]
    fn track_columns_follow_available_width_and_visibility() {
        let full = Columns::new(1098., true, false);
        assert_eq!(full.cover, 66.);
        assert_eq!(full.title, 118.);
        assert_eq!(full.duration, 936.);
        assert_eq!(full.date, 820.);
        assert_eq!(full.beat, 720.);
        assert!((full.album - 438.).abs() < 1.);
        let hidden = Columns::new(1098., false, true);
        assert_eq!(hidden.duration, hidden.actions);
        assert_eq!(hidden.title, 122.);
        assert!(hidden.album > full.album);
        let compact = Columns::new(686., true, true);
        assert_eq!(compact.beat, compact.duration);
        assert!(compact.title < compact.album && compact.album < compact.beat);
        let narrow = Columns::new(350., true, false);
        assert_eq!(narrow.album, narrow.duration);
    }
}
