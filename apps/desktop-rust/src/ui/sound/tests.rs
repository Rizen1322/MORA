use super::*;

fn app() -> (Context, Mora) {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut store = store::Store::open(None).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    app.shell.reduced_motion = true;
    app.shell.outputs.refreshed = Some(std::time::Instant::now());
    app.toggle_sound();
    (ctx, app)
}

fn frame(ctx: &Context, app: &mut Mora, events: Vec<Event>) -> FullOutput {
    ctx.run(
        RawInput {
            screen_rect: Some(rect(Pos2::ZERO, 340., 1250.)),
            events,
            ..Default::default()
        },
        |ctx| {
            motion::configure(ctx, true);
            CentralPanel::default()
                .frame(Frame::NONE)
                .show(ctx, |ui| app.sound_panel(ui));
        },
    )
}

fn find(ctx: &Context, app: &mut Mora, label: &str) -> Pos2 {
    frame(ctx, app, vec![])
        .shapes
        .into_iter()
        .find_map(|s| match s.shape {
            Shape::Text(t) if t.galley.text() == label => Some(t.visual_bounding_rect().center()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("Missing {label}"))
}

fn click(ctx: &Context, app: &mut Mora, pos: Pos2) {
    for pressed in [true, false] {
        frame(
            ctx,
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

fn press(ctx: &Context, app: &mut Mora, label: &str) {
    let pos = find(ctx, app, label);
    click(ctx, app, pos);
}

#[test]
fn sound_drawer_switches_without_covering_the_queue_or_lyrics() {
    let (ctx, mut app) = app();
    let saved = app.store.settings().unwrap();
    let init = app.player.sound.clone();
    let pos = find(&ctx, &mut app, "Эквалайзер");
    assert!((pos.y - 451.).abs() < 3., "equalizer at {pos:?}");
    assert!(app.player.sound == init);
    assert_eq!(app.store.settings().unwrap(), saved);
    app.show_lyrics(true);
    assert!(app.lyrics.open && !app.sound_open && !app.shell.queue);
    app.toggle_sound();
    assert!(app.sound_open && !app.lyrics.open && !app.shell.queue);
    app.show_queue(true);
    assert!(app.shell.queue && !app.sound_open && !app.lyrics.open);
    app.toggle_sound();
    assert!(app.sound_open && !app.lyrics.open && !app.shell.queue);
}

#[test]
fn temporary_modes_preserve_personal_speed_reverb_and_eq() {
    let (ctx, mut app) = app();
    app.player.sound.playback.speed = 1.03;
    app.player.sound.tone.reverb_mix = 0.07;
    let before = app.player.sound.clone();
    press(&ctx, &mut app, "Nightcore");
    assert!(app.player.sound.mode == Some(MODES[3].1));
    press(&ctx, &mut app, "Сбросить");
    assert!(app.player.sound.mode == Some(ListeningMode::new(1., 0., 0.)));
    press(&ctx, &mut app, "Мои настройки");
    assert!(app.player.sound == before);
    assert_eq!(
        app.store.settings().unwrap()["sound"]["playback"]["speed"],
        1.03
    );
}

#[test]
fn vertical_eq_and_preset_prompt_persist_and_restore_the_flat_curve() {
    let (ctx, mut app) = app();
    let label = find(&ctx, &mut app, "31");
    click(&ctx, &mut app, label - vec2(0., 142.));
    assert!(app.player.sound.tone.enabled);
    assert_eq!(app.player.sound.tone.gains[0], 12.);
    press(&ctx, &mut app, icon::FLOPPY_DISK);
    frame(&ctx, &mut app, vec![]);
    frame(&ctx, &mut app, vec![Event::Text("Утро".into())]);
    assert_eq!(app.preset_name.as_deref(), Some("Утро"));
    press(&ctx, &mut app, "Сохранить");
    assert!(app.preset_name.is_none());
    assert_eq!(
        app.store.settings().unwrap()["sound"]["presets"][0]["name"],
        "Утро"
    );
    press(&ctx, &mut app, "Сбросить в ровный");
    assert_eq!(app.player.sound.tone.gains, [0.; 10]);
    press(&ctx, &mut app, "Ровно");
    press(&ctx, &mut app, "Утро");
    assert_eq!(app.player.sound.tone.gains[0], 12.);
    press(&ctx, &mut app, icon::TRASH);
    assert!(app.player.sound.presets.is_empty());
}

#[test]
fn profiles_and_loudness_control_update_the_same_native_settings() {
    let (ctx, mut app) = app();
    app.shell.outputs.names = vec!["USB DAC".into()];
    press(&ctx, &mut app, "−16 LUFS");
    press(&ctx, &mut app, "Выключено");
    assert_eq!(app.player.mix["loudnessTarget"], Value::Null);
    press(&ctx, &mut app, devices::DEFAULT_DEVICE);
    press(&ctx, &mut app, "USB DAC");
    assert_eq!(app.player.sound.output_device, "USB DAC");
    app.player.sound.tone.mono = true;
    press(&ctx, &mut app, "Запомнить EQ для устройства");
    let settings = app.store.settings().unwrap();
    assert_eq!(settings["sound"]["deviceProfiles"]["USB DAC"]["mono"], true);
    press(&ctx, &mut app, "USB DAC");
    press(&ctx, &mut app, devices::DEFAULT_DEVICE);
    app.player.sound.tone.mono = false;
    press(&ctx, &mut app, devices::DEFAULT_DEVICE);
    press(&ctx, &mut app, "USB DAC");
    assert!(app.player.sound.tone.mono);
    press(&ctx, &mut app, "Отвязать EQ");
    assert!(app.player.sound.device_profiles.is_empty());
}

#[test]
fn amount_entry_understands_decimal_comma_and_a_double_click_resets_the_band() {
    let (ctx, mut app) = app();
    let label = find(&ctx, &mut app, "16k");
    click(&ctx, &mut app, label - vec2(0., 161.5));
    frame(&ctx, &mut app, vec![Event::Text("-5,7".into())]);
    assert_eq!(app.player.sound.tone.gains[9], -5.5);
    assert_eq!(
        app.store.settings().unwrap()["sound"]["tone"]["gains"][9],
        -5.5
    );
    click(&ctx, &mut app, label - vec2(0., 131.));
    assert!(app.player.sound.tone.gains[9] > 0.);
    click(&ctx, &mut app, label - vec2(0., 131.));
    assert_eq!(app.player.sound.tone.gains[9], 0.);
}

#[test]
fn custom_preset_matching_a_builtin_stays_removable() {
    let (ctx, mut app) = app();
    press(&ctx, &mut app, icon::FLOPPY_DISK);
    app.preset_name = Some("Мой вариант".into());
    press(&ctx, &mut app, "Сохранить");
    find(&ctx, &mut app, "Мой вариант");
    press(&ctx, &mut app, icon::TRASH);
    assert!(app.player.sound.presets.is_empty());
    find(&ctx, &mut app, "Ровно");
}
