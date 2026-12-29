use super::*;
pub(super) fn app() -> Mora {
    let mut store = store::Store::open(None).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    app.open_sources();
    app
}
fn frame(ctx: &Context, app: &mut Mora, events: Vec<Event>) -> FullOutput {
    ctx.run(
        RawInput {
            screen_rect: Some(rect(Pos2::ZERO, 1096., 3200.)),
            events,
            ..Default::default()
        },
        |ctx| {
            motion::configure(ctx, true);
            CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                ui.spacing_mut().item_spacing.y = 0.;
                app.source_options(ui);
            });
        },
    )
}

pub(super) fn click(ctx: &Context, app: &mut Mora, label: &str) -> FullOutput {
    let out = frame(ctx, app, vec![]);
    let pos = out
        .shapes
        .iter()
        .find_map(|s| match &s.shape {
            Shape::Text(t) if t.galley.text() == label => Some(t.visual_bounding_rect().center()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("Missing {label}"));
    let button = |pressed| Event::PointerButton {
        pos,
        button: PointerButton::Primary,
        pressed,
        modifiers: Modifiers::NONE,
    };
    frame(ctx, app, vec![Event::PointerMoved(pos), button(true)]);
    frame(ctx, app, vec![button(false)])
}

#[tokio::test]
async fn anonymous_checks_have_no_remote_accounts() {
    let summary = check_accounts(catalog::Accounts::default(), None).await;
    assert_eq!(summary, "Нет подключённых аккаунтов для проверки.");
}

fn signed_in() -> Mora {
    let mut m = app();
    m.store.accounts.yandex = Some("synthetic-login".into());
    m.ya_account.current = Some(catalog::yandex::account::Profile {
        uid: "156".into(),
        login: "fixture".into(),
        name: "Тестовый пользователь".into(),
    });
    m.yandex_sync.poll(&m.store).unwrap();
    m
}

#[test]
fn spotify_authorization_management_and_logout_stay_in_sources() {
    // Entering a current-thread runtime without driving it ensures no I/O task runs.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()
        .unwrap();
    let _guard = rt.enter();
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = app();
    m.sp.env_client = None;
    m.status = "Статус коллекции".into();
    click(&ctx, &mut m, "Подключить Spotify");
    assert_eq!(m.page, Page::Settings);
    assert_eq!(m.shell.prefs.section, Section::Sources);
    assert!(m.sp.source_expanded && !m.sp.logging_in() && m.pending.is_none());
    m.sp.client_input = "invalid".into();
    click(&ctx, &mut m, "Войти в Spotify");
    assert!(!m.sp.logging_in());
    assert_eq!(m.status, "Статус коллекции");
    click(&ctx, &mut m, "Сбросить");
    assert!(m.sp.client_input.is_empty() && m.sp.login_status.is_empty());
    click(&ctx, &mut m, "Войти в Spotify");
    assert!(!m.sp.logging_in());
    m.sp.client_input = "a".repeat(32);
    let sign_in = click(&ctx, &mut m, "Войти в Spotify");
    assert!(m.sp.logging_in());
    assert!(sign_in.platform_output.commands.is_empty());
    click(&ctx, &mut m, "Отменить");
    assert!(!m.sp.logging_in());
    assert_eq!(m.status, "Статус коллекции");
    assert_eq!(m.page, Page::Settings);
    m.player.spotify = Some(spotify::Spotify::fixture());
    m.sp.source_expanded = false;
    click(&ctx, &mut m, "Управление аккаунтом");
    assert!(m.sp.source_expanded);
    let out = click(&ctx, &mut m, "Аккаунт Spotify");
    assert!(out.platform_output.commands.iter().any(|cmd|matches!(cmd,OutputCommand::OpenUrl(target) if target.url=="https://www.spotify.com/account/")));
    click(&ctx, &mut m, "Выйти из Spotify");
    assert_eq!(m.status, "Статус коллекции");
    assert!(m.player.spotify.is_none());
    assert_eq!(m.page, Page::Settings);
    assert_eq!(m.shell.prefs.section, Section::Sources);
}

#[test]
fn likes_playlists_import_pause_and_cancel_stay_in_the_source_card() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()
        .unwrap();
    let _guard = rt.enter();
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = signed_in();
    let press = |app: &mut Mora, label| {
        click(&ctx, app, label);
        assert_eq!(app.page, Page::Settings, "{label}");
        assert_eq!(app.shell.prefs.section, Section::Sources, "{label}");
        assert!(app.query.is_empty());
    };
    press(&mut m, "Любимые");
    assert!(
        m.pending.is_some() && m.shell.prefs.sources.preview == Some(collection::Preview::Likes)
    );
    m.pending = None;
    *m.results = vec![Catalog::Yandex.track("175:1", "Трек").unwrap()];
    press(&mut m, "Мои плейлисты");
    assert!(m.results.is_empty() && m.pending.is_some());
    m.pending = None;
    m.online_playlists = vec![catalog::Playlist {
        name: "Тестовый список".into(),
        url: "https://music.yandex.ru/users/156/playlists/6".into(),
        count: 3,
    }];
    press(&mut m, "Тестовый список");
    assert!(
        m.pending.is_some()
            && m.shell.prefs.sources.preview
                == Some(collection::Preview::Tracks(
                    "Тестовый список".into(),
                    "https://music.yandex.ru/users/156/playlists/6".into()
                ))
    );
    press(&mut m, "Остановить загрузку");
    assert!(m.pending.is_none());
    press(&mut m, "Закрыть");
    press(&mut m, "Импортировать любимые в MORA");
    press(&mut m, "Начать импорт");
    assert_eq!(m.yandex_sync.imports.target, Some(Destination::Favorites));
    press(&mut m, "Приостановить");
    assert!(m.yandex_sync.imports.paused);
    press(&mut m, "Продолжить");
    assert!(!m.yandex_sync.imports.paused);
    press(&mut m, "Завершить импорт");
    assert!(m.yandex_sync.imports.target.is_none() && m.store.tracks().unwrap().is_empty());
    press(&mut m, "Любимые");
    click(&ctx, &mut m, "Открыть каталог");
    assert_eq!(m.page, Page::Online(Catalog::Yandex));
}

#[test]
fn signed_in_sources_fit_the_desktop_viewport_at_every_scroll_offset() {
    for (width, height) in [(900., 600.), (1240., 780.), (1440., 1040.)] {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut m = signed_in();
        m.shell.reduced_motion = true;
        m.sp.source_expanded = true;
        m.shell.prefs.sources.target = Destination::New("Плейлист".into());
        let mut missing = std::collections::BTreeSet::from([
            "Войти в Spotify",
            "Запомнить вход",
            "Любимые",
            "Мои плейлисты",
            "Импортировать любимые в MORA",
            "Лайки",
            "Дизлайки",
            "Новые лайки при запуске",
            "Импорт лайков",
            "Обучение «Моей волны»",
            "Куда сохранить",
            "Название плейлиста",
            "Начать импорт",
        ]);
        for _ in 0..28 {
            let out = ctx.run(
                RawInput {
                    screen_rect: Some(rect(Pos2::ZERO, width, height)),
                    events: vec![
                        Event::PointerMoved(pos2(width * 0.6, height * 0.55)),
                        Event::MouseWheel {
                            unit: MouseWheelUnit::Point,
                            delta: vec2(0., -140.),
                            modifiers: Modifiers::NONE,
                        },
                    ],
                    ..Default::default()
                },
                |ctx| m.draw(ctx),
            );
            let mut labels = vec![];
            for shape in &out.shapes {
                let Shape::Text(t) = &shape.shape else {
                    continue;
                };
                let title = t.galley.text();
                assert!(
                    !title.contains("use of widget ID"),
                    "{width}×{height} {title}"
                );
                if !missing.contains(title) {
                    continue;
                }
                let r = t.visual_bounding_rect();
                assert!(
                    !t.galley.elided
                        && r.left() >= shape.clip_rect.left() - 1.
                        && r.right() <= shape.clip_rect.right() + 1.,
                    "{width}×{height} clipped {title} {:?} {:?}",
                    r,
                    shape.clip_rect
                );
                if shape.clip_rect.contains_rect(r) {
                    assert!(
                        labels.iter().all(|other| !r.intersects(*other)),
                        "{width}×{height} overlap {title}"
                    );
                    labels.push(r);
                    missing.remove(title);
                }
            }
        }
        assert!(missing.is_empty(), "{width}×{height}: {missing:?}");
        assert!(
            !m.sp.logging_in() && m.pending.is_none() && m.yandex_sync.imports.target.is_none()
        );
    }
}

#[test]
fn synchronization_controls_change_only_the_selected_profile() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = signed_in();
    let feedback = m.feedback.enabled;
    for index in 0..5 {
        let out = frame(&ctx, &mut m, vec![]);
        let mut toggles=out.shapes.iter().skip_while(|s|!matches!(&s.shape,Shape::Text(t) if t.galley.text()=="Синхронизация с Яндексом")).filter_map(|s|match &s.shape {
            Shape::Rect(r) if r.rect.size()==vec2(46.,28.)=>Some(r.rect.center()),
            _=>None,
        });
        let pos = toggles.nth(index).expect("Missing Yandex toggle");
        for pressed in [true, false] {
            frame(
                &ctx,
                &mut m,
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
    assert_eq!(m.page, Page::Settings);
    assert_eq!(m.shell.prefs.section, Section::Sources);
    assert_eq!(
        m.store.settings().unwrap()["yandex"]["waveFeedback"],
        !feedback
    );
    m.yandex_sync = Default::default();
    m.yandex_sync.poll(&m.store).unwrap();
    let options = m.yandex_sync.options();
    assert!(options.likes && options.dislikes);
    assert!(m.yandex_sync.imports.disabled && m.yandex_sync.imports.automatic);
    m.store.accounts.yandex = Some("other-profile".into());
    m.yandex_sync.poll(&m.store).unwrap();
    let options = m.yandex_sync.options();
    assert!(!options.likes && !options.dislikes);
    assert!(!m.yandex_sync.imports.disabled && !m.yandex_sync.imports.automatic);
}

#[test]
fn import_destination_is_chosen_before_any_music_is_saved() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = signed_in();
    let id = m.store.append_playlist(None, "Для поездки", &[]).unwrap();
    m.shell.playlists = m.store.playlists().unwrap();
    click(&ctx, &mut m, "Любимое");
    click(&ctx, &mut m, "Новый плейлист");
    assert_eq!(
        m.shell.prefs.sources.target,
        Destination::New(String::new())
    );
    click(&ctx, &mut m, "Начать импорт");
    assert!(m.yandex_sync.imports.target.is_none());
    click(&ctx, &mut m, "Новый плейлист");
    click(&ctx, &mut m, "Для поездки");
    click(&ctx, &mut m, "Начать импорт");
    assert_eq!(
        m.yandex_sync.imports.target,
        Some(Destination::Existing(id, "Для поездки".into()))
    );
    assert_eq!(m.store.playlists().unwrap()[0].count, 0);
    assert_eq!(m.page, Page::Settings);
}

#[test]
fn uncensored_toggle_renders_in_yandex_sources_and_persists() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()
        .unwrap();
    let _guard = rt.enter();
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = signed_in();
    assert!(!m.player.uncensored);
    let out = frame(&ctx, &mut m, vec![]);
    assert!(
        out.shapes.iter().any(|s| matches!(
            &s.shape,
            Shape::Text(t) if t.galley.text() == "Восстановленные треки"
        )),
        "Missing Восстановленные треки label in Yandex Music sources"
    );
    let pos = out
        .shapes
        .iter()
        .skip_while(|s| {
            !matches!(
                &s.shape,
                Shape::Text(t) if t.galley.text() == "Воспроизведение"
            )
        })
        .find_map(|s| match &s.shape {
            Shape::Rect(r) if r.rect.size() == vec2(46., 28.) => Some(r.rect.center()),
            _ => None,
        })
        .expect("Missing Восстановленные треки toggle");
    for pressed in [true, false] {
        frame(
            &ctx,
            &mut m,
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
    assert!(m.player.uncensored);
    assert_eq!(m.store.settings().unwrap()["yandex"]["uncensored"], true);
}

#[tokio::test]
async fn spotify_settings_check_then_open_catalog_uses_one_request_during_cooldown() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = app();
    let (account, server) = spotify::Spotify::mock(vec![(
        429,
        serde_json::json!({"error":{"reason":"QUOTA_EXCEEDED"}}),
    )])
    .await;
    m.player.spotify = Some(account);
    m.sp.saved_client = "a".repeat(32);
    click(&ctx, &mut m, "Управление аккаунтом");
    click(&ctx, &mut m, "Проверить доступ");
    tokio::time::timeout(Duration::from_secs(3), async {
        while m.sp.busy() {
            m.poll_spotify();
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(m.sp.login_status.contains("квот"));
    click(&ctx, &mut m, "Открыть каталог Spotify");
    assert_eq!(m.page, Page::Spotify);
    tokio::time::timeout(Duration::from_secs(3), async {
        while m.pending.is_some() {
            m.poll();
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(m.status.contains("квот"));
    let log = server.await.unwrap();
    assert_eq!(log.len(), 1);
    assert!(log[0].starts_with("GET /v1/me "));
}
