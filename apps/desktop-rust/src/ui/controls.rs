use super::*;
mod mixer;
use crate::{library::Source, radio::Channel};
use crate::{player::Edit, spotify::Repeat};
use mora_audio::plan::dj::STYLES;
use serde_json::{Value, json};

pub(super) enum Action {
    Play(Option<usize>),
    Artist,
    NamedArtist(String),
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
    Replace,
    Playlist(store::Change),
    Phrase(usize),
    Station(bool),
    Save,
    Download,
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
                let name = t
                    .artist_links
                    .first()
                    .map(|(name, _)| name.as_str())
                    .or_else(|| motion::artist_names(&t.artist).first().copied())
                    .unwrap_or(&t.artist);
                self.open_track_artist(&t, name);
            }
            Action::NamedArtist(name) => self.open_track_artist(&t, &name),
            Action::Album => self.open_track_page(&t),
            Action::AddPlaylist => self.lists.new_playlist(vec![t]),
            Action::Postcard => self.open_track_postcard(&t),
            Action::Replace => self.open_versions(t),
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
            Action::Download => self.download_track(t),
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
            _ => return None,
        };
        let secret = token.as_ref()?;
        if login.busy() {
            m.note(crate::i18n::tr("Сохраняем изменения…", "Saving changes…"));
            return None;
        }
        let mut remember = login.saved;
        if m.toggle(crate::i18n::tr("Запомнить вход на этом устройстве", "Remember me on this device"), &mut remember)
        {
            if remember {
                if kind == Catalog::Yandex {
                    login.remember(&self.ya_account.secret(secret))
                } else {
                    login.remember(secret)
                }
            } else {
                login.forget()
            }
        }
        if m.item(icon::SIGN_OUT, crate::i18n::tr("Выйти", "Sign out")) {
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
            self.ya_account.disconnect();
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
                    crate::i18n::tr("Все источники", "All sources"),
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
                if kind == Catalog::Subsonic {
                    let busy = self.subsonic_login.busy();
                    let connected = self.store.accounts.subsonic.is_some();
                    if busy {
                        ui.spinner();
                        return;
                    }
                    if connected {
                        ui.horizontal_wrapped(|ui| {
                            let title = crate::i18n::tr("Случайные треки", "Random tracks");
                            if lists::menu::chip(ui, icon::SHUFFLE, title, false).clicked() {
                                self.query.clear();
                                self.request();
                            }
                            lists::menu::dropdown(ui, crate::i18n::tr("Аккаунт", "Account"), 332., |m| {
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
                crate::i18n::tr("Токен OAuth SoundCloud", "SoundCloud OAuth token"),
                true,
            );
        } else if subsonic {
            field(ui, &mut self.server.url, "https://music.example.org", false);
            field(ui, &mut self.server.username, crate::i18n::tr("Пользователь", "Username"), false);
            field(ui, &mut self.server.password, crate::i18n::tr("Пароль", "Password"), true);
            if self
                .server
                .url
                .trim()
                .to_ascii_lowercase()
                .starts_with("http:")
            {
                ui.colored_label(
                    colors.glow,
                    crate::i18n::tr("HTTP без шифрования. Используйте доверенную сеть.", "Unencrypted HTTP. Use a trusted network."),
                );
            }
        }
        let submit = row(ui, 142., 42.);
        if solid_button(
            ui,
            submit,
            "service-connect",
            "",
            crate::i18n::tr("Подключить", "Connect"),
            true,
            match kind {
                Catalog::SoundCloud => !self.soundcloud_token.trim().is_empty(),
                Catalog::Subsonic => {
                    !self.server.url.trim().is_empty() && !self.server.username.trim().is_empty()
                }
                _ => false,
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
            }
            self.status.clear();
            if self.page != Page::Settings {
                self.request();
            }
        }
    }
    pub(super) fn provider_actions(&mut self, ui: &mut Ui, kind: Catalog) {
        use lists::menu::{chip, dropdown};
        if kind == Catalog::SoundCloud {
            if self.sc_login.busy() {
                ui.spinner();
                return;
            }
            if self.store.accounts.soundcloud.is_some() {
                dropdown(ui, crate::i18n::tr("Аккаунт", "Account"), 332., |m| {
                    for (icon, title, view) in [
                        (
                            icon::HEART,
                            crate::i18n::tr("Любимые треки", "Liked tracks"),
                            soundcloud::View::Likes,
                        ),
                        (
                            icon::PLAYLIST,
                            crate::i18n::tr("Мои плейлисты", "My playlists"),
                            soundcloud::View::Playlists,
                        ),
                        (
                            icon::CLOCK_COUNTER_CLOCKWISE,
                            crate::i18n::tr("Недавние", "Recent"),
                            soundcloud::View::Recent,
                        ),
                    ] {
                        if m.item(icon, title) {
                            self.browse_soundcloud(view);
                            return Some(());
                        }
                    }
                    if !self.results.is_empty()
                        && m.item(
                            icon::MUSIC_NOTES_PLUS,
                            crate::i18n::tr("Сохранить показанные в MORA", "Save shown in MORA"),
                        )
                    {
                        self.lists.new_playlist(self.results.clone());
                        return Some(());
                    }
                    m.separator();
                    self.account_menu(m, kind)
                });
            } else if chip(
                ui,
                icon::SOUNDCLOUD_LOGO,
                crate::i18n::tr("Подключить SoundCloud", "Connect SoundCloud"),
                false,
            )
            .clicked()
            {
                self.open_sources();
            }
        }
    }
    pub(crate) fn start_wave(&mut self, index: usize) {
        self.start_wave_items(self.results.clone(), index);
    }

    pub(super) fn start_wave_items(&mut self, mut items: Vec<Track>, index: usize) {
        if index >= items.len() {
            return;
        }
        if self.choice.channel == Channel::Spotify
            && items
                .iter()
                .any(|t| !matches!(t.source, Source::Spotify(_)))
        {
            self.status = crate::i18n::tr("Обновите подборку Spotify", "Refresh Spotify picks").into();
            return;
        }
        let mut radio = radio::Session::new(self.choice.clone());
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
        ("breaks", crate::i18n::tr("Хип-хоп, рэп и трэп", "Hip-hop, rap & trap")),
        ("club", crate::i18n::tr("Клубная и электронная", "Club & electronic")),
        ("quiet", crate::i18n::tr("Спокойная и акустическая", "Calm & acoustic")),
        ("other", crate::i18n::tr("Другие жанры", "Other genres")),
        ("unknown", crate::i18n::tr("Жанр неизвестен", "Unknown genre")),
    ];
    let mut list = mix["djGenreRules"][id].as_array().cloned();
    let mut changed = false;
    let mut auto = list.is_none();
    if edit(&mut auto, crate::i18n::tr("Жанры автоматически", "Automatic genres")) {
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
