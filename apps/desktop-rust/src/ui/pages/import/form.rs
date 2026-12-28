use super::*;
use crate::i18n::tr;

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    #[default]
    Link,
    File,
    Text,
}

pub(super) fn surface(ui: &Ui) -> Frame {
    let c = palette(ui.ctx());
    Frame::NONE
        .fill(c.card)
        .stroke(Stroke::new(1_f32, c.line))
        .corner_radius(c.radius.unwrap_or(18))
        .inner_margin(if ui.available_width() < 480. { 14 } else { 22 })
}

fn modes(ui: &mut Ui, current: &mut Mode) {
    let c = palette(ui.ctx());
    let strip = row(ui, ui.available_width().min(414.), 42.);
    ui.painter().rect_filled(strip, 12, c.panel);
    let bounds = strip.shrink(4.);
    let width = bounds.width() / 3.;
    for (i, (kind, logo, title)) in [
        (Mode::Link, icon::LINK, tr("Ссылка", "Link")),
        (Mode::File, icon::FILE_ARROW_UP, tr("Файл", "File")),
        (Mode::Text, icon::TEXT_ALIGN_LEFT, tr("Текст", "Text")),
    ]
    .into_iter()
    .enumerate()
    {
        let r = rect(
            bounds.min + vec2(i as f32 * width, 0.),
            width,
            bounds.height(),
        );
        let response = hit(ui, r, ("import-mode", i), "");
        if response.clicked() {
            *current = kind;
        }
        let active = *current == kind;
        if active || response.hovered() {
            ui.painter()
                .rect_filled(r, 9, if active { c.hover } else { c.control });
        }
        let color = if active { c.primary } else { c.text };
        let face = font("bold", 13.);
        let tw = ui
            .painter()
            .layout_no_wrap(title.into(), face.clone(), color)
            .size()
            .x;
        let offset = if width >= tw + 32. {
            glyph(
                ui,
                r.center() - vec2(tw * 0.5 + 4., 0.),
                logo,
                17.,
                if active { c.soft } else { color },
            );
            12.
        } else {
            0.
        };
        ui.painter().text(
            r.center() + vec2(offset, 0.),
            Align2::CENTER_CENTER,
            title,
            face,
            color,
        );
    }
}

fn services(ui: &mut Ui, url: &str, hint: &mut Option<&'static str>) {
    let c = palette(ui.ctx());
    let playlists = tr("Плейлисты", "Playlists");
    let albums = tr("Плейлисты и альбомы", "Playlists and albums");
    let services = [
        (
            "Spotify",
            albums,
            "open.spotify.com",
            include_image!("../../../../assets/services/spotify.png"),
        ),
        (
            Catalog::Yandex.name(),
            playlists,
            "music.yandex.ru",
            include_image!("../../../../assets/services/yandex.png"),
        ),
        (
            "YouTube Music",
            playlists,
            "music.youtube.com",
            include_image!("../../../../assets/services/youtubemusic.png"),
        ),
        (
            "Apple Music",
            albums,
            "music.apple.com",
            include_image!("../../../../assets/services/applemusic.png"),
        ),
        (
            "SoundCloud",
            tr("Подборки", "Sets"),
            "soundcloud.com",
            include_image!("../../../../assets/services/soundcloud.png"),
        ),
        (
            "YouTube",
            playlists,
            "youtube.com",
            include_image!("../../../../assets/services/youtube.png"),
        ),
        (
            "VK",
            tr("Открытые плейлисты", "Public playlists"),
            "vk.com",
            include_image!("../../../../assets/services/vk.png"),
        ),
        (
            "Deezer",
            tr("Треки, альбомы, плейлисты", "Tracks, albums, playlists"),
            "deezer.com",
            include_image!("../../../../assets/services/deezer.png"),
        ),
        (
            "TikTok",
            tr("Музыка из видео", "Music from videos"),
            "tiktok.com",
            include_image!("../../../../assets/services/tiktok.png"),
        ),
    ];
    let w = ui.available_width();
    let gap = if w < 480. { 6. } else { 10. };
    let width = (w - gap * 2.) / 3.;
    let compact = width < 218.;
    let height = if compact { 84. } else { 72. };
    let grid = row(ui, w, height * 3. + gap * 2.);
    let parsed = reqwest::Url::parse(url.trim()).ok();
    for (i, (name, description, domain, logo)) in services.into_iter().enumerate() {
        let r = rect(
            grid.min
                + vec2(
                    (i % 3) as f32 * (width + gap),
                    (i / 3) as f32 * (height + gap),
                ),
            width,
            height,
        );
        let response = hit(ui, r, domain, if compact { description } else { "" });
        if response.clicked() {
            *hint = Some(domain);
            ui.memory_mut(|m| m.request_focus(Id::new("import-url")));
        }
        let active = if url.trim().is_empty() {
            *hint == Some(domain)
        } else {
            parsed
                .as_ref()
                .and_then(reqwest::Url::host_str)
                .is_some_and(|host| host.trim_start_matches("www.") == domain)
        };
        let hover = motion::hover(&response);
        let fill = if active {
            blend(c.card, c.accent, 0.12)
        } else {
            blend(c.card, c.hover, hover)
        };
        ui.painter().rect(
            r,
            14,
            fill,
            Stroke::new(1_f32, if active { c.soft } else { c.line }),
            StrokeKind::Inside,
        );
        let center = if compact {
            r.center_top() + vec2(0., 29.)
        } else {
            r.left_center() + vec2(34., 0.)
        };
        Image::new(logo)
            .texture_options(TextureOptions::LINEAR)
            .paint_at(
                ui,
                Rect::from_center_size(center, Vec2::splat(if compact { 32. } else { 38. })),
            );
        if compact {
            let face = font("medium", if width < 104. { 11. } else { 13. });
            let tw = ui
                .painter()
                .layout_no_wrap(name.into(), face.clone(), c.primary)
                .size()
                .x;
            let face = FontId::new(face.size * ((width - 6.) / tw).min(1.), face.family);
            ui.painter().text(
                r.center_bottom() - vec2(0., 21.),
                Align2::CENTER_CENTER,
                name,
                face,
                c.primary,
            );
        } else {
            let left = r.left_center() + vec2(67., 0.);
            bold(ui, left - vec2(0., 10.), name, 15., c.primary, width - 76.);
            label(
                ui,
                left + vec2(0., 11.),
                description,
                12.,
                c.text,
                width - 76.,
            );
        }
    }
}

fn link_input(ui: &mut Ui, url: &mut String, hint: Option<&str>) -> bool {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let inline = w >= 460.;
    let r = row(ui, w, 46.);
    let field = rect(r.min, if inline { w - 158. } else { w }, 46.);
    let id = Id::new("import-url");
    let focused = ui.memory(|m| m.has_focus(id));
    ui.painter().rect(
        field,
        11,
        c.panel,
        Stroke::new(1_f32, if focused { c.accent } else { c.line }),
        StrokeKind::Inside,
    );
    glyph(
        ui,
        field.left_center() + vec2(22., 0.),
        icon::LINK,
        19.,
        c.muted,
    );
    let edit = Rect::from_min_max(field.min + vec2(41., 2.), field.max - vec2(12., 2.));
    let response = ui.put(
        edit,
        TextEdit::singleline(url)
            .id(id)
            .frame(false)
            .vertical_align(Align::Center)
            .hint_text(if let Some(site) = hint {
                site
            } else if edit.width() < 302. {
                tr("Вставьте ссылку", "Paste a link")
            } else {
                tr(
                    "Ссылка на плейлист, альбом или видео",
                    "Playlist, album or video link",
                )
            })
            .char_limit(4096)
            .desired_width(edit.width()),
    );
    let action = if inline {
        rect(r.right_top() - vec2(148., 0.), 148., 46.)
    } else {
        ui.add_space(9.);
        row(ui, w, 44.)
    };
    let allowed = !url.trim().is_empty();
    solid_button(
        ui,
        action,
        "read-link",
        icon::ARROW_RIGHT,
        tr("Продолжить", "Continue"),
        true,
        allowed,
    ) || (allowed && response.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter)))
}

impl PlaylistImport {
    pub(super) fn form(&mut self, ui: &mut Ui) -> bool {
        let c = palette(ui.ctx());
        let submit = surface(ui).show(ui, |ui| {
            let w = ui.available_width();
            ui.set_width(w);
            let previous = self.mode;
            modes(ui, &mut self.mode);
            if previous != self.mode { self.error.clear(); }
            ui.add_space(14.);
            match self.mode {
                Mode::Link => link_input(ui, &mut self.url, self.hint),
                Mode::File => {
                    ui.label(RichText::new(tr("Файл плейлиста", "Playlist file")).font(font("bold", 18.)).color(c.primary));
                    ui.label(RichText::new(tr("CSV, JSON, TXT, M3U или M3U8 до 8 МиБ", "CSV, JSON, TXT, M3U or M3U8 up to 8 MiB")).color(c.text));
                    ui.add_space(8.);
                    let button = row(ui, w.min(180.), 44.);
                    solid_button(ui, button, "open-import", icon::FILE_ARROW_UP, tr("Выбрать файл", "Choose file"), true, true)
                }
                Mode::Text => {
                    ui.label(RichText::new(tr("Скопируйте список из VK или другого сервиса. Каждый трек с новой строки.", "Paste tracks from VK or another service, one track per line.")).color(c.text));
                    ScrollArea::vertical().id_salt("import-pasted").max_height(155.).show(ui, |ui| {
                        ui.add(TextEdit::multiline(&mut self.pasted)
                            .hint_text(tr("Исполнитель — название", "Artist — title"))
                            .char_limit(1 << 20).desired_width(f32::INFINITY).desired_rows(5));
                    });
                    ui.add_space(6.);
                    let button = row(ui, w.min(200.), 44.);
                    solid_button(ui, button, "import-text", icon::LIST_BULLETS, tr("Проверить список", "Review list"), true, !self.pasted.trim().is_empty())
                }
            }
        }).inner;
        if self.mode == Mode::Link {
            ui.add_space(22.);
            let heading = row(ui, ui.available_width(), 26.);
            bold(
                ui,
                heading.left_center(),
                tr("Музыкальные сервисы", "Music services"),
                18.,
                c.primary,
                heading.width(),
            );
            ui.add_space(12.);
            services(ui, &self.url, &mut self.hint);
        }
        submit
    }
}

#[test]
fn import_modes_fit_in_narrow_and_wide_panels() {
    let ctx = Context::default();
    install_theme(&ctx);
    egui_extras::install_image_loaders(&ctx);
    let mut import = PlaylistImport {
        url: "https://music.apple.com/gb/album/example/123".into(),
        pasted: "Artist — Title\n".repeat(80),
        ..Default::default()
    };
    for width in [320., 430., 620., 908.] {
        for mode in [Mode::Link, Mode::File, Mode::Text] {
            import.mode = mode;
            let input = RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(width, 800.))),
                ..Default::default()
            };
            let output = ctx.run(input, |ctx| {
                CentralPanel::default().show(ctx, |ui| {
                    let available = ui.available_width();
                    assert!(!import.form(ui));
                    assert!(
                        ui.min_rect().width() <= available + 1.,
                        "width {width}, used {}",
                        ui.min_rect().width()
                    );
                    assert!(ui.cursor().min.y < 600., "{:?}", ui.cursor());
                });
            });
            assert!(
                !ctx.tessellate(output.shapes, output.pixels_per_point)
                    .is_empty()
            );
        }
    }
}

#[test]
fn clicking_a_service_focuses_the_link_field_for_paste() {
    let ctx = Context::default();
    install_theme(&ctx);
    egui_extras::install_image_loaders(&ctx);
    let mut import = PlaylistImport::default();
    for width in [340., 908.] {
        let mut frame = |events: Vec<Event>| {
            ctx.run(
                RawInput {
                    events,
                    screen_rect: Some(rect(Pos2::ZERO, width, 1050.)),
                    ..Default::default()
                },
                |ctx| {
                    CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                        ui.set_width(width);
                        ui.spacing_mut().item_spacing.y = 0.;
                        assert!(!import.form(ui));
                    });
                },
            )
        };
        let result = frame(vec![]);
        let pos = result
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text() == "Deezer" => Some(t.pos + vec2(4., 4.)),
                _ => None,
            })
            .unwrap();
        frame(vec![Event::PointerMoved(pos)]);
        for pressed in [true, false] {
            frame(vec![Event::PointerButton {
                pos,
                button: PointerButton::Primary,
                pressed,
                modifiers: Default::default(),
            }]);
        }
        frame(vec![Event::Paste(
            "https://www.deezer.com/album/42".to_string(),
        )]);
        assert_eq!(import.hint, Some("deezer.com"));
        assert_eq!(import.url, "https://www.deezer.com/album/42");
        import = Default::default();
    }
}
