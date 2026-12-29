use super::*;

fn assert_no_id_clash(output: &FullOutput) {
    for s in &output.shapes {
        if let Shape::Text(t) = &s.shape {
            assert!(!t.galley.text().starts_with("🔥 "), "{}", t.galley.text());
        }
    }
}

fn fixture() -> Track {
    let mut t = Track::new(
        "test-u".into(),
        library::Source::File("fixture.wav".into()),
        "Пример".into(),
    );
    t.duration = 90.;
    t
}

fn key(k: Key) -> Vec<Event> {
    [true, false]
        .map(|pressed| Event::Key {
            key: k,
            physical_key: Some(k),
            pressed,
            repeat: false,
            modifiers: Modifiers::NONE,
        })
        .into()
}

fn dialog_frame(ctx: &Context, app: &mut Mora, events: Vec<Event>) -> FullOutput {
    let output = ctx.run(
        RawInput {
            screen_rect: Some(rect(Pos2::ZERO, 900., 600.)),
            events,
            ..Default::default()
        },
        |ctx| {
            motion::configure(ctx, true);
            app.playlist_dialog(ctx);
        },
    );
    assert_no_id_clash(&output);
    output
}

fn click_text(ctx: &Context, app: &mut Mora, text: &str) {
    let frame = |app: &mut Mora, events| dialog_frame(ctx, app, events);
    // The first pass requests the app framebuffer for the blur. Egui
    // measures the new modal in the second pass before drawing it.
    frame(app, vec![]);
    frame(app, vec![]);
    let pos = frame(app, vec![])
        .shapes
        .iter()
        .find_map(|s| match &s.shape {
            Shape::Text(t) if t.galley.text() == text => Some(t.visual_bounding_rect().center()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("Missing {text}"));
    for pressed in [true, false] {
        frame(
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
}

#[test]
fn create_pick_rename_and_cancel_delete_use_the_real_modal() {
    let ctx = Context::default();
    install_theme(&ctx);
    ctx.options_mut(|o| o.warn_on_id_clash = true);
    let mut store = store::Store::open(None).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    let frame = |app: &mut Mora, events| dialog_frame(&ctx, app, events);
    let click = |app: &mut Mora, text: &str| click_text(&ctx, app, text);
    app.lists.new_playlist(vec![]);
    click(&mut app, "Создать");
    assert!(app.store.playlists().unwrap().is_empty());
    assert!(app.lists.dialog.is_some());
    frame(&mut app, vec![Event::Text("  Проверка  ".into())]);
    frame(&mut app, key(Key::Enter));
    let list = app.store.playlists().unwrap().remove(0);
    assert_eq!(list.name, "Проверка");
    assert_eq!(list.count, 0);
    app.lists.new_playlist(vec![fixture(), fixture()]);
    click(&mut app, "Проверка");
    assert_eq!(app.store.playlists().unwrap()[0].count, 2);
    app.lists.rename_playlist(&list);
    frame(&mut app, vec![]);
    frame(&mut app, vec![]);
    frame(&mut app, vec![]);
    frame(&mut app, vec![Event::Text(" 2".into())]);
    click(&mut app, "Сохранить");
    assert_eq!(app.store.playlists().unwrap()[0].name, "Проверка 2");
    app.lists.delete_playlist(&list);
    let request = frame(&mut app, vec![]);
    let user_data = request.viewport_output[&ViewportId::ROOT]
        .commands
        .iter()
        .find_map(|command| match command {
            ViewportCommand::Screenshot(data) => Some(data.clone()),
            _ => None,
        })
        .unwrap();
    frame(
        &mut app,
        vec![Event::Screenshot {
            viewport_id: ViewportId::ROOT,
            user_data,
            image: ColorImage::new([900, 600], Color32::BLACK).into(),
        }],
    );
    let output = frame(&mut app, vec![]);
    let blur = output
        .shapes
        .iter()
        .position(|s| matches!(&s.shape, Shape::Mesh(m) if m.texture_id != TextureId::default()))
        .unwrap();
    let visible: Vec<_> = output.shapes[blur + 1..]
        .iter()
        .filter_map(|s| match &s.shape {
            Shape::Text(t) => Some(t.galley.text()),
            _ => None,
        })
        .collect();
    for label in ["Удалить плейлист?", "Отмена", "Удалить"] {
        assert!(visible.contains(&label), "{label} hidden by blur");
    }
    assert!(visible.iter().any(|text| text.contains(&list.name)));
    frame(&mut app, key(Key::Escape));
    assert!(app.lists.dialog.is_none());
    assert_eq!(app.store.playlists().unwrap()[0].count, 2);
    app.lists.delete_playlist(&list);
    click(&mut app, "Удалить");
    assert!(app.store.playlists().unwrap().is_empty());
}

#[test]
fn choose_bind_restore_and_play_once_without_opening_network_sources() {
    let ctx = Context::default();
    install_theme(&ctx);
    ctx.options_mut(|o| o.warn_on_id_clash = true);
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    let mut target = fixture();
    target.title = "Пример (Оригинал)".into();
    target.artist = "Очень длинное имя".repeat(12);
    let alt = Catalog::Music
        .track("aaaaaaaaaaa", "Пример (Live)")
        .unwrap();
    app.tracks.push(alt.clone());
    app.apply_action(target.clone(), Action::Replace);
    app.lists.versions.as_mut().unwrap().sources = [false; 4];
    click_text(&ctx, &mut app, &alt.title);
    click_text(&ctx, &mut app, "Использовать для этого трека");
    assert_eq!(
        app.store.version(&target).unwrap().unwrap().source,
        alt.source
    );
    click_text(&ctx, &mut app, "Вернуть исходную запись");
    assert!(!app.store.has_version(&target).unwrap());
    click_text(&ctx, &mut app, "Только сейчас");
    assert!(app.lists.versions.is_none());
    assert_eq!(app.player.current().unwrap().id, alt.id);
    app.open_versions(target);
    app.lists.versions.as_mut().unwrap().sources = [false; 4];
    dialog_frame(&ctx, &mut app, key(Key::Escape));
    assert!(app.lists.versions.is_none());
}

#[test]
fn track_menu_sections_and_keyboard_return_commands_instead_of_placeholders() {
    let ctx = Context::default();
    install_theme(&ctx);
    ctx.options_mut(|o| o.warn_on_id_clash = true);
    let player = Playback::new(&serde_json::Value::Null);
    let t = fixture();
    let frame = |events| {
        let mut action = None;
        let output = ctx.run(
            RawInput {
                events,
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                CentralPanel::default().show(ctx, |ui| {
                    action = controls::actions(ui, &t, &player, None);
                });
            },
        );
        assert_no_id_clash(&output);
        action
    };
    frame(vec![]);
    frame(key(Key::ArrowDown));
    assert!(matches!(frame(key(Key::Enter)), Some(Action::Play(None))));
    frame(vec![]);
    for _ in 0..4 {
        frame(key(Key::ArrowDown));
    }
    assert!(matches!(frame(key(Key::Enter)), Some(Action::AddPlaylist)));
    frame(vec![]);
    for _ in 0..6 {
        frame(key(Key::ArrowDown));
    }
    assert!(matches!(frame(key(Key::Enter)), Some(Action::Replace)));
    frame(vec![]);
    for _ in 0..7 {
        frame(key(Key::ArrowDown));
    }
    assert!(frame(key(Key::Enter)).is_none());
    frame(key(Key::ArrowDown));
    frame(key(Key::ArrowDown));
    assert!(matches!(
        frame(key(Key::Enter)),
        Some(Action::Station(false))
    ));
}

#[test]
fn queue_popup_keeps_the_mix_submenu_interactive_in_a_small_window() {
    let ctx = Context::default();
    install_theme(&ctx);
    ctx.options_mut(|o| o.warn_on_id_clash = true);
    let mut store = store::Store::open(None).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    app.player.queue = vec![fixture()];
    let popup = Id::new("compact-queue-popup");
    let screen = rect(Pos2::ZERO, 900., 600.);
    let frame = |app: &mut Mora, events| {
        let output = ctx.run(
            RawInput {
                screen_rect: Some(screen),
                events,
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                CentralPanel::default().show(ctx, |ui| {
                    let trigger = hit(ui, rect(pos2(751., 72.), 122., 40.), "menu", "");
                    popup::popup_above_or_below_widget(
                        ui,
                        popup,
                        &trigger,
                        AboveOrBelow::Below,
                        popup::PopupCloseBehavior::CloseOnClickOutside,
                        |ui| app.queue_menu(ui),
                    );
                });
            },
        );
        assert_no_id_clash(&output);
        output
    };
    ctx.memory_mut(|m| m.open_popup(popup));
    for label in [
        "AutoMix",
        "Стиль",
        "Клубный",
        "Назад",
        "DJ Lab",
        "Классические",
        "Классический битматч",
        "Включён",
        "Назад",
        "Назад",
        "Назад",
        "Назад",
        "Порядок",
        "Повторять трек",
    ] {
        frame(&mut app, vec![]);
        let output = frame(&mut app, vec![]);
        let pos = output
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text() == label => {
                    Some(t.visual_bounding_rect().center())
                }
                _ => None,
            })
            .unwrap_or_else(|| panic!("missing {label}"));
        assert!(screen.contains(pos), "{label} at {pos:?}");
        frame(&mut app, vec![Event::PointerMoved(pos)]);
        for pressed in [true, false] {
            frame(
                &mut app,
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
    assert_eq!(app.player.mix["djProfile"], "club");
    assert_eq!(
        app.player.mix["disabledDjStyles"],
        serde_json::json!(["club-beatmatch-blend"])
    );
    assert_eq!(app.player.repeat, crate::spotify::Repeat::One);
}

#[test]
fn more_actions_offers_a_device_download_for_a_remote_track() {
    let ctx = Context::default();
    install_theme(&ctx);
    let player = Playback::new(&serde_json::Value::Null);
    let track = Catalog::SoundCloud.track("123", "Fixture").unwrap();
    let mut chosen = None;
    let mut draw = |events| ctx.run(RawInput {
        screen_rect: Some(rect(Pos2::ZERO, 640., 720.)),
        events,
        ..Default::default()
    }, |ctx| {
        CentralPanel::default().show(ctx, |ui| {
            if let Some(action) = menu::track(ui, &track, &player, None, |_| None) {
                chosen = Some(action);
            }
        });
    });
    for label in [
        crate::i18n::tr("Ещё действия", "More actions"),
        crate::i18n::tr("Скачать на устройство", "Download to device"),
    ] {
        let output = draw(vec![]);
        let pos = output.shapes.iter().find_map(|s| match &s.shape {
            Shape::Text(t) if t.galley.text() == label => Some(t.visual_bounding_rect().center()),
            _ => None,
        }).unwrap_or_else(|| panic!("Missing {label}"));
        for pressed in [true, false] {
            draw(vec![Event::PointerMoved(pos), Event::PointerButton {
                pos, button: PointerButton::Primary, pressed, modifiers: Modifiers::NONE,
            }]);
        }
    }
    assert!(matches!(chosen, Some(Action::Download)));
}
