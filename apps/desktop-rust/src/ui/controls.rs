use super::*;
use crate::{
    library::Source,
    radio::Channel,
    wave::{Diversity, Mode, Mood},
};
use crate::{player::Edit, spotify::Repeat};
use mora_audio::plan::dj::STYLES;
use serde_json::{Value, json};

pub(super) enum Action {
    React(i8),
    SpotifySave(bool),
    SpotifyPlaylist,
    SpotifyOpen(String),
    SoundCloudArtist(String),
    SpotifyRemove,
    Enqueue(bool),
    Queue(Edit),
    AddPlaylist,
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
    let mut action = None;
    let mut item = |title: &str, cmd: Action| {
        if ui.button(title).clicked() {
            action = Some(cmd);
            ui.close_menu()
        }
    };
    item(
        if t.reaction > 0 {
            "Убрать из любимого"
        } else {
            "Нравится"
        },
        Action::React(if t.reaction > 0 { 0 } else { 1 }),
    );
    item(
        if t.reaction < 0 {
            "Снять дизлайк"
        } else {
            "Не нравится"
        },
        Action::React(if t.reaction < 0 { 0 } else { -1 }),
    );
    if p.can_edit() {
        if let Some(i) = index {
            if i > p.index + 1 {
                item("Следующим", Action::Queue(Edit::Move(i, p.index + 1)));
                item("Выше", Action::Queue(Edit::Move(i, i - 1)));
            }
            if i > p.index {
                if i + 1 < p.queue.len() {
                    item("Ниже", Action::Queue(Edit::Move(i, i + 1)));
                }
                item("Убрать из очереди", Action::Queue(Edit::Remove(i)));
            }
        } else {
            item("Следующим", Action::Enqueue(true));
        }
    }
    if p.external_queue().is_none() {
        item("В конец очереди", Action::Enqueue(false));
    } else if matches!(t.source, Source::Spotify(_)) {
        item("В очередь Spotify Connect", Action::Enqueue(false));
    }
    item("В медиатеку", Action::Save);
    item("В плейлист MORA", Action::AddPlaylist);
    if let Some(id) = &t.soundcloud_artist {
        item(
            "Открыть артиста SoundCloud",
            Action::SoundCloudArtist(id.clone()),
        );
    }
    if matches!(t.source, Source::Spotify(_)) {
        if p.spotify.is_some()
            && let Some(links) = &t.spotify_links
        {
            if let Some(artist) = &links.artist {
                item("Открыть артиста", Action::SpotifyOpen(artist.clone()));
            }
            if let Some(parent) = &links.parent {
                let label = if parent.starts_with("spotify:show:") {
                    "Открыть подкаст"
                } else {
                    "Открыть альбом"
                };
                item(label, Action::SpotifyOpen(parent.clone()));
            }
        }
        item("Сохранить в Spotify", Action::SpotifySave(true));
        item("В плейлист Spotify", Action::SpotifyPlaylist);
        item("Убрать из Spotify", Action::SpotifySave(false));
    }
    item("Радио по треку", Action::Station(false));
    if !t.artist.is_empty()
        && (t.yandex_artist.is_some() || !matches!(t.source, Source::Remote(Catalog::Yandex, _)))
    {
        item("Радио по артисту", Action::Station(true));
    }
    if let Some(url) = spotify::public_link(t)
        && ui.button("Скопировать ссылку Spotify").clicked()
    {
        ui.ctx().copy_text(url);
        ui.close_menu();
    }
    action
}
impl Mora {
    pub(super) fn apply_action(&mut self, t: Track, action: Action) {
        match action {
            Action::AddPlaylist => self.lists.new_playlist(vec![t]),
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
    pub(super) fn queue_menu(&mut self, ui: &mut Ui) {
        let p = &mut self.player;
        if !p.can_edit() {
            return;
        }
        ui.menu_button("Порядок", |ui| {
            if p.radio.as_ref().is_none_or(|r| r.starting())
                && !(p.streaming() && p.native().is_some_and(|n| n.connected()))
            {
                if ui.selectable_label(p.shuffled, "Вперемешку").clicked() {
                    p.shuffle();
                }
                for (value, label) in [
                    (Repeat::Off, "Без повтора"),
                    (Repeat::All, "Повторять очередь"),
                    (Repeat::One, "Повторять трек"),
                ] {
                    ui.radio_value(&mut p.repeat, value, label);
                }
                ui.separator();
            }
            if ui
                .add_enabled(
                    p.index + 1 < p.queue.len(),
                    Button::new("Очистить следующие"),
                )
                .clicked()
            {
                p.edit(Edit::Clear);
            }
            if ui
                .add_enabled(p.can_undo(), Button::new("Отменить последнее изменение"))
                .clicked()
            {
                p.edit(Edit::Undo);
            }
        });
    }

    fn account_menu(&mut self, ui: &mut Ui, kind: Catalog) {
        let (login, token) = match kind {
            Catalog::Yandex => (&mut self.ya_login, &mut self.store.accounts.yandex),
            Catalog::SoundCloud => (&mut self.sc_login, &mut self.store.accounts.soundcloud),
            Catalog::Subsonic => (&mut self.subsonic_login, &mut self.store.accounts.subsonic),
            Catalog::Jamendo => (&mut self.jamendo_login, &mut self.store.accounts.jamendo),
            _ => return,
        };
        let Some(secret) = token.as_ref() else { return };
        if login.busy() {
            ui.spinner();
            return;
        }
        let mut remember = login.saved;
        if ui
            .checkbox(&mut remember, "Запомнить вход на этом устройстве")
            .changed()
        {
            if remember {
                login.remember(secret)
            } else {
                login.forget()
            }
            return;
        }
        if ui.button("Выйти").clicked() {
            login.forget();
            *token = None;
            if kind == Catalog::Yandex {
                self.feedback.reset();
                self.tuning = Default::default();
                self.yandex_likes = None;
                if let Err(e) = self.yandex_sync.disconnect(&self.store) {
                    self.player.error = e.to_string();
                }
            }
            self.pending = None;
            self.sc_next = None;
            self.online_playlists.clear();
            self.results.clear();
            self.status.clear();
            let belongs = |t: &Track| matches!(t.source,Source::Remote(k,_) if k==kind);
            let p = &mut self.player;
            if p.current().is_some_and(belongs) {
                p.stop()
            } else {
                if p.queue.get(p.index + 1).is_some_and(belongs)
                    && let Some(local) = &mut p.local
                    && !local.transitioning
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
            }
            self.save_settings();
            ui.close_menu();
        }
    }

    pub(super) fn provider_controls(&mut self, ui: &mut Ui, kind: Catalog) {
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
            ui.menu_button(
                if connected {
                    "Аккаунт"
                } else {
                    "Подключить"
                },
                |ui| {
                    if connected {
                        self.account_menu(ui, kind);
                    } else if subsonic {
                        ui.label("Navidrome / Subsonic");
                        ui.add(
                            TextEdit::singleline(&mut self.server.url)
                                .hint_text("https://music.example.org"),
                        );
                        ui.add(
                            TextEdit::singleline(&mut self.server.username)
                                .hint_text("Пользователь"),
                        );
                        ui.add(
                            TextEdit::singleline(&mut self.server.password)
                                .hint_text("Пароль")
                                .password(true),
                        );
                        if self
                            .server
                            .url
                            .trim()
                            .to_ascii_lowercase()
                            .starts_with("http:")
                        {
                            ui.label("HTTP без шифрования. Используйте доверенную сеть.");
                        }
                        if ui.button("Войти").clicked() {
                            match self.server.encode() {
                                Ok(credentials) => {
                                    self.store.accounts.subsonic = Some(credentials);
                                    self.server = Default::default();
                                    ui.close_menu();
                                    self.request()
                                }
                                Err(e) => self.status = e.to_string(),
                            }
                        }
                    } else {
                        ui.hyperlink_to(
                            "Получить Client ID Jamendo",
                            "https://devportal.jamendo.com/",
                        );
                        ui.add(TextEdit::singleline(&mut self.jamendo_key).password(true));
                        if ui
                            .add_enabled(!self.jamendo_key.trim().is_empty(), Button::new("Войти"))
                            .clicked()
                        {
                            self.store.accounts.jamendo = Some(self.jamendo_key.trim().to_owned());
                            self.jamendo_key.clear();
                            ui.close_menu();
                            self.request();
                        }
                    }
                },
            );
            if connected
                && ui
                    .button(if subsonic {
                        "Случайные треки"
                    } else {
                        "Популярное"
                    })
                    .clicked()
            {
                self.query.clear();
                self.request()
            }
        }
        if kind == Catalog::Audius
            && ui
                .button("В тренде")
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
                if ui.button("Любимые").clicked() {
                    self.query.clear();
                    self.request()
                }
                ui.menu_button("Яндекс", |ui| {
                    if self.yandex_likes.is_some() {
                        if self.pending.is_some() {
                            if ui.button("Остановить загрузку").clicked() {
                                self.pending = None;
                                self.status = format!("Загружено треков · {}", self.results.len());
                                ui.close_menu();
                            }
                        } else if ui.button("Импортировать любимые в MORA")
                            .on_hover_text("Загрузить весь список и поставить лайки только в MORA. Локальные дизлайки сохранятся.")
                            .clicked() {
                            self.load_yandex_likes(true);
                            ui.close_menu();
                        }
                    }
                    if ui.button("Мои плейлисты").clicked() {
                        self.yandex_library();
                        ui.close_menu();
                    }
                    if !self.results.is_empty() && ui.button("Сохранить показанные в MORA").clicked()
                    {
                        self.lists.new_playlist(self.results.clone());
                        ui.close_menu();
                    }
                    if ui
                        .checkbox(
                            &mut self.feedback.enabled,
                            "Передавать историю и реакции волны",
                        )
                        .changed()
                    {
                        self.feedback.reset();
                        self.save_settings();
                    }
                    let mut options = self.yandex_sync.options();
                    ui.checkbox(&mut options.likes, "Синхронизировать лайки с Яндексом");
                    ui.checkbox(
                        &mut options.dislikes,
                        "Синхронизировать дизлайки с Яндексом",
                    );
                    if options != self.yandex_sync.options()
                        && let Err(e) = self.yandex_sync.configure(&self.store, options)
                    {
                        self.player.error = e.to_string()
                    }
                    if let Some(status) = self.yandex_sync.status() {
                        ui.weak(status);
                        if ui.button("Повторить сейчас").clicked() {
                            self.yandex_sync.retry();
                        }
                    }
                    self.account_menu(ui, kind)
                });
            } else if let Some((link, code)) = &self.yandex_code {
                ui.hyperlink_to("Открыть Яндекс", link);
                ui.label("Введите код");
                ui.add(Label::new(RichText::new(code).monospace().color(MINT)).selectable(true));
            } else if ui
                .add_enabled(self.yandex_login.is_none(), Button::new("Войти в Яндекс"))
                .clicked()
            {
                self.yandex_login()
            }
        }
        if kind == Catalog::SoundCloud {
            if self.sc_login.busy() {
                ui.spinner();
                return;
            }
            ui.menu_button("Аккаунт", |ui| {
                if self.store.accounts.soundcloud.is_some() {
                    for (title, view) in [
                        ("Любимые треки", soundcloud::View::Likes),
                        ("Мои плейлисты", soundcloud::View::Playlists),
                        ("Недавние", soundcloud::View::Recent),
                    ] {
                        if ui.button(title).clicked() {
                            self.browse_soundcloud(view);
                            ui.close_menu();
                        }
                    }
                    if !self.results.is_empty()
                        && ui.button("Сохранить показанные в MORA").clicked()
                    {
                        self.lists.new_playlist(self.results.clone());
                        ui.close_menu();
                    }
                    ui.separator();
                    self.account_menu(ui, kind)
                } else {
                    ui.label("Токен OAuth SoundCloud");
                    ui.add(TextEdit::singleline(&mut self.soundcloud_token).password(true));
                    if ui
                        .add_enabled(
                            !self.soundcloud_token.trim().is_empty(),
                            Button::new("Подключить"),
                        )
                        .clicked()
                    {
                        self.store.accounts.soundcloud = Some(
                            self.soundcloud_token
                                .trim()
                                .trim_start_matches("OAuth ")
                                .to_owned(),
                        );
                        self.soundcloud_token.clear();
                        ui.close_menu();
                        self.request()
                    }
                }
            });
        }
    }
    pub(super) fn wave_controls(&mut self, ui: &mut Ui) {
        let mut changed = false;
        ui.horizontal_wrapped(|ui| {
            ui.menu_button(self.choice.channel.name(), |ui| {
                for source in [
                    Channel::Own,
                    Channel::Yandex,
                    Channel::Online,
                    Channel::Spotify,
                ] {
                    if ui
                        .selectable_value(&mut self.choice.channel, source, source.name())
                        .changed()
                    {
                        self.choice.seed = None;
                        self.choice.focus = None;
                        changed = true;
                        ui.close_menu();
                    }
                }
            });
            if self.choice.channel == Channel::Yandex && self.store.accounts.yandex.is_none() {
                self.provider_controls(ui, Catalog::Yandex)
            }
            if self.choice.channel == Channel::Spotify
                && self.player.spotify.is_none()
                && ui.button("Войти в Spotify").clicked()
            {
                self.navigate(Page::Spotify)
            }
            ui.menu_button("Настроить волну", |ui| {
                if self.choice.channel == Channel::Yandex {
                    if self.tuning.loading() {
                        ui.label("Получаем настройки…");
                    } else if let Some(error) = &self.tuning.error {
                        ui.label(error);
                        if ui.button("Повторить").clicked() {
                            self.tuning.fetch(&self.store.accounts);
                        }
                    } else if self.tuning.groups.is_empty() {
                        ui.label("Яндекс не вернул настройки");
                    }
                    let seeds = &mut self.wave_settings.yandex_seeds;
                    let mut refresh = false;
                    for group in &self.tuning.groups {
                        ui.menu_button(&group.name, |ui| {
                            let mut selected = group
                                .choices
                                .iter()
                                .find(|(k, _)| seeds.contains(k))
                                .map_or("", |(k, _)| k.as_str());
                            let mut clicked =
                                ui.radio_value(&mut selected, "", "По умолчанию").changed();
                            for (seed, label) in &group.choices {
                                clicked |= ui
                                    .radio_value(&mut selected, seed.as_str(), label)
                                    .changed();
                            }
                            if clicked {
                                group.select(seeds, selected);
                                refresh = true;
                            }
                        });
                    }
                    if refresh {
                        self.change_yandex_filter();
                        changed = true;
                    }
                    return;
                }
                let s = &mut self.wave_settings;
                ui.label("Настроение");
                for (value, name) in [
                    (Mood::Calm, "Спокойное"),
                    (Mood::Normal, "Обычное"),
                    (Mood::Energetic, "Энергичное"),
                ] {
                    changed |= ui.radio_value(&mut s.mood, value, name).changed();
                }
                ui.separator();
                ui.label("Разнообразие");
                for (value, name) in [
                    (Diversity::Familiar, "Знакомое"),
                    (Diversity::Balanced, "Баланс"),
                    (Diversity::Discover, "Открытия"),
                ] {
                    changed |= ui.radio_value(&mut s.diversity, value, name).changed();
                }
                ui.separator();
                changed |= ui
                    .radio_value(&mut s.mode, Mode::Normal, "Обычная подборка")
                    .changed();
                changed |= ui
                    .radio_value(&mut s.mode, Mode::Mix, "Подбирать под AutoMix")
                    .changed();
                changed |= ui
                    .checkbox(&mut s.continue_radio, "Радио после очереди")
                    .on_hover_text("Поиск по названию и исполнителю дослушанных треков. Если сеть недоступна, продолжит локальная волна.")
                    .changed();
            });
            self.mix_menu(ui);
            if ui.button("Обновить подборку").clicked() {
                self.preview()
            }
            if ui
                .add_enabled(!self.results.is_empty(), Button::new("Слушать"))
                .clicked()
            {
                self.start_wave(0)
            }
        });
        if changed {
            self.save_settings();
            self.preview()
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

    pub(super) fn mix_menu(&mut self, ui: &mut Ui) {
        let mut changed = false;
        let mix = &mut self.player.mix;
        ui.menu_button("AutoMix", |ui| {
            changed |= toggle(ui, &mut mix["enabled"], "AutoMix");
            changed |= toggle(ui, &mut mix["crossfadeEnabled"], "Кроссфейд без AutoMix");
            changed |= toggle(ui, &mut mix["mixOnNext"], "Переход по кнопке «Далее»");
            changed |= toggle(ui, &mut mix["respectAlbums"], "Без пауз внутри альбома");
            changed |= ui
                .checkbox(
                    &mut self.scan.power.only_idle,
                    "Фоновый анализ только в простое",
                )
                .on_hover_text(
                    "После двух минут простоя. Текущий и следующий треки готовятся сразу.",
                )
                .changed();
            ui.menu_button("Стиль", |ui| {
                for (k, name) in [
                    ("auto", "Авто"),
                    ("smooth", "Плавный"),
                    ("tight", "Короткий"),
                ] {
                    changed |= ui.radio_value(&mut mix["style"], json!(k), name).changed();
                }
                ui.separator();
                for (k, name) in [
                    ("balanced", "Баланс"),
                    ("chill", "Спокойный"),
                    ("club", "Клубный"),
                    ("chaos", "Хаос"),
                ] {
                    changed |= ui
                        .radio_value(&mut mix["djProfile"], json!(k), name)
                        .changed();
                }
            });
            ui.menu_button("DJ Lab", |ui| {
                for (group, title) in [("upgraded", "Клубные"), ("new", "Эффекты")] {
                    ui.menu_button(title, |ui| {
                        for &(id, category, name, hint) in STYLES {
                            if category != group {
                                continue;
                            }
                            ui.menu_button(name, |ui| {
                                let mut disabled = mix["disabledDjStyles"]
                                    .as_array()
                                    .cloned()
                                    .unwrap_or_default();
                                let mut enabled = !disabled.iter().any(|v| v == id);
                                if ui.checkbox(&mut enabled, "Включён").changed() {
                                    if enabled {
                                        disabled.retain(|v| v != id)
                                    } else {
                                        disabled.push(json!(id));
                                    }
                                    mix["disabledDjStyles"] = json!(disabled);
                                    changed = true;
                                }
                                ui.add_enabled_ui(enabled, |ui| {
                                    if let Some(session) =
                                        self.player.local.as_mut().filter(|s| !s.transitioning)
                                    {
                                        let picked = session.preferred_style == Some(id);
                                        if ui
                                            .selectable_label(picked, "На следующий переход")
                                            .clicked()
                                        {
                                            session.preferred_style = (!picked).then_some(id);
                                            changed = true;
                                        }
                                    }
                                    changed |= genre_rules(ui, mix, id);
                                });
                            })
                            .response
                            .on_hover_text(hint);
                        }
                    });
                }
            });
            if let Some((id, plan)) = &self.player.last_transition {
                ui.menu_button("Оценить последний переход", |ui| {
                    let style = STYLES
                        .iter()
                        .find(|s| plan["debug"]["djLab"]["style"] == s.0);
                    if let Some(name) = style.map(|s| s.2).or_else(|| plan["method"].as_str()) {
                        ui.label(name);
                    }
                    let mut rate =
                        |ui: &mut Ui, title: &str, rating: Option<&str>, reason: Option<&str>| {
                            if ui.button(title).clicked() {
                                if let Err(e) = self.store.rate(*id, rating, reason) {
                                    self.player.error = e.to_string()
                                } else {
                                    changed = true;
                                }
                                ui.close_menu()
                            }
                        };
                    rate(ui, "Понравился", Some("good"), None);
                    rate(ui, "Не понравился", Some("bad"), None);
                    for reason in store::REASONS {
                        rate(ui, reason, Some("bad"), Some(reason));
                    }
                    rate(ui, "Снять оценку", None, None);
                });
            }
            ui.menu_button("Сведение", |ui| {
                changed |= number(ui, &mut mix["maxBlendSeconds"], 1..=60, "Перекрытие, с");
                changed |= number(ui, &mut mix["maxStretchPercent"], 0..=20, "Темп, %");
                changed |= number(ui, &mut mix["fallbackSeconds"], 0..=16, "Кроссфейд, с");
                let mut normalize = !mix["loudnessTarget"].is_null();
                if ui
                    .checkbox(&mut normalize, "Нормализация громкости")
                    .changed()
                {
                    mix["loudnessTarget"] = if normalize { json!(-16) } else { Value::Null };
                    changed = true;
                }
                if normalize {
                    changed |= number(ui, &mut mix["loudnessTarget"], -24..=-8, "LUFS")
                }
                for (key, name) in [
                    ("eqHandoff", "Передача частот"),
                    ("loopBridges", "Петли в аутро"),
                    ("masterTempo", "Сохранять тональность"),
                    ("djPhrasing", "Фразировка DJ"),
                ] {
                    changed |= toggle(ui, &mut mix[key], name);
                }
                changed |= ui
                    .radio_value(&mut mix["entryMode"], json!("preserve"), "Сохранять начало")
                    .changed();
                changed |= ui
                    .radio_value(&mut mix["entryMode"], json!("smart"), "Умный вход")
                    .changed();
                changed |= number(ui, &mut mix["maxEntrySkipSeconds"], 0..=90, "Пропуск, с");
            });
        });
        if changed {
            self.player.update_mix();
            self.save_settings()
        }
    }
}
fn toggle(ui: &mut Ui, value: &mut Value, name: &str) -> bool {
    let mut v = value.as_bool().unwrap_or_default();
    if ui.checkbox(&mut v, name).changed() {
        *value = json!(v);
        return true;
    }
    false
}
fn number(
    ui: &mut Ui,
    value: &mut Value,
    range: std::ops::RangeInclusive<i32>,
    name: &str,
) -> bool {
    let mut v = value.as_f64().unwrap_or_default().round() as i32;
    if ui.add(Slider::new(&mut v, range).text(name)).changed() {
        *value = json!(v);
        return true;
    }
    false
}

fn genre_rules(ui: &mut Ui, mix: &mut Value, id: &str) -> bool {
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
    if ui.checkbox(&mut auto, "Жанры автоматически").changed() {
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
            if ui.checkbox(&mut active, name).changed() {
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
