use super::*;
mod mixer;
use crate::{library::Source, radio::Channel};
use crate::{player::Edit, spotify::Repeat};
use mora_audio::plan::dj::STYLES;
use serde_json::{Value, json};

pub(super) enum Action {
    Play(Option<usize>),
    Artist,
    Album,
    React(i8),
    SpotifySave(bool),
    SpotifyPlaylist,
    SpotifyOpen(String),
    SoundCloudArtist(String),
    SpotifyRemove,
    Enqueue(bool),
    Queue(Edit),
    AddPlaylist,
    Postcard,
    Playlist(store::Change),
    Phrase(usize),
    Station(bool),
    Save,
}
pub(super) fn actions(
    ui: &mut Ui,
    t: &Track,
    p: &Playback,
    index: Option<usize>,
) -> Option<Action> {
    lists::menu::track(ui, t, p, index, |_| None)
}
impl Mora {
    pub(super) fn apply_action(&mut self, t: Track, action: Action) {
        match action {
            Action::Play(Some(i)) => self.player.jump(i),
            Action::Play(None) => {
                if self.player.current().is_some_and(|p| t.id == p.id) {
                    if self.player.paused {
                        self.player.toggle();
                    }
                } else {
                    self.player.start(vec![t], 0);
                }
            }
            Action::Artist => {
                self.shell.full = false;
                self.open_tab(collection::Tab::Artists);
                self.shell.collection.group = Some((t.artist, String::new()));
            }
            Action::Album => {
                self.shell.full = false;
                self.open_album(t.album.clone(), home::album_artist(&t).into());
            }
            Action::AddPlaylist => self.lists.new_playlist(vec![t]),
            Action::Postcard => self.open_track_postcard(&t),
            Action::Playlist(change) => self.edit_playlist(change),
            Action::Phrase(index) => self.edit_phrase(index),
            Action::SpotifySave(add) => self.spotify_save(&t.source, add),
            Action::SpotifyRemove => self.remove_spotify_item(&t),
            Action::SoundCloudArtist(id) => {
                self.switch_page(Page::Online(Catalog::SoundCloud));
                self.browse_soundcloud(soundcloud::View::Query(format!("soundcloud:users:{id}")));
            }
            Action::SpotifyOpen(uri) => {
                let push = self.page == Page::Spotify;
                if !push {
                    self.switch_page(Page::Spotify);
                }
                self.browse_spotify(spotify::View::Open(uri), false, push);
            }
            Action::SpotifyPlaylist => {
                if let Source::Spotify(uri) = t.source {
                    self.choose_spotify_playlist(Some(uri));
                }
            }
            Action::React(value) => {
                let skip = value < 0
                    && self.player.radio.is_some()
                    && self.player.current().is_some_and(|x| x.id == t.id);
                self.react(t, value);
                if skip {
                    self.player.step(1)
                }
            }
            Action::Save => {
                self.remember_track(&t, true);
            }
            Action::Station(artist) => self.play_station(t, artist),
            Action::Enqueue(next) => {
                if let (Some(device), Source::Spotify(uri)) =
                    (self.player.external_queue(), &t.source)
                {
                    self.enqueue_on_device(device.to_owned(), uri.clone());
                } else {
                    self.player.enqueue(t, next)
                }
            }
            Action::Queue(edit) => self.player.edit(edit),
        }
    }
    fn account_menu(&mut self, m: &mut lists::menu::Menu<'_>, kind: Catalog) -> Option<()> {
        let (login, token) = match kind {
            Catalog::Yandex => (&mut self.ya_login, &mut self.store.accounts.yandex),
            Catalog::SoundCloud => (&mut self.sc_login, &mut self.store.accounts.soundcloud),
            Catalog::Subsonic => (&mut self.subsonic_login, &mut self.store.accounts.subsonic),
            Catalog::Jamendo => (&mut self.jamendo_login, &mut self.store.accounts.jamendo),
            _ => return None,
        };
        let secret = token.as_ref()?;
        if login.busy() {
            m.note("Сохраняем изменения…");
            return None;
        }
        let mut remember = login.saved;
        if m.toggle("Запомнить вход на этом устройстве", &mut remember)
        {
            if remember {
                login.remember(secret)
            } else {
                login.forget()
            }
        }
        if m.item(icon::SIGN_OUT, "Выйти") {
            login.forget();
            *token = None;
            self.clear_provider(kind);
            self.save_settings();
            return Some(());
        }
        None
    }

    pub(super) fn clear_provider(&mut self, kind: Catalog) {
        self.shell.home_stamp = None;
        self.shell.home = Default::default();
        self.shell.search.leave();
        if kind == Catalog::Yandex {
            self.ya_account.cancel();
            self.ya_account.current = None;
            self.feedback.reset();
            self.tuning = Default::default();
            self.yandex_likes = None;
            if let Err(e) = self.yandex_sync.disconnect(&self.store) {
                self.player.error = e.to_string();
            }
            if self.choice.channel == Channel::Yandex {
                self.choice.seed = None;
                self.choice.focus = None;
            }
        }
        self.pending = None;
        self.sc_next = None;
        self.online_playlists.clear();
        self.results.clear();
        self.status.clear();
        let belongs = |t: &Track| matches!(t.source,Source::Remote(k,_) if k==kind);
        let p = &mut self.player;
        if p.current().is_some_and(belongs)
            || p.local.as_ref().is_some_and(|s| s.transitioning)
                && p.queue.get(p.index + 1).is_some_and(belongs)
        {
            p.stop()
        } else {
            if p.queue.get(p.index + 1).is_some_and(belongs)
                && let Some(local) = &mut p.local
            {
                local.discard_preload();
            }
            if p.radio.as_ref().is_some_and(|s| {
                matches!(
                    (kind, s.choice.channel),
                    (Catalog::Yandex, Channel::Yandex) | (Catalog::SoundCloud, Channel::Online)
                )
            }) {
                p.radio = None;
            }
            for t in &mut p.queue {
                if belongs(t) {
                    t.station = None;
                }
            }
        }
    }

    pub(super) fn provider_controls(&mut self, ui: &mut Ui, kind: Catalog) {
        let colors = palette(ui.ctx());
        Frame::NONE
            .fill(colors.card)
            .stroke(Stroke::new(1_f32, colors.line))
            .corner_radius(colors.radius.unwrap_or(18))
            .inner_margin(17)
            .show(ui, |ui| {
                let w = ui.available_width();
                let header = row(ui, w, 28.);
                bold(
                    ui,
                    header.left_center(),
                    kind.name(),
                    17.,
                    colors.primary,
                    w - 128.,
                );
                let back = rect(header.right_top() - vec2(122., 0.), 122., 28.);
                let link = hit(ui, back, "all-sources", "");
                let fg = blend(colors.muted, colors.primary, motion::hover(&link));
                label(
                    ui,
                    back.left_center() + vec2(9., 0.),
                    "Все источники",
                    13.,
                    fg,
                    99.,
                );
                glyph(
                    ui,
                    back.right_center() - vec2(8., 0.),
                    icon::ARROW_UP_RIGHT,
                    15.,
                    fg,
                );
                if link.clicked() {
                    self.open_sources();
                    return;
                }
                ui.add_space(10.);
                ui.spacing_mut().item_spacing = Vec2::splat(8.);
                ui.spacing_mut().interact_size.y = 34.;
                ui.spacing_mut().button_padding = vec2(14., 6.);
                ui.visuals_mut().widgets.inactive.corner_radius = CornerRadius::same(17);
                ui.visuals_mut().widgets.hovered.corner_radius = CornerRadius::same(17);
                ui.visuals_mut().widgets.active.corner_radius = CornerRadius::same(17);
                if matches!(kind, Catalog::Subsonic | Catalog::Jamendo) {
                    let subsonic = kind == Catalog::Subsonic;
                    let (busy, connected) = if subsonic {
                        (
                            self.subsonic_login.busy(),
                            self.store.accounts.subsonic.is_some(),
                        )
                    } else {
                        (
                            self.jamendo_login.busy(),
                            self.store.accounts.jamendo.is_some(),
                        )
                    };
                    if busy {
                        ui.spinner();
                        return;
                    }
                    if connected {
                        ui.horizontal_wrapped(|ui| {
                            let title = if subsonic {
                                "Случайные треки"
                            } else {
                                "Популярное"
                            };
                            if lists::menu::chip(ui, icon::SHUFFLE, title, false).clicked() {
                                self.query.clear();
                                self.request();
                            }
                            lists::menu::dropdown(ui, "Аккаунт", 332., |m| {
                                self.account_menu(m, kind)
                            });
                        });
                    } else {
                        ui.set_max_width(w.min(480.));
                        self.provider_credentials(ui, kind);
                    }
                    return;
                }
                ui.horizontal_wrapped(|ui| self.provider_actions(ui, kind));
            });
    }

    pub(super) fn provider_credentials(&mut self, ui: &mut Ui, kind: Catalog) {
        let colors = palette(ui.ctx());
        let subsonic = kind == Catalog::Subsonic;

        let field = |ui: &mut Ui, value: &mut String, hint: &str, secret: bool| {
            ui.add(
                TextEdit::singleline(value)
                    .hint_text(hint)
                    .password(secret)
                    .desired_width(ui.available_width() - 24.)
                    .margin(Margin::symmetric(12, 10)),
            )
        };
        if kind == Catalog::SoundCloud {
            field(
                ui,
                &mut self.soundcloud_token,
                "Токен OAuth SoundCloud",
                true,
            );
        } else if subsonic {
            field(ui, &mut self.server.url, "https://music.example.org", false);
            field(ui, &mut self.server.username, "Пользователь", false);
            field(ui, &mut self.server.password, "Пароль", true);
            if self
                .server
                .url
                .trim()
                .to_ascii_lowercase()
                .starts_with("http:")
            {
                ui.colored_label(
                    colors.glow,
                    "HTTP без шифрования. Используйте доверенную сеть.",
                );
            }
        } else {
            ui.hyperlink_to(
                "Получить Client ID Jamendo",
                "https://devportal.jamendo.com/",
            );
            field(ui, &mut self.jamendo_key, "Client ID", true);
        }
        let submit = row(ui, 142., 42.);
        if solid_button(
            ui,
            submit,
            "service-connect",
            "",
            "Подключить",
            true,
            match kind {
                Catalog::SoundCloud => !self.soundcloud_token.trim().is_empty(),
                Catalog::Subsonic => {
                    !self.server.url.trim().is_empty() && !self.server.username.trim().is_empty()
                }
                _ => !self.jamendo_key.trim().is_empty(),
            },
        ) {
            if kind == Catalog::SoundCloud {
                self.store.accounts.soundcloud = Some(
                    self.soundcloud_token
                        .trim()
                        .trim_start_matches("OAuth ")
                        .to_string(),
                );
                self.soundcloud_token.clear();
            } else if subsonic {
                match self.server.encode() {
                    Ok(credentials) => {
                        self.store.accounts.subsonic = Some(credentials);
                        self.server = Default::default();
                    }
                    Err(e) => {
                        self.status = e.to_string();
                        return;
                    }
                }
            } else {
                self.store.accounts.jamendo = Some(self.jamendo_key.trim().to_owned());
                self.jamendo_key.clear();
            }
            self.status.clear();
            if self.page != Page::Settings {
                self.request();
            }
        }
    }
    fn provider_actions(&mut self, ui: &mut Ui, kind: Catalog) {
        use lists::menu::{chip, dropdown};
        if kind == Catalog::Audius
            && chip(ui, icon::FIRE, "В тренде", false)
                .on_hover_text("Audius воспроизводится без анализа и наложения")
                .clicked()
        {
            self.query.clear();
            self.request()
        }
        if kind == Catalog::Yandex {
            if self.ya_login.busy() {
                ui.spinner();
                return;
            }
            if self.store.accounts.yandex.is_some() {
                if chip(ui, icon::HEART, "Любимые", false).clicked() {
                    self.query.clear();
                    self.request()
                }
                dropdown(ui, "Яндекс", 354., |m| {
                    if self.yandex_likes.is_some() {
                        if self.pending.is_some() {
                            if m.item(icon::STOP, "Остановить загрузку") {
                                self.pending = None;
                                self.status = format!("Загружено треков · {}", self.results.len());
                                return Some(());
                            }
                        } else if m.item(icon::HEART, "Импортировать любимые в MORA")
                        {
                            self.load_yandex_likes(true);
                            return Some(());
                        }
                    }
                    if m.item(icon::PLAYLIST, "Мои плейлисты") {
                        self.yandex_library();
                        return Some(());
                    }
                    if !self.results.is_empty()
                        && m.item(icon::MUSIC_NOTES_PLUS, "Сохранить показанные в MORA")
                    {
                        self.lists.new_playlist(self.results.clone());
                        return Some(());
                    }
                    m.separator();
                    if m.toggle(
                        "Передавать историю и реакции волны",
                        &mut self.feedback.enabled,
                    ) {
                        self.feedback.reset();
                        self.save_settings();
                    }
                    let mut options = self.yandex_sync.options();
                    m.toggle("Синхронизировать лайки с Яндексом", &mut options.likes);
                    m.toggle(
                        "Синхронизировать дизлайки с Яндексом",
                        &mut options.dislikes,
                    );
                    if options != self.yandex_sync.options()
                        && let Err(e) = self.yandex_sync.configure(&self.store, options)
                    {
                        self.player.error = e.to_string()
                    }
                    if let Some(status) = self.yandex_sync.status() {
                        m.note(&status);
                        if m.item(icon::ARROW_CLOCKWISE, "Повторить сейчас") {
                            self.yandex_sync.retry();
                        }
                    }
                    m.separator();
                    self.account_menu(m, kind)
                });
            } else if chip(ui, icon::USER, "Войти в Яндекс", false).clicked() {
                self.connect_yandex();
            }
        }
        if kind == Catalog::SoundCloud {
            if self.sc_login.busy() {
                ui.spinner();
                return;
            }
            if self.store.accounts.soundcloud.is_some() {
                dropdown(ui, "Аккаунт", 332., |m| {
                    for (icon, title, view) in [
                        (icon::HEART, "Любимые треки", soundcloud::View::Likes),
                        (icon::PLAYLIST, "Мои плейлисты", soundcloud::View::Playlists),
                        (
                            icon::CLOCK_COUNTER_CLOCKWISE,
                            "Недавние",
                            soundcloud::View::Recent,
                        ),
                    ] {
                        if m.item(icon, title) {
                            self.browse_soundcloud(view);
                            return Some(());
                        }
                    }
                    if !self.results.is_empty()
                        && m.item(icon::MUSIC_NOTES_PLUS, "Сохранить показанные в MORA")
                    {
                        self.lists.new_playlist(self.results.clone());
                        return Some(());
                    }
                    m.separator();
                    self.account_menu(m, kind)
                });
            } else if chip(ui, icon::SOUNDCLOUD_LOGO, "Подключить SoundCloud", false).clicked()
            {
                self.open_sources();
            }
        }
    }
    pub(super) fn start_wave(&mut self, index: usize) {
        if index >= self.results.len() {
            return;
        }
        let mut radio = radio::Session::new(self.choice.clone());
        let mut items = self.results.clone();
        radio.keep_reserve(&mut items, index);
        self.player.start(items, index);
        self.player.radio = Some(radio);
    }
}

pub(super) fn dj_enabled(mix: &Value, id: &str) -> bool {
    !mix["disabledDjStyles"]
        .as_array()
        .is_some_and(|ids| ids.iter().any(|s| s == id))
}

pub(super) fn set_dj_enabled(mix: &mut Value, id: &str, enabled: bool) {
    let mut ids = mix["disabledDjStyles"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    ids.retain(|s| s != id);
    if !enabled {
        ids.push(json!(id));
    }
    mix["disabledDjStyles"] = Value::Array(ids);
}

pub(super) fn genre_rules(
    mix: &mut Value,
    id: &str,
    mut edit: impl FnMut(&mut bool, &str) -> bool,
) -> bool {
    let genres = [
        ("breaks", "Хип-хоп, рэп и трэп"),
        ("club", "Клубная и электронная"),
        ("quiet", "Спокойная и акустическая"),
        ("other", "Другие жанры"),
        ("unknown", "Жанр неизвестен"),
    ];
    let mut list = mix["djGenreRules"][id].as_array().cloned();
    let mut changed = false;
    let mut auto = list.is_none();
    if edit(&mut auto, "Жанры автоматически") {
        list = (!auto).then(|| {
            if id == "club-vinyl-brake" {
                vec![json!("breaks")]
            } else {
                genres.iter().map(|(key, _)| json!(key)).collect()
            }
        });
        changed = true;
    }
    if let Some(tags) = &mut list {
        for (key, name) in genres {
            let mut active = tags.iter().any(|t| t == key);
            if edit(&mut active, name) {
                if active {
                    tags.push(json!(key))
                } else {
                    tags.retain(|t| t != key);
                }
                changed = true;
            }
        }
    }
    if changed {
        if let Some(list) = list {
            mix["djGenreRules"][id] = json!(list);
        } else if let Some(rules) = mix["djGenreRules"].as_object_mut() {
            rules.remove(id);
        }
    }
    changed
}
