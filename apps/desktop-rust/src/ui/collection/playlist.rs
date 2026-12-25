use super::*;
use crate::store::Playlist;
use lists::menu;
use std::collections::HashMap;

enum Action {
    Pin,
    Rename,
    Arrange,
    Json,
    Delete,
    Copy,
    Mix,
    Export,
    Select,
}

fn actions(
    app: &mut Mora,
    ui: &mut Ui,
    list: &Playlist,
    pinned: bool,
    arranging: bool,
    tracks: usize,
) -> Option<Action> {
    menu::show(ui, &list.id, 290., |items| {
        if items.page() != menu::Section::Main {
            app.mix_items(items, menu::Section::Mix);
            return None;
        }
        let mut action = None;
        if items.item(
            icon::PUSH_PIN,
            if pinned {
                "Открепить от боковой панели"
            } else {
                "Закрепить на боковой панели"
            },
        ) {
            action = Some(Action::Pin);
        }
        if list.native {
            if items.item(icon::PENCIL_SIMPLE, "Переименовать") {
                action = Some(Action::Rename);
            }
            if tracks > 1
                && items.item(
                    icon::LIST_NUMBERS,
                    if arranging {
                        "Готово"
                    } else {
                        "Изменить порядок"
                    },
                )
            {
                action = Some(Action::Arrange);
            }
        } else if items.item(icon::COPY, "Создать копию в MORA") {
            action = Some(Action::Copy);
        }
        if tracks > 1 && items.item(icon::EXPORT, "Экспорт DJ-микса") {
            action = Some(Action::Export);
        }
        if tracks > 0 && !arranging && items.item(icon::CHECKS, "Выбрать треки") {
            action = Some(Action::Select);
        }
        items.section(icon::WAVEFORM, "AutoMix", menu::Section::Mix);
        if items.item(icon::FILE_ARROW_DOWN, "Экспортировать JSON") {
            action = Some(Action::Json);
        }
        if list.native {
            items.separator();
            if items.item(icon::TRASH, "Удалить плейлист") {
                action = Some(Action::Delete);
            }
        }
        action
    })
}

pub(super) fn heading(ui: &Ui, p: Pos2, title: &str, size: f32, ink: Color32, width: f32) {
    let layout = |size: f32| {
        let mut job =
            text::LayoutJob::simple_singleline(title.to_owned(), font("display", size), ink);
        job.sections[0].format.extra_letter_spacing = -0.06 * size;
        job.sections[0].format.line_height = Some(1.15 * size);
        job.wrap.max_width = width;
        job.wrap.max_rows = 2;
        ui.painter().layout_job(job)
    };
    let mut text = layout(size);
    if text.rows.len() > 1 {
        text = layout(size.min(37.));
        if text.elided && size > 26. {
            text = layout(26.);
        }
    }
    let r = Rect::from_min_size(p - vec2(0., text.size().y * 0.5), text.size());
    if text.elided {
        ui.interact(r, ui.id().with("album-title"), Sense::hover())
            .on_hover_text(title);
    }
    ui.painter().galley(r.min, text, ink);
}

fn artwork(ui: &Ui, hero: Rect, cover: Option<&str>, scale: f32) {
    let c = palette(ui.ctx());
    let size = 190. * scale;
    let center = hero.min + vec2(108. * scale, 119.);
    let over = ui.rect_contains_pointer(Rect::from_center_size(center, Vec2::splat(size)));
    let lift = motion::bounce(ui.ctx(), ui.id().with("sleeve"), over, 0.65);
    let at = center - vec2(0., 6. * lift);
    ui.painter().add(
        epaint::Shadow {
            color: Color32::from_black_alpha(95),
            blur: 40,
            spread: 0,
            offset: [0, 20],
        }
        .as_shape(Rect::from_center_size(at, Vec2::splat(size)), 18),
    );
    let sleeve = sleeve::Sleeve::new(at, size, c.card)
        .radius(16.)
        .gradient(c.panel)
        .rotate(-6. + 6. * lift);
    if cover.is_none() {
        sleeve.paint(ui, None);
        return record(ui, at, size, scale, c.accent);
    }
    record(ui, at, size, scale, c.accent);
    sleeve.paint(ui, cover);
}

fn record(ui: &Ui, at: Pos2, size: f32, scale: f32, accent: Color32) {
    let center = at + vec2(36., -7.) * scale;
    let radius = size * 0.48;
    ui.painter().circle_filled(center, radius, rgb(0x101010));
    for n in 1..=15 {
        ui.painter().circle_stroke(
            center,
            radius * n as f32 / 15.,
            Stroke::new(2. * scale, blend(rgb(0x202020), accent, 0.22)),
        );
    }
}

impl Mora {
    pub(super) fn playlist_page(&mut self, ui: &mut Ui) {
        let lists::View::Playlist(list) = &self.lists.view else {
            return;
        };
        let list = list.clone();
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let count = self.results.len();
        let arranging = self.lists.arranging.as_ref() == Some(&list.id);
        let back = row(ui, 128., 24.);
        let resp = hit(ui, back, "all-playlists", "");
        let ink = blend(c.muted, c.primary, motion::hover(&resp));
        label(ui, back.left_center(), "Все плейлисты", 12., ink, 98.);
        glyph(
            ui,
            back.left_center() + vec2(103., 0.),
            icon::ARROW_UP_RIGHT,
            15.,
            ink,
        );
        if resp.clicked() {
            self.lists.arranging = None;
            self.open_tab(Tab::Playlists);
            return;
        }
        ui.add_space(30.);
        let opacity = ui.opacity();
        let enter = motion::arrive(
            ui.ctx(),
            ui.id().with(("playlist-hero", &list.id)),
            0.,
            0.58,
        );
        ui.multiply_opacity(enter);
        let compact = w < 580.;
        let height = if compact { 306. } else { 333. };
        let hero = row(ui, w, height).translate(vec2(0., 12. * (1. - enter)));
        let scale = if w < 810. { 0.8 } else { 1. };
        let indent = if w < 455. {
            0.
        } else if w < 810. {
            228.
        } else {
            296.
        };
        if indent > 0. && ui.is_rect_visible(hero) {
            let art = self
                .results
                .iter()
                .find(|t| t.cover.is_some())
                .and_then(|t| self.cover_uri(ui, t));
            artwork(ui, hero, art.as_deref().or(list.cover.as_deref()), scale);
        }
        let p = hero.min + vec2(indent, 40.);
        let width = w - indent;
        medium(ui, p, "П Л Е Й Л И С Т", 10., c.muted, width);
        let size = (ui.ctx().screen_rect().width() * 0.046).clamp(30., 64.);
        heading(ui, p + vec2(0., 59.), &list.name, size, c.primary, width);
        label(
            ui,
            p + vec2(0., 121.),
            "Собрано вами. Звучит по-особенному.",
            14.,
            c.text,
            width,
        );
        let summary = format!(
            "{}, {}",
            home::count_text(count),
            length(self.results.iter().map(|t| t.duration).sum())
        );
        label(ui, p + vec2(0., 156.), &summary, 13., c.text, width);

        let mut start = None;
        let mut action = None;
        let center = hero.left_bottom() + vec2(26., -46.);
        for (i, glyph, hint) in [(0, icon::PLAY, "Слушать"), (1, icon::SHUFFLE, "Вперемешку")]
        {
            let p = center + vec2(60. * i as f32, 0.);
            let area = Rect::from_center_size(p, Vec2::splat(52.));
            let btn = (count > 0).then(|| hit(ui, area, ("playlist-play", i), hint));
            let hover = btn.as_ref().map_or(0., motion::hover);
            let scale = 1. + 0.06 * hover - 0.08 * btn.as_ref().map_or(0., motion::press);
            let old = ui.opacity();
            if count == 0 {
                ui.multiply_opacity(0.42);
            }
            if i == 0 {
                accent_fill(
                    ui,
                    Rect::from_center_size(p, area.size() * scale),
                    17,
                    hover,
                );
                symbol(ui, p + vec2(1., 0.), glyph, 28. * scale, c.on_accent, true);
            } else {
                symbol(ui, p, glyph, 26. * scale, c.text, false);
            }
            ui.set_opacity(old);
            if btn.is_some_and(|r| r.clicked()) {
                start = Some(i == 1);
            }
        }
        let p = center + vec2(95., -17.);
        let mix_w = if compact { 42. } else { 120. };
        let export_w = if compact { 42. } else { 174. };
        let mix = rect(p, mix_w, 34.);
        if solid_button(
            ui,
            mix,
            "playlist-mix",
            if compact { icon::WAVEFORM } else { "" },
            if compact {
                ""
            } else {
                "Собрать микс"
            },
            false,
            count > 1,
        ) {
            action = Some(Action::Mix);
        }
        let export = rect(mix.right_top() + vec2(10., 0.), export_w, 34.);
        if solid_button(
            ui,
            export,
            "playlist-export",
            icon::EXPORT,
            if compact {
                ""
            } else {
                "Экспорт DJ-микса"
            },
            false,
            count > 1,
        ) {
            action = Some(Action::Export);
        }
        if compact {
            ui.interact(mix, ui.id().with("mix-tip"), Sense::hover())
                .on_hover_text("Собрать микс");
            ui.interact(export, ui.id().with("export-tip"), Sense::hover())
                .on_hover_text("Экспорт DJ-микса");
        }
        let more = rect(export.right_top() + vec2(10., 0.), 88., 34.);
        let more_resp = hit(ui, more, "playlist-more", "Действия с плейлистом");
        let popup = more_resp.id.with("popup");
        if more_resp.clicked() {
            ui.memory_mut(|m| m.toggle_popup(popup));
        }
        ui.painter().rect(
            more,
            17,
            blend(c.control, c.hover, motion::hover(&more_resp)),
            Stroke::new(1_f32, c.line),
            StrokeKind::Inside,
        );
        glyph(
            ui,
            more.left_center() + vec2(22., 0.),
            icon::DOTS_THREE,
            21.,
            c.primary,
        );
        bold(
            ui,
            more.left_center() + vec2(41., 0.),
            "Ещё",
            13.,
            c.primary,
            42.,
        );
        let pinned = self.shell.pinned_playlists.contains(&list.id);
        popup::popup_above_or_below_widget(
            ui,
            popup,
            &more_resp,
            AboveOrBelow::Below,
            popup::PopupCloseBehavior::CloseOnClickOutside,
            |ui| {
                action = actions(self, ui, &list, pinned, arranging, count);
            },
        );
        if arranging
            && more.right() + 102. <= hero.right()
            && solid_button(
                ui,
                rect(more.right_top() + vec2(8., 0.), 94., 34.),
                "playlist-done",
                icon::CHECK,
                "Готово",
                false,
                true,
            )
        {
            action = Some(Action::Arrange);
        }
        ui.painter()
            .hline(hero.x_range(), hero.bottom(), Stroke::new(1_f32, c.line));
        ui.set_opacity(opacity);
        ui.add_space(22.);

        match action {
            Some(Action::Pin) => {
                if pinned {
                    self.shell.pinned_playlists.retain(|p| p != &list.id);
                } else {
                    self.shell.pinned_playlists.push(list.id.clone());
                }
                self.save_settings();
            }
            Some(Action::Rename) => self.lists.rename_playlist(&list),
            Some(Action::Delete) => self.lists.delete_playlist(&list),
            Some(Action::Copy) => self
                .lists
                .copy_playlist(list.name.clone(), self.results.clone()),
            Some(Action::Json) => self.export_playlist_json(ui.ctx(), &list),
            Some(Action::Mix) => self.start_mix_preview(ui.ctx()),
            Some(Action::Export) => self.open_mix_export(),
            Some(Action::Select) => self.shell.collection.selection = Some(Default::default()),
            Some(Action::Arrange) => {
                self.lists.arranging = (!arranging).then(|| list.id.clone());
                self.filter.clear();
                self.shell.collection.selection = None;
                self.shell.collection.sort = Sort::Added;
                self.shell.collection.ascending = false;
                ui.ctx().request_repaint();
            }
            None => {}
        }
        if count == 0 {
            let title = row(ui, w, 46.);
            bold(
                ui,
                title.left_center(),
                "У каждой истории есть первый трек",
                22.,
                c.primary,
                w,
            );
            ui.label(RichText::new("Добавьте музыку через меню «⋯» у трека.").color(c.text));
            ui.add_space(16.);
            let choose = row(ui, 244., 42.);
            if solid_button(
                ui,
                choose,
                "choose-saved",
                icon::ARROW_UP_RIGHT,
                "Выбрать из сохранённых",
                false,
                true,
            ) {
                self.open_tab(Tab::Tracks);
            }
            return;
        }
        self.preparation(ui, &list);
        ui.add_space(24.);
        if arranging {
            if let Some(shuffle) = start {
                self.player.start(self.results.clone(), 0);
                if shuffle {
                    self.player.shuffle();
                }
            }
            self.reorder_rows(ui, &list);
        } else {
            self.collection_bar(ui, true);
            ui.add_space(12.);
            self.collection_table(ui, false, true, start);
        }
    }

    fn preparation(&mut self, ui: &mut Ui, list: &Playlist) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let id = Id::new(("playlist-revision", &list.id));
        let revision = self.store.changes();
        if ui.data_mut(|d| d.remove_temp::<u64>(id)) != Some(revision) {
            let local: HashMap<_, _> = self
                .tracks
                .iter()
                .filter(|t| audio::Scan::eligible(t))
                .map(|t| (&t.hash, t))
                .collect();
            for track in &mut self.results {
                if let Some(t) = local.get(&track.hash) {
                    track.features = t.features.clone();
                    track.duration = t.duration;
                }
            }
        }
        ui.data_mut(|d| d.insert_temp(id, revision));
        let total = self
            .results
            .iter()
            .filter(|t| audio::Scan::eligible(t))
            .count();
        let done = self
            .results
            .iter()
            .filter(|t| audio::Scan::eligible(t) && t.features.is_some())
            .count();
        let active = self.scan.preparing(&list.id);
        let r = row(ui, w, if w < 660. { 130. } else { 112. });
        surface_card(ui, r);
        let p = r.left_top() + vec2(19., 28.);
        bold(
            ui,
            p,
            "Подготовить к прослушиванию",
            14.,
            c.primary,
            w - 190.,
        );
        let sub = if total > 0 {
            "Анализ локальных треков для AutoMix. Звук перехода проверяется перед воспроизведением."
        } else {
            "Для анализа нужны доступные на устройстве треки с поддержкой AutoMix."
        };
        let caption = rect(p + vec2(0., 14.), w - 197., 54.);
        ui.new_child(UiBuilder::new().max_rect(caption)).label(
            RichText::new(sub)
                .size(12.)
                .color(c.text)
                .line_height(Some(18.)),
        );
        let action = if active {
            "Отменить"
        } else if done == total && done > 0 {
            "Проверить ещё раз"
        } else {
            "Подготовить"
        };
        if solid_button(
            ui,
            rect(r.right_top() - vec2(169., -20.), 152., 34.),
            "prepare",
            "",
            action,
            false,
            total > 0,
        ) {
            if active {
                self.scan.cancel_playlist(&list.id);
            } else {
                self.scan
                    .prepare_playlist(&list.id, &self.results, done == total);
            }
            ui.ctx().request_repaint();
        }
        let info = format!(
            "{} · готово {done} из {total}",
            if active {
                "Подготавливается"
            } else {
                "Анализ"
            }
        );
        let pos = r.left_bottom() + vec2(19., -25.);
        let width = ui
            .painter()
            .layout_no_wrap(info.clone(), FontId::proportional(12.), c.text)
            .size()
            .x;
        let bar = rect(pos - vec2(0., 3.), (w - width - 54.).max(1.), 6.);
        ui.painter().rect_filled(bar, 3, c.tint(28));
        let progress = motion::slide(
            ui.ctx(),
            id.with("progress"),
            done as f32 / total.max(1) as f32,
            0.32,
        );
        if progress > 0. {
            ui.painter()
                .rect_filled(rect(bar.min, bar.width() * progress, 6.), 3, c.soft);
        }
        label(
            ui,
            bar.right_center() + vec2(13., 0.),
            &info,
            12.,
            c.text,
            width + 2.,
        );
    }

    fn reorder_rows(&mut self, ui: &mut Ui, list: &Playlist) {
        #[derive(Clone)]
        struct Drag(usize, i64);
        let c = palette(ui.ctx());
        let mut moving = None;
        let n = self.results.len();
        for (i, r) in visible_rows(ui, ui.available_width(), n, 58.) {
            let t = &self.results[i];
            let Some(entry) = &t.entry else { continue };
            let resp = ui
                .interact(
                    r,
                    ui.id().with(("playlist-move", entry.id)),
                    Sense::click_and_drag(),
                )
                .on_hover_cursor(CursorIcon::Grab);
            if resp.drag_started() {
                resp.dnd_set_drag_payload(Drag(i, entry.id));
            }
            if resp.dnd_hover_payload::<Drag>().is_some_and(|d| d.0 != i) {
                ui.painter()
                    .hline(r.x_range(), r.top(), Stroke::new(2_f32, c.soft));
            }
            if let Some(drag) = resp.dnd_release_payload::<Drag>()
                && self
                    .results
                    .get(drag.0)
                    .and_then(|t| t.entry.as_ref())
                    .is_some_and(|e| e.id == drag.1)
            {
                moving = Some((drag.0, i));
            }
            let mut child = ui.new_child(UiBuilder::new().id_salt(entry.id).max_rect(r));
            if resp.dragged() {
                child.multiply_opacity(0.4);
            }
            let ui = &child;
            glyph(
                ui,
                r.left_center() + vec2(18., 0.),
                icon::DOTS_SIX_VERTICAL,
                17.,
                c.muted,
            );
            self.cover(ui, t, r.min + vec2(38., 9.), 40.);
            let p = r.left_center() + vec2(90., -9.);
            medium(
                ui,
                p,
                &format!("{}. {}", i + 1, t.title),
                14.,
                c.primary,
                r.width() - 185.,
            );
            label(
                ui,
                p + vec2(0., 19.),
                &t.artist,
                12.,
                c.text,
                r.width() - 185.,
            );
            for (to, x, glyph, name) in [
                (i.checked_sub(1), 62., icon::ARROW_UP, "Выше"),
                ((i + 1 < n).then_some(i + 1), 22., icon::ARROW_DOWN, "Ниже"),
            ] {
                let p = r.right_center() - vec2(x, 0.);
                if let Some(j) = to {
                    if icon_button(ui, p, name, glyph, 17., false).clicked() {
                        moving = Some((i, j));
                    }
                } else {
                    symbol(ui, p, glyph, 17., c.muted.gamma_multiply(0.3), false);
                }
            }
        }
        if let Some((from, to)) = moving
            && from != to
        {
            let mut order: Vec<_> = (0..n).collect();
            let moved = order.remove(from);
            order.insert(to, moved);
            if let Err(e) = self.order_playlist(list, &order) {
                self.player.error = e.to_string();
            }
        }
    }
}

#[test]
fn playlist_controls_fit_small_windows_and_keep_filters_out_of_saved_order() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut store = store::Store::open(None).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    app.tracks = ["A", "B", "C"]
        .into_iter()
        .map(|name| {
            let mut t = Track::new(
                name.into(),
                library::Source::File("fixture.wav".into()),
                format!("Пример {name}"),
            );
            t.duration = 90.;
            t
        })
        .collect();
    app.tracks[1].reaction = -1;
    let name = "Длинное русское название без пропуска важных слов — музыка для проверки интерфейса коллекции в компактном окне";
    let id = app.store.append_playlist(None, name, &app.tracks).unwrap();
    app.open_list(&id);
    let frame = |app: &mut Mora, width: f32, events| {
        ctx.run(
            RawInput {
                screen_rect: Some(rect(
                    Pos2::ZERO,
                    width,
                    if width < 900. { 600. } else { 1040. },
                )),
                events,
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                    app.collection_page(ui);
                    assert!(ui.min_rect().right() <= width + 1., "overflow at {width}");
                });
            },
        )
    };
    for width in [460., 582., 756., 1098.] {
        let output = frame(&mut app, width, vec![]);
        let title = output
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text() == name => Some(t),
                _ => None,
            })
            .expect("playlist title");
        assert_eq!(title.galley.rows.len(), 2);
        assert!(title.visual_bounding_rect().right() <= width + 2.);
        let subtitle = output
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text().starts_with("Собрано вами") => Some(t),
                _ => None,
            })
            .unwrap();
        assert!(title.visual_bounding_rect().bottom() < subtitle.visual_bounding_rect().top());
    }
    let click = |app: &mut Mora, label: &str| {
        let pos = frame(app, 1098., vec![])
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text() == label => {
                    Some(t.visual_bounding_rect().center())
                }
                _ => None,
            })
            .unwrap_or_else(|| panic!("Missing {label}"));
        for pressed in [true, false] {
            frame(
                app,
                1098.,
                vec![
                    Event::PointerMoved(pos),
                    Event::PointerButton {
                        pos,
                        button: PointerButton::Primary,
                        pressed,
                        modifiers: Modifiers::NONE,
                    },
                ],
            );
        }
    };
    click(&mut app, icon::PLAY);
    assert_eq!(
        app.player
            .queue
            .iter()
            .map(|t| t.id.as_str())
            .collect::<Vec<_>>(),
        ["A", "C"]
    );
    app.filter = "Пример C".into();
    click(&mut app, icon::PLAY);
    assert_eq!(app.player.queue.len(), 1);
    assert_eq!(app.player.queue[0].id, "C");
    app.lists.arranging = Some(id.clone());
    click(&mut app, icon::ARROW_DOWN);
    let list = app.store.playlists().unwrap().remove(0);
    let saved = app.store.playlist_tracks(&list, &app.tracks).unwrap();
    assert_eq!(
        saved.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        ["B", "A", "C"]
    );
}
