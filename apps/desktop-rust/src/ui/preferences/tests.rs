use super::*;

fn app() -> (Context, Mora) {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut store = store::Store::open(None).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    app.navigate(Page::Settings);
    (ctx, app)
}

fn frame(ctx: &Context, app: &mut Mora, width: f32, events: Vec<Event>) -> FullOutput {
    let screen_rect = Some(rect(Pos2::ZERO, width, 1024.));
    ctx.run(
        RawInput {
            screen_rect,
            events,
            ..Default::default()
        },
        |ctx| {
            motion::configure(ctx, true);
            CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                match app.page {
                    Page::Stats => app.stats(ui),
                    Page::Library => app.collection_page(ui),
                    _ => app.settings_page(ui),
                }
                assert!(
                    ui.min_rect().right() <= width + 1.,
                    "{:?} at {width}px overflows to {}",
                    app.shell.prefs.section,
                    ui.min_rect().right()
                );
            });
            app.command_palette(ctx);
        },
    )
}
fn press(key: Key, modifiers: Modifiers) -> Vec<Event> {
    [true, false]
        .map(|pressed| Event::Key {
            key,
            physical_key: Some(key),
            pressed,
            repeat: false,
            modifiers,
        })
        .into()
}

#[test]
fn settings_fit_and_do_not_mutate_on_view() {
    let (ctx, mut app) = app();
    let mix = app.player.mix.clone();
    let saved = app.store.settings().unwrap();
    for width in [480., 664., 760., 936., 1096., 1450.] {
        for section in [
            Playback,
            Appearance,
            Library,
            App,
            System,
            Transitions,
            Styles,
            Techniques,
            Limits,
            Scrobble,
            Discord,
            Sources,
            Diagnostics,
        ] {
            app.shell.prefs.section = section;
            let output = frame(&ctx, &mut app, width, vec![]);
            if crate::i18n::locale() == crate::i18n::Locale::En {
                for shape in output.shapes {
                    if let Shape::Text(t) = shape.shape {
                        let text = t.galley.text();
                        assert!(!text.contains(|c| ('\u{0400}'..='\u{04ff}').contains(&c)), "{section:?}: {text}");
                    }
                }
            }
        }
    }
    assert_eq!(app.player.mix, mix);
    assert_eq!(app.store.settings().unwrap(), saved);
}

fn click(ctx: &Context, app: &mut Mora, label: &str) {
    let output = frame(ctx, app, 1096., vec![]);
    let pos = output
        .shapes
        .iter()
        .find_map(|s| match &s.shape {
            Shape::Text(t) if t.galley.text() == label => Some(t.visual_bounding_rect().center()),
            Shape::Rect(r) if label == "switch" && r.rect.size() == vec2(46., 28.) => {
                Some(r.rect.center())
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("Missing {label}"));
    for pressed in [true, false] {
        frame(
            ctx,
            app,
            1096.,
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
}

#[test]
fn quality_cards_persist_for_the_next_playback_session() {
    let (ctx, mut app) = app();
    for (caption, mode) in [
        ("Экономия трафика", "economy"),
        ("Lossless", "lossless"),
        ("Хорошее", "high"),
    ] {
        click(&ctx, &mut app, caption);
        let settings = app.store.settings().unwrap();
        assert_eq!(settings["sound"]["quality"], mode);
        let restored = crate::player::Playback::new(&settings);
        assert_eq!(restored.sound.quality, app.player.sound.quality);
    }
}

#[test]
fn tab_and_rail_change_real_persisted_options() {
    let (ctx, mut app) = app();
    click(&ctx, &mut app, "Оформление");
    click(&ctx, &mut app, "Светлая");
    click(&ctx, &mut app, "Интеграции");
    click(&ctx, &mut app, "Discord");
    click(&ctx, &mut app, "switch");
    click(&ctx, &mut app, "AutoMix");
    click(&ctx, &mut app, "switch");
    let v = app.store.settings().unwrap();
    assert_eq!(v["ui"]["theme"], "light");
    assert_eq!(v["desktop"]["discordRpc"], true);
    assert_eq!(v["automix"]["enabled"], false);
    click(&ctx, &mut app, "История");
    assert!(matches!(app.lists.view, lists::View::History));
    app.navigate(Page::Settings);
    click(&ctx, &mut app, "Загрузки");
    assert!(matches!(app.lists.view, lists::View::Offline));
}

fn listened() -> (Context, Mora) {
    let (ctx, mut app) = app();
    let mut t = Track::new(
        "one".into(),
        library::Source::File("one".into()),
        "Ночь".into(),
    );
    t.genre = "Джаз".into();
    t.artist = "Группа".into();
    t.year = Some(1962);
    t.plays = 1;
    t.last_played = store::now() - 60_000;
    let play = wave::Play {
        id: t.id.clone(),
        at: t.last_played,
        played_ms: 42000,
        duration_ms: 42000,
        skipped: false,
    };
    app.store.played(&play, "finished").unwrap();
    app.tracks.push(t);
    app.history.push(play);
    (ctx, app)
}

#[test]
fn history_requires_confirmation_and_preserves_navigation() {
    let (ctx, mut app) = listened();
    click(&ctx, &mut app, "История");
    click(&ctx, &mut app, "Очистить историю");
    click(&ctx, &mut app, "Отмена");
    assert_eq!(app.store.history().unwrap().len(), 1);
    click(&ctx, &mut app, "Очистить историю");
    click(&ctx, &mut app, "Очистить");
    assert!(app.store.history().unwrap().is_empty());
    assert_eq!(app.tracks[0].plays, 0);
    click(&ctx, &mut app, "Основные");
    assert_eq!(app.page, Page::Settings);
}

#[test]
fn statistics_passport_and_review_use_local_plays() {
    let (ctx, mut app) = listened();
    app.navigate(Page::Stats);
    for width in [480., 750., 1096., 1450.] {
        let output = frame(&ctx, &mut app, width, vec![]);
        assert!(
            output
                .shapes
                .iter()
                .any(|s| matches!(&s.shape,Shape::Text(t) if t.galley.text()=="Джаз"))
        );
    }
    click(&ctx, &mut app, "Итоги года");
    click(&ctx, &mut app, "Смотреть итоги");
    let output = frame(&ctx, &mut app, 1096., vec![]);
    assert!(
        output
            .shapes
            .iter()
            .any(|s| matches!(&s.shape,Shape::Text(t) if t.galley.text()=="42 сек"))
    );
    for _ in 1..6 {
        click(&ctx, &mut app, icon::ARROW_RIGHT);
    }
    let output = frame(&ctx, &mut app, 1096., vec![]);
    assert!(
        output
            .shapes
            .iter()
            .any(|s| matches!(&s.shape,Shape::Text(t) if t.galley.text()=="Слушать топ"))
    );
}

#[test]
fn palette_accepts_russian_queries_and_keyboard_selection() {
    let (ctx, mut app) = listened();
    frame(&ctx, &mut app, 1096., press(Key::K, Modifiers::COMMAND));
    assert!(app.commands_open());
    let output = frame(
        &ctx,
        &mut app,
        1096.,
        vec![Event::Text("НОчЬ гРУппа".into())],
    );
    assert!(
        output
            .shapes
            .iter()
            .any(|s| matches!(&s.shape,Shape::Text(t) if t.galley.text()=="Ночь"))
    );
    frame(&ctx, &mut app, 1096., press(Key::Escape, Modifiers::NONE));
    assert!(!app.commands_open());
    frame(&ctx, &mut app, 1096., vec![]);
    frame(&ctx, &mut app, 1096., press(Key::K, Modifiers::COMMAND));
    frame(&ctx, &mut app, 1096., vec![Event::Text("Тема".into())]);
    frame(&ctx, &mut app, 1096., press(Key::ArrowUp, Modifiers::NONE));
    frame(&ctx, &mut app, 1096., press(Key::Enter, Modifiers::NONE));
    assert!(!app.commands_open());
    assert_eq!(app.store.settings().unwrap()["ui"]["theme"], "light");
}

#[test]
fn changing_a_shortcut_swaps_the_old_binding_and_persists_it() {
    let (ctx, mut app) = app();
    app.shell.prefs.section = System;
    click(&ctx, &mut app, "M");
    assert!(app.commands_open());
    frame(&ctx, &mut app, 1096., press(Key::Q, Modifiers::NONE));
    let keys = app.store.settings().unwrap()["keybindings"].clone();
    assert_eq!(keys["mute"], "KeyQ");
    assert_eq!(keys["queue"], "KeyM");
    assert_eq!(keys["queueUp"], "Alt+ArrowUp");
    let mut app = Mora::from_store(app.store, String::new(), []);
    assert_eq!(keys, app.shell.shortcut_settings());
    let volume = app.player.volume;
    frame(&ctx, &mut app, 1096., press(Key::Q, Modifiers::NONE));
    assert_eq!(app.player.volume, 0.);
    frame(&ctx, &mut app, 1096., press(Key::Q, Modifiers::NONE));
    assert_eq!(app.player.volume, volume);
    frame(&ctx, &mut app, 1096., press(Key::M, Modifiers::NONE));
    assert!(app.shell.queue);
}

#[test]
fn keyboard_focus_takes_priority_over_player_shortcuts() {
    let (ctx, mut app) = listened();
    app.player.queue = app.tracks.clone();
    let paused = app.player.paused;
    for events in [vec![], press(Key::Space, Modifiers::NONE)] {
        let _ = ctx.run(
            RawInput {
                events,
                ..Default::default()
            },
            |ctx| {
                CentralPanel::default().show(ctx, |ui| {
                    ui.button("Сохранить").request_focus();
                });
                app.command_palette(ctx);
            },
        );
    }
    assert_eq!(app.player.paused, paused);
    let mut query = String::new();
    for events in [vec![], press(Key::Q, Modifiers::NONE)] {
        let _ = ctx.run(
            RawInput {
                events,
                ..Default::default()
            },
            |ctx| {
                CentralPanel::default().show(ctx, |ui| {
                    ui.text_edit_singleline(&mut query).request_focus();
                });
                app.command_palette(ctx);
            },
        );
    }
    assert!(!app.shell.queue);
}

#[test]
fn diagnostics_rates_the_selected_transition() {
    let (ctx, mut app) = app();
    app.shell.prefs.section = Diagnostics;
    let plan = json!({"id":"diag","method":"crossfade","fromTrackId":"one","toTrackId":"two","aExit":20.,"bEntry":0,"duration":4.,"swapAt":2.,"gap":0,"automation":[{"deck":"A","lane":"gain","points":[[0,1],[4,0]]}]});
    app.store.transition(&plan, &json!({})).unwrap();
    click(&ctx, &mut app, "Без оценки");
    click(&ctx, &mut app, "Понравился");
    assert_eq!(
        app.store.recent_transitions().unwrap()[0].rating.as_deref(),
        Some("good")
    );
}

#[test]
fn all_routes_are_visible_without_horizontal_scrolling_at_desktop_sizes() {
    let mut clashes = vec![];
    for (width, height) in [(900., 600.), (1240., 780.), (1440., 1040.)] {
        let (ctx, mut app) = app();
        app.shell.reduced_motion = true;
        for &(section, _, _) in &tabs() {
            app.open_settings(section);
            let output = ctx.run(
                RawInput {
                    screen_rect: Some(rect(Pos2::ZERO, width, height)),
                    ..Default::default()
                },
                |ctx| app.draw(ctx),
            );
            for shape in &output.shapes {
                if let Shape::Text(t) = &shape.shape {
                    if t.galley.text().contains("use of widget ID") {
                        clashes.push(format!(
                            "{width} {section:?} {} {:?}",
                            t.galley.text(),
                            t.visual_bounding_rect()
                        ));
                    }
                }
            }
            let bounds = |name: &str| {
                output
                    .shapes
                    .iter()
                    .find_map(|s| match &s.shape {
                        Shape::Text(t)
                            if t.galley.text() == name
                                && !t.galley.elided
                                && s.clip_rect
                                    .expand(1.)
                                    .contains_rect(t.visual_bounding_rect()) =>
                        {
                            Some(t.visual_bounding_rect())
                        }
                        _ => None,
                    })
                    .unwrap_or_else(|| panic!("{width}×{height}, {section:?}: clipped {name}"))
            };
            let mut buttons = vec![];
            for &(_, label, _) in &tabs() {
                let r = bounds(label);
                assert!(
                    buttons.iter().all(|other| !r.intersects(*other)),
                    "{width} {label}"
                );
                buttons.push(r);
            }
            if width >= 1240. {
                assert!(
                    buttons
                        .iter()
                        .all(|r| (r.center().y - buttons[0].center().y).abs() <= 3.)
                );
            }
        }
    }
    assert!(clashes.is_empty(), "{clashes:#?}");
}

#[test]
fn scrobbling_is_inline_and_secrets_are_masked_at_all_window_sizes() {
    for (width, height) in [(900., 600.), (1240., 780.), (1440., 1040.)] {
        let (ctx, mut app) = app();
        app.shell.reduced_motion = true;
        app.shell.prefs.section = Scrobble;
        app.scrobbler.services[0].secret = "never-visible".into();
        let start = app.store.settings().unwrap();
        let output = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, width, height)),
                ..Default::default()
            },
            |ctx| app.draw(ctx),
        );
        for s in &output.shapes {
            if let Shape::Text(t) = &s.shape {
                assert!(!t.galley.text().contains("never-visible"));
                if [
                    "Войти в Last.fm",
                    "Сохранить",
                    "Проверить",
                    "Обновить",
                    "Получить ключ",
                    "Получить токен",
                ]
                .contains(&t.galley.text())
                {
                    assert!(!t.galley.elided);
                    let bounds = t.visual_bounding_rect();
                    assert!(
                        bounds.left() >= s.clip_rect.left() - 1.
                            && bounds.right() <= s.clip_rect.right() + 1.,
                        "{width}×{height} clipped {}",
                        t.galley.text()
                    );
                }
            }
        }
        assert!(ctx.memory(|m| m.top_modal_layer().is_none()));
        assert_eq!(app.store.settings().unwrap(), start);
    }
    let (ctx, mut app) = app();
    app.shell.prefs.section = Scrobble;
    click(&ctx, &mut app, "Войти в Last.fm");
    assert!(!app.scrobbler.services[0].error.is_empty());
    click(&ctx, &mut app, "switch");
    assert!(app.scrobbler.enabled);
    assert_eq!(app.store.settings().unwrap()["scrobble"]["enabled"], true);
    click(&ctx, &mut app, "Обновить");
    assert!(app.scrobbler.services.iter().all(|s| s.error.is_empty()));
}

#[test]
fn nested_settings_navigation_wraps_before_it_clips_a_caption() {
    let (ctx, mut app) = app();
    for width in [448., 480., 590., 650., 664., 760., 898., 936., 1098.] {
        for section in [Playback, Transitions, Scrobble] {
            app.shell.prefs.section = section;
            let output = frame(&ctx, &mut app, width, vec![]);
            for (_, label, _) in tabs().into_iter().chain(section.categories()) {
                let t = output
                    .shapes
                    .iter()
                    .find_map(|s| match &s.shape {
                        Shape::Text(t) if t.galley.text() == label => Some(t),
                        _ => None,
                    })
                    .unwrap_or_else(|| panic!("Missing {label} at {width}"));
                let bounds = t.visual_bounding_rect();
                assert!(
                    !t.galley.elided && bounds.left() >= -1. && bounds.right() <= width + 1.,
                    "{label} at {width} {bounds:?}"
                );
            }
        }
    }
}

#[test]
fn setup_guide_goes_through_all_six_steps_at_the_minimum_size() {
    use crate::i18n::tr;

    let (ctx, mut app) = listened();
    egui_extras::install_image_loaders(&ctx);
    let uri = "bytes://guide-art.png";
    let mut bytes = std::io::Cursor::new(Vec::new());
    ::image::RgbaImage::new(4, 2)
        .write_to(&mut bytes, ::image::ImageFormat::Png)
        .unwrap();
    ctx.include_bytes(uri, bytes.into_inner());
    app.tracks[0].cover = Some(uri.into());
    app.shell.reduced_motion = true;
    app.shell.prefs.section = App;
    app.open_guide();
    let run = |app: &mut Mora, events| {
        ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, 900., 600.)),
                events,
                ..Default::default()
            },
            |ctx| {
                app.draw(ctx);
                app.command_palette(ctx);
            },
        )
    };
    let click = |app: &mut Mora, label: &str| {
        let _ = run(app, vec![]);
        let output = run(app, vec![]);
        let mut spans = vec![];
        for s in &output.shapes {
            if let Shape::Text(t) = &s.shape {
                assert!(
                    !t.galley.text().contains("use of widget ID"),
                    "{}",
                    t.galley.text()
                );
                if t.galley.text() == label {
                    let bounds = t.visual_bounding_rect();
                    spans.push((bounds, s.clip_rect));
                }
            }
        }
        let (r, clip) = spans.last().unwrap_or_else(|| panic!("Missing {label}"));
        assert!(
            clip.expand(1.).contains_rect(*r),
            "{label}: {r:?} clipped by {clip:?}"
        );
        let pos = r.center();
        for pressed in [true, false] {
            let _ = run(
                app,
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
    let assert_cover = |app: &mut Mora| {
        let _ = run(app, vec![]);
        let output = run(app, vec![]);
        let options = TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear));
        let Ok(load::TexturePoll::Ready { texture }) =
            ctx.try_load_texture(uri, options, Default::default())
        else {
            panic!("Cover was not decoded")
        };
        assert!(output.shapes.iter().any(|s| matches!(&s.shape, Shape::Mesh(m)
            if m.texture_id == texture.id && m.vertices.len() == 4
                && m.vertices.iter().all(|v| (0.25..=0.75).contains(&v.uv.x)))));
    };
    assert_cover(&mut app);
    click(&mut app, tr("Начать настройку", "Start setup"));
    click(&mut app, tr("Подключить Spotify", "Connect Spotify"));
    let output = run(&mut app, vec![]);
    assert!(output.shapes.iter().any(|s| matches!(&s.shape, Shape::Text(t)
        if t.galley.text() == tr("Для входа нужен Spotify Premium.", "Spotify Premium is required to sign in."))));
    assert!(!app.sp.logging_in());
    click(&mut app, tr("Назад", "Back"));
    click(&mut app, tr("Не сейчас", "Not now"));
    click(&mut app, tr("Продолжить без папки", "Continue without a folder"));
    click(&mut app, tr("Кроссфейд", "Crossfade"));
    click(&mut app, tr("Продолжить", "Continue"));
    assert_eq!(app.player.mix["enabled"], false);
    assert_eq!(app.player.mix["crossfadeEnabled"], true);
    assert_cover(&mut app);
    click(&mut app, icon::HEART);
    click(&mut app, tr("Сохранить · 1", "Save · 1"));
    assert_eq!(app.tracks[0].reaction, 1);
    click(&mut app, tr("Светлая", "Light"));
    click(&mut app, tr("Продолжить", "Continue"));
    assert_eq!(app.store.settings().unwrap()["ui"]["theme"], "light");
    click(&mut app, tr("Открыть плеер", "Open player"));
    assert!(!app.commands_open());
}

#[test]
fn global_hotkeys_only_restore_an_explicit_disabled_choice() {
    let (_, mut app) = app();
    assert!(app.shell.global_hotkeys());
    app.shell.prefs.media_keys = false;
    app.save_settings();
    let app = Mora::from_store(app.store, String::new(), []);
    assert!(!app.shell.global_hotkeys())
}

#[cfg(feature = "discord-voice")]
#[test]
fn voice_form_is_inline_responsive_and_never_renders_or_saves_the_token() {
    let (ctx, mut app) = app();
    app.discord_bot.input = "not a credential".into();
    for width in [340., 440., 560., 740., 980.] {
        let output = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, width, 2900.)),
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                    assert!(!app.integration_options(ui, Discord));
                    assert!(ui.min_rect().right() <= width + 1.);
                });
            },
        );
        let mut seen = std::collections::HashSet::new();
        for shape in &output.shapes {
            let Shape::Text(text) = &shape.shape else {
                continue;
            };
            let label = text.galley.text();
            assert!(!label.contains("not a credential"));
            assert!(!label.contains("use of widget ID"), "{width}: {label}");
            if [
                "Включить Discord-бота",
                "Сохранить и запустить",
                "Запомнить токен",
                "Режим 24/7",
                "Громкость в Discord",
            ]
            .contains(&label)
            {
                let r = text.visual_bounding_rect();
                assert!(
                    r.left() >= -1. && r.right() <= width + 1.,
                    "{width}: {label} {r:?}"
                );
                seen.insert(label.to_owned());
            }
        }
        assert_eq!(seen.len(), 5, "{width}: {seen:?}");
    }
    assert!(!app.discord_bot.running());
    app.save_settings();
    let saved = app.store.settings().unwrap();
    assert!(!saved.to_string().contains("not a credential"));
    assert_eq!(saved["discordBot"]["volume"], 100);
    assert_eq!(saved["discordBot"]["savedToken"], false);
}

#[test]
fn migration_dialog_keeps_an_explicit_choice_after_postponing_at_every_desktop_size() {
    use crate::store::secrets::{Offer, Provider};
    for (width, height) in [(900., 600.), (1240., 780.), (1440., 1040.)] {
        let (ctx, mut app) = app();
        for provider in [
            Provider::Yandex,
            Provider::Subsonic,
            Provider::Lastfm,
            Provider::ListenBrainz,
            #[cfg(feature = "discord-voice")]
            Provider::Discord,
        ] {
            app.migration.offers.push(Offer {
                provider,
                selected: provider == Provider::Yandex,
                origin: "https://demo.invalid".into(),
            });
        }
        app.migration.open = true;
        assert!(app.commands_open());
        let visible = rect(Pos2::ZERO, width, height);
        let mut render = || {
            ctx.run(
                RawInput {
                    screen_rect: Some(visible),
                    ..Default::default()
                },
                |ctx| app.command_palette(ctx),
            )
        };
        render();
        let output = render();
        for label in ["Подключения MORA 0.5.24", "Перенести выбранные", "Позже"]
        {
            assert!(
                output
                    .shapes
                    .iter()
                    .any(|s| matches!(&s.shape,Shape::Text(t)
                if t.galley.text()==label && !t.galley.elided
                && s.clip_rect.intersect(visible).contains_rect(t.visual_bounding_rect()))),
                "{width}: {label}"
            );
        }
        frame(&ctx, &mut app, 1096., vec![]);
        click(&ctx, &mut app, "Позже");
        assert!(!app.commands_open());
        assert!(app.store.accounts.yandex.is_none() && !app.ya_login.saved);
        app.open_sources();
        frame(&ctx, &mut app, 1096., vec![]);
        click(&ctx, &mut app, "Выбрать");
        assert!(app.migration.open);
        frame(&ctx, &mut app, 1096., vec![]);
        frame(&ctx, &mut app, 1096., press(Key::Escape, Modifiers::NONE));
        assert!(!app.commands_open());
        assert!(app.store.accounts.yandex.is_none() && !app.ya_login.saved);
    }
}

#[test]
fn downloads_separate_manual_saves_from_imports_and_legacy_cache() {
    let (ctx, mut app) = app();
    let local = Track::new("file".into(), library::Source::File("local.wav".into()), "Local".into());
    let mut cached = Catalog::SoundCloud.track("123", "Cached").unwrap();
    cached.cached = Some("old-cache.mp3".into());
    let mut saved = Catalog::YouTube.track("abcdefghijk", "Saved").unwrap();
    saved.cached = Some("saved.audio".into());
    saved.downloaded = true;
    *app.tracks = vec![local, cached, saved];
    app.open_settings(Downloads);
    assert_eq!(app.results.len(), 1);
    assert_eq!(app.results[0].title, "Saved");
    click(&ctx, &mut app, crate::i18n::tr("Все на устройстве", "All on device"));
    assert_eq!(app.results.len(), 3);
    click(&ctx, &mut app, crate::i18n::tr("Скачанные", "Downloaded"));
    assert_eq!(app.results.len(), 1);
    frame(&ctx, &mut app, 480., vec![]);
}
