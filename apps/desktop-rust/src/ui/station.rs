use super::*;
use crate::{
    radio::Channel,
    wave::{Diversity, Mode, Mood},
};
mod program;
mod tuning;

fn source_title(source: Channel) -> &'static str {
    match source {
        Channel::Own => crate::i18n::tr("Моя коллекция", "My collection"),
        Channel::Yandex => crate::i18n::tr("Яндекс Музыка", "Yandex Music"),
        _ => source.name(),
    }
}

const DEFAULT: [&str; 5] = ["source", "tuning", "onAir", "upNext", "about"];

fn layout(order: &[String], hidden: &[String], narrow: bool) -> Vec<[Vec<&'static str>; 2]> {
    let custom = !hidden.is_empty() || (!order.is_empty() && order != DEFAULT);
    if !custom {
        return if narrow {
            vec![
                [DEFAULT[..2].to_vec(), vec![]],
                [DEFAULT[2..].to_vec(), vec![]],
            ]
        } else {
            vec![[DEFAULT[..2].to_vec(), DEFAULT[2..].to_vec()]]
        };
    }
    let mut keys = vec![];
    for key in order.iter().map(String::as_str).chain(DEFAULT) {
        if let Some(&known) = DEFAULT.iter().find(|k| **k == key)
            && !hidden.iter().any(|k| k == key)
            && !keys.contains(&known)
        {
            keys.push(known);
        }
    }
    keys.chunks(if narrow { 1 } else { 2 })
        .map(|pair| [vec![pair[0]], pair[1..].to_vec()])
        .collect()
}

impl Mora {
    fn active_channel(&self) -> Option<Channel> {
        self.selected_wave().map(|r| r.choice.channel)
    }

    pub(crate) fn play_spotify_preview(&mut self) {
        if self.pending.is_some() {
            self.shell.wave_autostart = true;
        } else if !self.results.is_empty() {
            self.start_wave(0);
        } else {
            self.preview();
            self.shell.wave_autostart = true;
        }
    }

    pub(super) fn wave_page(&mut self, ui: &mut Ui) {
        if self.shell.wave_autostart && self.pending.is_none() {
            self.shell.wave_autostart = false;
            if !self.results.is_empty() {
                self.start_wave(0);
            }
        }
        let w = (ui.available_width() - 2.).min(1178.);
        let top = ui.cursor().min + vec2(((ui.available_width() - w - 2.) * 0.5).round(), 0.);
        let bounds = rect(top, w, ui.available_height());
        ui.scope_builder(UiBuilder::new().max_rect(bounds), |ui| {
            ui.set_width(w);
            ui.spacing_mut().item_spacing.y = 0.;
            self.wave_dashboard(ui, w);
        });
    }

    fn wave_dashboard(&mut self, ui: &mut Ui, w: f32) {
        let c = palette(ui.ctx());
        let container = w + if w > 850. { 102. } else { 68. };
        let pad = (container * 0.025).clamp(15., 25.).round() + 1.;
        let title_size = (container * 0.05).clamp(29., 49.);
        let height = ((container * 0.04).clamp(22., 44.) - 36. + title_size * 1.05 + 23.).round();
        let top = row(ui, w, height);
        let y = top.bottom() - 23. - title_size * 0.5;
        let mut title = text::LayoutJob::simple_singleline(
            crate::i18n::tr("Моя волна", "My Wave").into(),
            font("display", title_size),
            c.primary,
        );
        title.sections[0].format.extra_letter_spacing = -title_size * 0.069;
        title.wrap.max_width = w - 94.;
        title.wrap.max_rows = 1;
        let galley = ui.painter().layout_job(title);
        ui.painter().galley(
            pos2(top.left(), y - 1. - galley.size().y * 0.5),
            galley,
            c.primary,
        );
        let link = rect(pos2(top.right() - 87., y - 17.), 87., 34.);
        let response = hit(ui, link, "wave-library", crate::i18n::tr("Коллекция", "Collection"));
        let fg = blend(c.text, c.soft, motion::hover(&response));
        label(ui, link.left_center(), crate::i18n::tr("Коллекция", "Collection"), 13., fg, 70.);
        glyph(
            ui,
            link.right_center() - vec2(7., 0.),
            icon::ARROW_UP_RIGHT,
            15.,
            fg,
        );
        if response.clicked() {
            self.navigate(Page::Library);
            return;
        }

        let channels = [
            (Channel::Own, icon::MUSIC_NOTES, true),
            (Channel::Online, icon::WAVEFORM, true),
            (
                Channel::Yandex,
                icon::RADIO,
                self.store.accounts.yandex.is_some(),
            ),
            (
                Channel::Spotify,
                icon::SPOTIFY_LOGO,
                self.player.spotify.is_some(),
            ),
        ];
        let visible = channels
            .iter()
            .filter(|(_, _, available)| *available)
            .count();
        let active = self.active_channel() == Some(self.choice.channel);
        let count = if active {
            self.player
                .queue
                .len()
                .saturating_sub(self.player.index + 1)
        } else {
            self.results.len()
        };
        let has_plan = active
            && self
                .player
                .local
                .as_ref()
                .and_then(audio::Session::next_plan)
                .is_some();
        let has_station = active && self.active_station_label().is_some();
        let details_progress = motion::toggle(
            ui.ctx(),
            Id::new("wave-details"),
            self.shell.wave_details,
            0.2,
        );
        let place = &self.shell.appearance.wave;
        let hidden: Vec<_> = DEFAULT
            .iter()
            .filter(|key| !place.visible(key))
            .map(|key| key.to_string())
            .collect();
        let narrow = container <= 630.;
        let rows = layout(&place.order, &hidden, narrow);
        let default = hidden.is_empty() && (place.order.is_empty() || place.order == DEFAULT);
        let left = if narrow {
            w
        } else if default {
            ((w - 16.) * 0.9 / 2.15).round()
        } else {
            ((w - 16.) / 2.).round()
        };
        let yandex = self.choice.channel == Channel::Yandex;
        let wave = appearance::Area::Wave;
        let notes: Vec<_> = self
            .shell
            .appearance
            .blocks
            .iter()
            .filter(|b| b.area == wave)
            .cloned()
            .collect();
        let note = |id: &str| notes.iter().find(|b| b.id == id);
        let measure = |ui: &Ui, state: &catalog::yandex::tuning::Tuning, key: &str, width: f32| {
            let inside = width - 2. * pad;
            let side = (container * 0.18).clamp(72., 156.).min(inside * 0.43);
            match key {
                "source" => {
                    2. * pad
                        + 174.
                        + 44. * (visible - 2) as f32
                        + if has_station { 44. } else { 0. }
                }
                "tuning" if yandex => 2. * pad + tuning::yandex_height(ui, state, inside),
                "tuning" => 2. * pad + 358. + if inside < 334. { 21. } else { 0. },
                "onAir" => {
                    2. * pad
                        + if active {
                            side.max(135.) + 74. + if has_plan { 26. } else { 0. }
                        } else {
                            155.
                        }
                }
                "upNext" => {
                    2. * pad
                        + if count == 0 {
                            78.
                        } else {
                            31. + count.min(5) as f32 * 57.
                                + if count > 5 && active { 51. } else { 0. }
                        }
                }
                "about" => 44. + details_progress * (if inside < 395. { 144. } else { 108. }),
                _ => note(key).map_or(0., |b| b.height(ui, width)),
            }
        };
        if !narrow {
            appearance::mark_grid(ui, wave, ui.cursor().min.x, w, 16.);
        }
        let custom = !notes.is_empty() || self.shell.appearance.frames.contains_key(&wave);
        let keys = place
            .order
            .iter()
            .filter(|k| place.visible(k))
            .filter_map(|k| {
                DEFAULT
                    .iter()
                    .copied()
                    .find(|&id| k == id)
                    .or_else(|| note(k).map(|b| b.id.as_str()))
            });
        let mut cards = Vec::new();
        if custom && narrow {
            for key in keys {
                let frame = self.shell.appearance.frame(wave, key);
                let h = frame.size(measure(ui, &self.tuning, key, w)).max(30.);
                cards.push((cards.len(), vec![key], row(ui, w, h)));
                ui.add_space(16.);
            }
        } else if custom {
            let (cells, h) =
                self.shell
                    .appearance
                    .grid_rects(wave, keys, w, Vec2::splat(16.), |key, w| {
                        measure(ui, &self.tuning, key, w)
                    });
            let area = row(ui, w, h);
            for (i, (key, r)) in cells.into_iter().enumerate() {
                cards.push((i, vec![key], r.translate(area.min.to_vec2())));
            }
            ui.add_space(16.);
        } else {
            for columns in rows {
                let widths = [left, w - left - 16.];
                let heights = [0, 1].map(|i| {
                    columns[i]
                        .iter()
                        .map(|k| measure(ui, &self.tuning, k, widths[i]))
                        .sum::<f32>()
                });
                let area = row(ui, w, heights[0].max(heights[1]));
                for (i, column) in columns.iter().enumerate() {
                    if column.is_empty() {
                        continue;
                    }
                    let r = rect(
                        area.min + vec2(if i == 0 { 0. } else { left + 16. }, 0.),
                        widths[i],
                        heights[i],
                    );
                    cards.push((i, column.clone(), r));
                }
                ui.add_space(16.);
            }
        }
        for (i, column, r) in cards {
            let enter = motion::arrive(
                ui.ctx(),
                Id::new(("wave-card", column[0])),
                0.035 * i as f32,
                0.42,
            );
            let r = r.translate(vec2(0., 10. * (1. - enter)));
            let mut card = ui.new_child(UiBuilder::new().id_salt(column[0]).max_rect(r));
            card.multiply_opacity(enter);
            let ui = &mut card;
            let radius = c.radius.unwrap_or(18);
            ui.painter()
                .rect(r, radius, c.card, (1., c.line), StrokeKind::Inside);
            motion::spotlight(ui, r, ui.id(), radius, self.shell.tint);
            let mut y = r.top();
            for &key in &column {
                let h = if custom {
                    r.height()
                } else {
                    measure(ui, &self.tuning, key, r.width())
                };
                if y > r.top() {
                    ui.painter()
                        .hline(r.x_range(), y, Stroke::new(1_f32, c.line));
                }
                let block = rect(pos2(r.left(), y), r.width(), h);
                let min_w = 220. + 2. * pad;
                let content_w = block.width().max(min_w);
                let content_h = if custom {
                    measure(ui, &self.tuning, key, content_w)
                } else {
                    h
                };
                let mut draw = |ui: &mut Ui, block: Rect| {
                    let inner = block.shrink(pad);
                    match key {
                        "source" => self.wave_source(ui, inner, &channels),
                        "tuning" => self.wave_tuning(ui, inner),
                        "onAir" => self.on_air(ui, inner, container),
                        "upNext" => self.up_next(ui, inner, count),
                        "about" => {
                            self.about_wave(ui, block.shrink2(vec2(pad, 0.)), details_progress)
                        }
                        _ => {
                            if let Some(b) = note(key) {
                                b.draw(ui, block);
                            }
                        }
                    }
                };
                if custom && (block.width() < min_w || block.height() < content_h) {
                    let mut content = ui.new_child(UiBuilder::new().max_rect(block));
                    content.set_clip_rect(block.intersect(ui.clip_rect()));
                    ScrollArea::both().id_salt(key).show(&mut content, |ui| {
                        let r = row(ui, content_w, content_h);
                        draw(ui, r);
                    });
                } else {
                    draw(ui, block);
                }
                appearance::mark(ui, appearance::Area::Wave, key, block);
                if self.page != Page::Online(Catalog::Wave) {
                    return;
                }
                y += h;
            }
        }
        if self.pending.is_none() && !self.status.is_empty() {
            ui.label(&self.status);
        }
    }

    fn wave_source(&mut self, ui: &mut Ui, r: Rect, channels: &[(Channel, &str, bool)]) {
        let c = palette(ui.ctx());
        let head = rect(r.min, r.width(), 21.);
        bold(
            ui,
            head.left_center(),
            crate::i18n::tr("Источник", "Source"),
            16.,
            c.primary,
            r.width(),
        );
        let remaining = channels.iter().filter(|(_, _, connected)| !connected);
        if remaining.clone().next().is_some() {
            let narrow = r.width() < 240.;
            let width = if narrow { 89. } else { 149. };
            let add = rect(head.right_top() - vec2(width, 4.), width, 29.);
            let action = hit(ui, add, "connect-wave", crate::i18n::tr("Подключить источник", "Connect a source"));
            let color = blend(c.text, c.soft, motion::hover(&action));
            ui.painter().text(
                add.right_center(),
                Align2::RIGHT_CENTER,
                if narrow {
                    crate::i18n::tr("Подключить", "Connect")
                } else {
                    crate::i18n::tr("Подключить источник", "Connect a source")
                },
                FontId::proportional(12.),
                color,
            );
            let id = action.id.with("menu");
            if action.clicked() {
                ui.memory_mut(|m| m.toggle_popup(id));
            }
            popup::popup_above_or_below_widget(
                ui,
                id,
                &action,
                AboveOrBelow::Below,
                popup::PopupCloseBehavior::CloseOnClick,
                |ui| {
                    lists::menu::show(ui, id, 218., |m| {
                        for &(ch, ico, _) in remaining {
                            if m.item(ico, source_title(ch)) {
                                if ch == Channel::Spotify {
                                    self.connect_spotify();
                                } else {
                                    self.connect_yandex();
                                }
                                return Some(());
                            }
                        }
                        None
                    });
                },
            );
        }
        let mut y = r.top() + 34.;
        for &(ch, ico, _) in channels.iter().filter(|(_, _, connected)| *connected) {
            let area = rect(pos2(r.left(), y), r.width(), 40.);
            let active = self.choice.channel == ch;
            let response = hit(ui, area, ("source", source_title(ch)), "");
            let selected = motion::toggle(ui.ctx(), response.id.with("active"), active, 0.18);
            let over = motion::hover(&response);
            ui.painter().rect(
                area,
                9,
                c.tint(11)
                    .gamma_multiply(over)
                    .lerp_to_gamma(c.accent.gamma_multiply(0.12), selected),
                Stroke::new(1_f32, c.accent.gamma_multiply(0.52 * selected)),
                StrokeKind::Inside,
            );
            let fg = blend(c.text, c.primary, selected.max(over));
            let yandex = ch == Channel::Yandex;
            if yandex {
                let width = ui
                    .painter()
                    .layout_no_wrap(source_title(ch).into(), FontId::proportional(13.), fg)
                    .size()
                    .x;
                let p = area.left_center() + vec2(26. + width, 0.);
                let link = hit(
                    ui,
                    Rect::from_center_size(p, Vec2::splat(30.)),
                    "wave-storefront",
                    crate::i18n::tr("Открыть Яндекс Музыку", "Open Yandex Music"),
                );
                glyph(
                    ui,
                    p,
                    icon::ARROW_UP_RIGHT,
                    14.,
                    blend(fg, c.soft, motion::hover(&link)),
                );
                if link.clicked() {
                    self.navigate(Page::Online(Catalog::Yandex));
                    return;
                }
            } else {
                glyph(ui, area.left_center() + vec2(18., 0.), ico, 16., fg);
            }
            label(
                ui,
                area.left_center() + vec2(if yandex { 11. } else { 35. }, 0.),
                source_title(ch),
                13.,
                fg,
                r.width() - 48.,
            );
            if response.clicked() && !active {
                self.select_source(ch);
                self.shell.wave_autostart = false;
                self.preview();
            }
            y += 44.;
        }
        if let Some(station) = self.selected_wave().and_then(|r| r.choice.station_label()) {
            let pill = rect(pos2(r.left(), y + 2.), r.width(), 36.);
            ui.painter().rect(
                pill,
                9,
                c.accent.gamma_multiply(0.12),
                Stroke::new(1_f32, c.accent.gamma_multiply(0.45)),
                StrokeKind::Inside,
            );
            label(
                ui,
                pill.left_center() + vec2(12., 0.),
                &station,
                12.5,
                c.primary,
                r.width() - 48.,
            );
            if icon_button(
                ui,
                pill.right_center() - vec2(18., 0.),
                crate::i18n::tr("Отменить и вернуться к «Моей волне»", "Cancel and return to My Wave"),
                icon::X,
                15.,
                false,
            )
            .clicked()
            {
                self.reset_station_to_wave();
            }
            y += 44.;
        }
        let active = self.active_channel() == Some(self.choice.channel);
        let playing = active && !self.player.paused;
        let name = if playing {
            crate::i18n::tr("Пауза", "Pause")
        } else if active {
            crate::i18n::tr("Продолжить", "Continue")
        } else if self.pending.is_some() {
            crate::i18n::tr("Подбираю музыку…", "Picking music…")
        } else if self.choice.channel == Channel::Online {
            crate::i18n::tr("Включить радио", "Start radio")
        } else {
            crate::i18n::tr("Поймать волну", "Catch the Wave")
        };
        let width = (ui
            .painter()
            .layout_no_wrap(name.into(), font("bold", 13.), c.primary)
            .size()
            .x
            + 60.)
            .round();
        let button = rect(pos2(r.left(), y + 10.), width.min(r.width()), 43.);
        if solid_button(
            ui,
            button,
            "play-wave",
            if playing { icon::PAUSE } else { icon::PLAY },
            name,
            true,
            active || !self.results.is_empty(),
        ) {
            if active {
                self.player.toggle()
            } else {
                self.start_wave(0);
            }
        }
        if active
            && solid_button(
                ui,
                rect(button.right_top() + vec2(8., 0.), 43., 43.),
                "next-wave",
                icon::SKIP_FORWARD,
                "",
                false,
                true,
            )
        {
            self.player.step(1);
        }
    }

    fn about_wave(&mut self, ui: &mut Ui, r: Rect, open: f32) {
        let c = palette(ui.ctx());
        let summary = rect(r.min, r.width(), 44.);
        if hit(ui, summary, "wave-info", "").clicked() {
            self.shell.wave_details = !self.shell.wave_details;
        }
        symbol(
            ui,
            summary.left_center() + vec2(4., 0.),
            if self.shell.wave_details {
                icon::CARET_DOWN
            } else {
                icon::CARET_RIGHT
            },
            10.,
            c.text,
            true,
        );
        label(
            ui,
            summary.left_center() + vec2(13., 0.),
            crate::i18n::tr("Как собирается подборка?", "How are tracks picked?"),
            12.,
            c.text,
            r.width() - 15.,
        );
        if open <= 0. {
            return;
        }
        let bounds = Rect::from_min_max(summary.left_bottom(), r.max);
        let mut child = ui.new_child(UiBuilder::new().max_rect(bounds));
        child.set_clip_rect(bounds.intersect(ui.clip_rect()));
        child.multiply_opacity(open);
        let ui = &mut child;
        ui.spacing_mut().item_spacing.y = 8.;
        let text = match self.choice.channel {
            Channel::Own => crate::i18n::tr("Лайки, дослушивания и пропуски влияют на следующие треки.", "Likes, full plays and skips influence what plays next."),
            Channel::Yandex => crate::i18n::tr("Яндекс Музыка использует рекомендации вашего аккаунта.", "Yandex Music uses your account recommendations."),
            Channel::Online => {
                crate::i18n::tr("MORA ищет похожую музыку в YouTube Music и SoundCloud и учитывает ваши оценки.", "MORA finds similar music on YouTube Music and SoundCloud and takes your ratings into account.")
            }
            Channel::Spotify => {
                crate::i18n::tr("Подборка из доступного каталога, вашей библиотеки, недавних и часто прослушиваемых треков Spotify.", "Picks from the Spotify catalog, your library and tracks you've played recently or often.")
            }
        };
        ui.label(RichText::new(text).size(12.).color(c.text));
        ui.horizontal_wrapped(|ui| {
            lists::menu::dropdown::<()>(ui, "AutoMix", 324., |m| {
                self.mix_items(m, lists::menu::Section::Main);
                None
            });
            lists::menu::dropdown::<()>(ui, crate::i18n::tr("Радио", "Radio"), 280., |m| {
                if m.toggle(crate::i18n::tr("Радио после очереди", "Radio after queue"), &mut self.wave_settings.continue_radio) {
                    self.save_settings();
                }
                if self.choice.channel == Channel::Spotify {
                    m.note(crate::i18n::tr("Волна Spotify использует только треки Spotify. Для продолжения нужен доступ к сервису.", "Spotify Wave only plays Spotify tracks. You need access to Spotify to continue."));
                } else {
                    m.note(crate::i18n::tr("Поиск по названию и исполнителю прослушанных треков. Без сети продолжит локальная волна.", "Searches for music using titles and artists you've played. Your local Wave takes over offline."));
                }
                None
            });
            if self.pending.is_none()
                && self.active_channel() != Some(self.choice.channel)
                && lists::menu::chip(ui, icon::ARROW_CLOCKWISE, crate::i18n::tr("Обновить подборку", "Refresh picks"), false).clicked()
            {
                self.preview();
            }
        });
    }
}

#[test]
fn station_layout_preserves_order_and_filters_hidden_sections() {
    let standard = layout(&[], &[], false);
    assert_eq!(standard[0][0], ["source", "tuning"]);
    assert_eq!(standard[0][1], ["onAir", "upNext", "about"]);
    assert_eq!(layout(&[], &[], true).len(), 2);
    let custom = layout(
        &["upNext".into(), "source".into(), "source".into()],
        &["about".into()],
        false,
    );
    assert_eq!(custom[0], [vec!["upNext"], vec!["source"]]);
    assert_eq!(custom[1], [vec!["tuning"], vec!["onAir"]]);
    let filtered = layout(&[], &DEFAULT.map(String::from), false);
    assert!(filtered.is_empty());
}
