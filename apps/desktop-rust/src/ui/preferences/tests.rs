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
            frame(&ctx, &mut app, width, vec![]);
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
