use super::*;
use crate::radio::{Channel, Session};
use std::collections::HashSet;
mod featured;
mod providers;
mod rail;
mod recommendations;
mod discovery;

fn channel_name(channel: Channel) -> &'static str {
    match channel {
        Channel::Own => crate::i18n::tr("Моя коллекция", "My Collection"),
        Channel::Yandex => crate::i18n::tr("Яндекс Музыка", "Yandex Music"),
        _ => channel.name(),
    }
}

fn greeting() -> &'static str {
    let now =
        ::time::OffsetDateTime::now_local().unwrap_or_else(|_| ::time::OffsetDateTime::now_utc());
    match now.hour() {
        0..=4 => crate::i18n::tr("Доброй ночи", "Good night"),
        5..=11 => crate::i18n::tr("Доброе утро", "Good morning"),
        12..=17 => crate::i18n::tr("Добрый день", "Good afternoon"),
        _ => crate::i18n::tr("Добрый вечер", "Good evening"),
    }
}

pub(super) fn count_text(n: usize) -> String {
    if crate::i18n::locale() == crate::i18n::Locale::En {
        let noun = if n == 1 { "track" } else { "tracks" };
        return format!("{n} {noun}");
    }
    let noun = match (n % 100, n % 10) {
        (11..=14, _) => "треков",
        (_, 1) => "трек",
        (_, 2..=4) => "трека",
        _ => "треков",
    };
    format!("{n} {noun}")
}

pub(super) fn section(ui: &mut Ui, name: &str, link: &str) -> bool {
    let colors = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 26.);
    let compact = r.width() < 235.;
    bold(
        ui,
        r.left_center(),
        name,
        16.,
        colors.primary,
        r.width()
            - if link.is_empty() {
                0.
            } else if compact {
                24.
            } else {
                110.
            },
    );
    if link.is_empty() {
        return false;
    }
    if compact {
        let response = hit(
            ui,
            rect(r.right_top() - vec2(24., 0.), 24., 26.),
            ("show_all", name),
            link,
        );
        glyph(
            ui,
            r.right_center() - vec2(9., 0.),
            icon::ARROW_UP_RIGHT,
            15.,
            blend(colors.muted, colors.primary, motion::hover(&response)),
        );
        return response.clicked();
    }
    let font = font("medium", 13.);
    let w = ui
        .painter()
        .layout_no_wrap(link.to_owned(), font.clone(), colors.text)
        .size()
        .x
        + 2.;
    let right = rect(r.right_top() - vec2(w, 0.), w, r.height());
    let resp = hit(ui, right, ("show_all", name), "");
    line(
        ui,
        right.left_center(),
        link,
        font,
        blend(colors.muted, colors.primary, motion::hover(&resp)),
        w,
    );
    resp.clicked()
}

#[derive(Default)]
pub(super) struct Home {
    youtube: discovery::Music,
    recent: Vec<Track>,
    liked: Vec<Track>,
    forgotten: Vec<Track>,
    albums: Vec<Track>,
    mix: Vec<Track>,
    channel: Channel,
    connected: bool,
    pending: Option<mpsc::Receiver<Reply>>,
    personal: Option<mpsc::Receiver<(spotify::Personal, Vec<Track>)>>,
    service_error: Option<String>,
    discovery_task: Option<providers::Task>,
    recommendation_task: Option<providers::Task>,
    failed: bool,
    loaded: bool,
    newest: Vec<Track>,
    top: Vec<Track>,
    ya_releases: Vec<crate::catalog::yandex::catalogue::Card>,
    ya_chart: Vec<Track>,
    ya_discovery_pending: Option<mpsc::Receiver<Result<crate::catalog::yandex::catalogue::Discovery, String>>>,
    ya_discovery_loaded: bool,
    ya_discovery_failed: bool,
    ya_chart_expanded: bool,
    total: usize,
    likes: usize,
}
impl Home {
    fn new(app: &Mora, keep_mix: bool) -> Self {
        let mut home = Self {
            channel: app.choice.channel,
            connected: app.home_connected(),
            ..Default::default()
        };
        let mut albums = HashSet::new();
        let mut played = Vec::new();
        let mut chart = Vec::new();
        let mut newest = Vec::new();
        for t in app
            .tracks
            .iter()
            .filter(|t| t.collected() && !app.shell.hidden.contains(&t.id))
        {
            // Spotify shelves are filled by the active Web API account below.
            if home.channel == Channel::Spotify || !app.featured_source(t) {
                continue;
            }
            home.total += 1;
            if t.reaction > 0 {
                home.likes += 1;
                if home.liked.len() < 16 {
                    home.liked.push(t.clone());
                }
            }
            if t.available {
                if !t.unsaved && t.reaction >= 0 {
                    if t.year.is_some_and(|year| year > 0) {
                        newest.push(t);
                    }
                    if t.plays > 0 {
                        chart.push(t);
                    }
                }
                if t.last_played > 0 {
                    played.push(t);
                }
                if home.recent.len() < 16 {
                    home.recent.push(t.clone());
                }
            }
            if home.albums.len() < 16 && !t.album.is_empty() && albums.insert(album_key(t)) {
                home.albums.push(t.clone());
            }
        }
        chart.sort_by_key(|t| std::cmp::Reverse(t.plays));
        home.top = chart.into_iter().take(20).cloned().collect();
        newest.sort_by_key(|t| std::cmp::Reverse((t.year, t.added_at)));
        home.newest = newest.into_iter().take(16).cloned().collect();
        played.sort_by_key(|t| std::cmp::Reverse(t.last_played));
        if !played.is_empty() {
            home.recent = played.iter().take(16).map(|t| (*t).clone()).collect();
        }
        let before = store::now() - 3 * 86400000;
        home.forgotten = played
            .into_iter()
            .rev()
            .filter(|t| t.plays > 0 && t.last_played < before)
            .take(16)
            .cloned()
            .collect();
        if !keep_mix && home.total != 0 && app.choice.channel == Channel::Own {
            home.mix = app.local_wave(&[], false);
            let mut ids = HashSet::new();
            home.mix
                .retain(|t| !app.shell.hidden.contains(&t.id) && ids.insert(t.id.clone()));
        }
        home
    }
}

pub(super) fn album_artist(t: &Track) -> &str {
    if !t.album_artist.is_empty() {
        &t.album_artist
    } else {
        motion::artist_names(&t.artist)
            .into_iter()
            .next()
            .unwrap_or(&t.artist)
    }
}

fn album_key(t: &Track) -> String {
    if let crate::library::Source::Remote(Catalog::Yandex, id) = &t.source
        && let Some((_, album_id)) = id.split_once(':')
        && !album_id.is_empty()
    {
        return format!("ya:{album_id}");
    }
    format!(
        "{}|{}",
        album_artist(t).to_lowercase(),
        t.album.to_lowercase()
    )
}

fn blocks(place: &appearance::Placement) -> Vec<&str> {
    let defaults = appearance::Area::Home.blocks();
    let mut keys = vec![];
    for key in place
        .order
        .iter()
        .map(String::as_str)
        .chain(defaults.iter().map(|(key, _)| *key))
    {
        if (defaults.iter().any(|(k, _)| *k == key) || key.starts_with("custom-"))
            && place.visible(key)
            && !keys.contains(&key)
        {
            keys.push(key);
        }
    }
    keys
}

impl Mora {
    fn refresh_home(&mut self) {
        let stamp = (
            self.tracks.revision(),
            self.history.len(),
            self.history.first().map_or(0, |p| p.at),
        );
        if self.shell.home_stamp != Some(stamp)
            || self.shell.home.channel != self.choice.channel
            || self.shell.home.connected != self.home_connected()
        {
            // A new history entry updates Recent and Top, but must not start
            // another station or replace the recommendations under the pointer.
            let same_channel = self.shell.home_stamp.is_some()
                && self.shell.home.channel == self.choice.channel
                && self.shell.home.connected == self.home_connected();
            let keep_mix = same_channel
                && (!self.shell.home.mix.is_empty() || self.shell.home.pending.is_some());
            let mut next = Home::new(self, keep_mix);
            if next.channel == Channel::Online && self.shell.home.channel == Channel::Online {
                next.youtube = std::mem::take(&mut self.shell.home.youtube);
            }
            if same_channel {
                let old = &mut self.shell.home;
                next.discovery_task = old.discovery_task.take();
                next.recommendation_task = old.recommendation_task.take();
                if next.channel == Channel::Spotify {
                    next.personal = old.personal.take();
                    next.service_error = old.service_error.take();
                    next.recent = std::mem::take(&mut old.recent);
                    next.liked = std::mem::take(&mut old.liked);
                    next.top = std::mem::take(&mut old.top);
                    next.loaded = old.loaded;
                }
                if keep_mix {
                    next.mix = std::mem::take(&mut old.mix);
                    next.pending = old.pending.take();
                    next.loaded = old.loaded;
                }
                next.ya_releases = std::mem::take(&mut old.ya_releases);
                next.ya_chart = std::mem::take(&mut old.ya_chart);
                next.ya_discovery_pending = old.ya_discovery_pending.take();
                next.ya_discovery_loaded = old.ya_discovery_loaded;
                next.ya_discovery_failed = old.ya_discovery_failed;
                next.ya_chart_expanded = old.ya_chart_expanded;
            }
            self.shell.home = next;
            self.shell.home_stamp = Some(stamp);
        }
    }

    pub(super) fn home(&mut self, ui: &mut Ui) {
        self.refresh_home();
        ui.spacing_mut().item_spacing.y = 0.;
        self.spotify_home(ui.ctx());
        let place = self.shell.appearance.home.clone();
        let keys = blocks(&place);
        let after = if keys.contains(&"waveShortcut") { "waveShortcut" } else if keys.contains(&"featured") { "featured" } else { "greeting" };
        let mut discover = self.choice.channel == Channel::Online;
        let area = appearance::Area::Home;
        appearance::mark_grid(ui, area, ui.cursor().min.x, ui.available_width(), 12.);
        if self.shell.appearance.frames.contains_key(&area) {
            let grid = self.shell.appearance.grid(area, keys);
            let w = ui.available_width();
            let step = (w + 12.) / 12.;
            for group in grid.chunk_by(|a, b| a.1.row == b.1.row) {
                let origin = ui.cursor().min;
                let mut height = 0_f32;
                for &(key, frame) in group {
                    let x = step * (frame.column.unwrap() - 1) as f32;
                    let width = step * frame.span.unwrap() as f32 - 12.;
                    let start = origin + vec2(x, 0.);
                    let bounds = rect(start, width, frame.size(f32::INFINITY));
                    let mut cell = ui.new_child(UiBuilder::new().id_salt(key).max_rect(bounds));
                    cell.shrink_clip_rect(bounds);
                    if key == "waveShortcut"
                        && group.iter().any(|(k, _)| *k == "featured")
                        && (self.player.current().is_some() || !self.shell.home.recent.is_empty())
                    {
                        cell.add_space(34.);
                    }
                    self.home_block(&mut cell, key);
                    if self.page != Page::Home {
                        return;
                    }
                    let intrinsic = cell.min_rect().height();
                    if intrinsic > 0. {
                        let h = frame.size(intrinsic);
                        height = height.max(h);
                        appearance::mark(ui, area, key, rect(start, width, h));
                    }
                }
                ui.add_space(height);
                if discover && group.iter().any(|(key, _)| *key == after) {
                    self.music_shelves(ui);
                    discover = false;
                    if self.page != Page::Home {return;}
                }
            }
        } else {
            let mut keys = keys.into_iter().peekable();
            while let Some(key) = keys.next() {
                let mut anchor = key == after;
                if matches!(
                    (key, keys.peek().copied()),
                    ("featured", Some("waveShortcut")) | ("waveShortcut", Some("featured"))
                ) {
                    keys.next();
                    anchor = true;
                    self.featured(ui, key == "featured", true);
                } else {
                    let start = ui.cursor().min;
                    let w = ui.available_width();
                    self.home_block(ui, key);
                    appearance::mark(
                        ui,
                        area,
                        key,
                        Rect::from_min_max(start, ui.cursor().min + vec2(w, 0.)),
                    );
                }
                if discover && anchor && self.page == Page::Home {
                    self.music_shelves(ui);
                    discover = false;
                }
                if self.page != Page::Home {
                    return;
                }
            }
        }
        if discover { self.music_shelves(ui); }
        if !place.visible("forYou") { self.home_messages(ui); }
        if self.choice.channel == Channel::Own {
            self.home_rail(ui, Shelf::Newest);
            self.home_rail(ui, Shelf::Top);
        } else if self.choice.channel == Channel::Spotify && self.shell.home.connected {
            self.home_rail(ui, Shelf::Top);
        } else if self.choice.channel == Channel::Yandex && self.shell.home.connected {
            self.home_yandex_discovery(ui.ctx());
            self.home_yandex_releases(ui);
            self.home_yandex_chart(ui);
        }
        self.widgets(ui, "home");
    }

    fn home_block(&mut self, ui: &mut Ui, key: &str) {
        let w = ui.available_width();
        let c = palette(ui.ctx());
        if self.choice.channel != Channel::Own
            && matches!(key, "import" | "shortcuts" | "playlists")
        {
            return;
        }
        match key {
            "greeting" => {
                let size = (w * 0.03).clamp(24., 32.);
                let heading = row(ui, w, 42. + size * 1.14);
                let mut job = text::LayoutJob::simple_singleline(
                    greeting().into(),
                    font("medium", 13.),
                    c.text,
                );
                job.sections[0].format.extra_letter_spacing = 0.52;
                let g = ui.painter().layout_job(job);
                ui.painter()
                    .galley(heading.min + vec2(0., 12. - g.size().y * 0.5), g, c.text);
                bold(
                    ui,
                    heading.min + vec2(0., 25. + size * 0.57),
                    crate::i18n::tr("Главная", "Home"),
                    size,
                    c.primary,
                    w,
                );
            }
            "featured" | "waveShortcut" => {
                self.featured(ui, key == "featured", false);
            }
            "recent" => self.home_rail(ui, Shelf::Recent),
            "forYou" => self.for_you(ui),
            "shortcuts" if self.shell.home.total > 0 => self.home_shortcuts(ui),
            "liked" => self.home_rail(ui, Shelf::Liked),
            "playlists" => self.home_rail(ui, Shelf::Playlists),
            "albums" => self.home_rail(ui, Shelf::Album),
            "forgotten" => self.home_rail(ui, Shelf::Forgotten),
            "import" => self.home_import(ui),
            _ => {
                if let Some(block) = self.shell.appearance.custom(key) {
                    ui.add_space(18.);
                    let r = row(ui, w, block.height(ui, w));
                    block.draw(ui, r);
                    ui.add_space(18.);
                }
            }
        }
    }
    fn home_import(&mut self, ui: &mut Ui) {
        let empty = self.shell.home.total == 0;
        ui.add_space(if empty { 22. } else { 25. });
        if !empty {
            section(ui, crate::i18n::tr("Добавить ещё", "Add more"), "");
            ui.add_space(8.);
        }
        self.import_actions(ui, empty);
    }

    pub(in crate::ui) fn import_actions(&mut self, ui: &mut Ui, empty: bool) {
        let c = palette(ui.ctx());
        let height = if empty { 42. } else { 34. };
        let pad = if empty {
            (ui.available_width() * 0.02).clamp(14., 24.).round() + 1.
        } else {
            0.
        };
        let width = (ui.available_width() - 2. * pad).max(1.);
        let text = ui.painter().layout(
            crate::i18n::tr(
                "Перетащите сюда аудиофайлы или добавьте папку, чтобы слушать свою коллекцию и сводить треки с AutoMix.",
                "Drag audio files here or add a folder to listen to your collection and mix tracks with AutoMix.",
            )
            .into(),
            FontId::proportional(14.),
            c.text,
            width.min(510.),
        );
        let y = if empty {
            125_f32.max(84. + text.size().y)
        } else {
            0.
        };
        let controls = [
            (
                icon::UPLOAD_SIMPLE,
                crate::i18n::tr("Выбрать файлы", "Choose files"),
                if empty { 178. } else { 156. },
            ),
            (
                icon::FOLDER_OPEN,
                crate::i18n::tr("Папку", "Folder"),
                if empty { 112. } else { 95. },
            ),
            (
                icon::HARD_DRIVES,
                crate::i18n::tr("Папка на диске", "Folder on disk"),
                if empty { 178. } else { 156. },
            ),
        ];
        let mut pos = vec2(0., y);
        let buttons = controls.map(|(icon, name, w)| {
            if pos.x > 0. && pos.x + w > width {
                pos.x = 0.;
                pos.y += height + 10.;
            }
            let start = pos;
            pos.x += w + 10.;
            (icon, name, start, w)
        });
        let r = row(ui, ui.available_width(), 2. * pad + pos.y + height);
        let p = r.min + Vec2::splat(pad);
        if empty {
            ui.painter().rect(
                r,
                12,
                c.card,
                Stroke::new(1_f32, c.line),
                StrokeKind::Inside,
            );
            bold(
                ui,
                p + vec2(0., 12.),
                crate::i18n::tr("Добавьте свою музыку", "Add your music"),
                18.,
                c.primary,
                width,
            );
            ui.painter().galley(p + vec2(0., 46.), text, c.text);
        }
        for (i, (icon, name, offset, w)) in buttons.into_iter().enumerate() {
            if solid_button(
                ui,
                rect(p + offset, w.min(width), height),
                name,
                icon,
                name,
                i == 0,
                true,
            ) {
                if i < 2 {
                    self.choose_music(ui.ctx(), i == 1);
                } else if self.picker.is_none() {
                    let (tx, rx) = mpsc::channel();
                    self.picker = Some(rx);
                    let ctx = ui.ctx().clone();
                    tokio::spawn(async move {
                        let folder = rfd::AsyncFileDialog::new()
                            .set_title(crate::i18n::tr("Папка на диске", "Local folder"))
                            .pick_folder()
                            .await;
                        let _ = tx.send(folder.into_iter().map(|f| f.path().to_owned()).collect());
                        ctx.request_repaint();
                    });
                }
            }
        }
    }
}

#[derive(PartialEq, Clone, Copy)]
enum Shelf {
    Recent,
    Album,
    Liked,
    Playlists,
    Forgotten,
    Newest,
    Top,
}

#[test]
fn home_refreshes_after_a_same_size_library_change() {
    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    m.choice.channel = Channel::Own;
    let mut t = Catalog::Music.track("abcdefghijk", "A").unwrap();
    t.unsaved = false;
    t.reaction = 1;
    m.tracks.push(t);
    m.refresh_home();
    assert_eq!(m.shell.home.liked[0].title, "A");
    m.tracks[0].title = "Renamed".into();
    m.refresh_home();
    assert_eq!(m.shell.home.liked[0].title, "Renamed");
}

#[test]
fn history_refresh_preserves_for_you_and_an_inflight_station() {
    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    m.choice.channel = Channel::Yandex;
    m.refresh_home();
    let (tx, rx) = mpsc::channel();
    m.shell.home.pending = Some(rx);
    m.shell.home_stamp = Some((0, 1, 42));
    m.refresh_home();
    assert!(tx.send(Reply::Results(Ok(vec![]))).is_ok());
    m.shell.home.pending = None;
    m.shell.home.loaded = true;
    m.shell.home.mix = vec![
        Catalog::Yandex.track("4:2", "A").unwrap(),
        Catalog::Yandex.track("3:2", "B").unwrap(),
    ];
    m.shell.home_stamp = Some((0, 2, 55));
    m.refresh_home();
    assert!(m.shell.home.loaded);
    assert_eq!(
        m.shell
            .home
            .mix
            .iter()
            .map(|t| t.title.as_str())
            .collect::<Vec<_>>(),
        ["A", "B"]
    );
    m.choice.channel = Channel::Own;
    m.refresh_home();
    assert!(m.shell.home.mix.is_empty());
}

#[test]
fn home_blocks_obey_visibility_and_position_and_fill_missing_defaults() {
    let mut place = appearance::Placement::default();
    assert_eq!(
        &blocks(&place)[..3],
        &["greeting", "featured", "waveShortcut"]
    );
    place.order = vec!["recent".into(), "liked".into(), "recent".into()];
    place.hidden = vec!["greeting".into()];
    place.hidden_items = vec!["forYou".into()];
    let order = blocks(&place);
    assert_eq!(
        &order[..4],
        &["recent", "liked", "featured", "waveShortcut"]
    );
    assert!(!order.contains(&"greeting") && !order.contains(&"forYou"));
}

#[test]
fn home_albums_collapse_featured_artists_and_same_yandex_album_id() {
    let make = |id: &str, artist: &str, album: &str| {
        let mut t = Track::new(
            id.into(),
            crate::library::Source::File(format!("{id}.flac").into()),
            id.into(),
        );
        t.artist = artist.into();
        t.album = album.into();
        t
    };
    let mut y1 = Catalog::Yandex.track("10:777", "T1").unwrap();
    y1.artist = "Кореш".into();
    y1.album = "Чореш".into();
    let mut y2 = Catalog::Yandex.track("11:777", "T2").unwrap();
    y2.artist = "Другой, Кореш".into();
    y2.album = "Чореш".into();

    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    *m.tracks = vec![
        make("1", "Кореш", "Чореш"),
        make("2", "Кореш, PLOHOYPAREN", "Чореш"),
        make("3", "Кореш, nkeeei, uniqe", "Чореш"),
        y1,
        y2,
    ];
    let home = Home::new(&m, false);
    assert_eq!(home.albums.len(), 2);
}

#[test]
fn browsing_other_services_keeps_online_wave_and_home_shelves_scoped() {
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    app.store.accounts.yandex = Some("fixture".into());
    app.select_source(Channel::Online);
    let mut ya = Catalog::Yandex.track("4:2", "Yandex").unwrap();
    let mut yt = Catalog::Music.track("abcdefghijk", "YouTube").unwrap();
    ya.reaction = 1;
    yt.reaction = 1;
    *app.tracks = vec![ya.clone(), yt.clone()];
    app.switch_page(Page::Online(Catalog::Yandex));
    app.switch_page(Page::Home);
    assert_eq!(app.choice.channel, Channel::Online);
    app.play_station(ya, false);
    app.save_settings();
    assert_eq!(app.store.settings().unwrap()["waveSource"], "online");
    app.refresh_home();
    assert_eq!(app.shell.home.total, 1);
    assert_eq!(app.shell.home.recent[0].id, yt.id);
    assert_eq!(app.shell.home.liked.len(), 1);
    assert!(app.selected_wave().is_none());
}
