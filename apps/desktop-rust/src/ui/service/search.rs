use super::*;
use std::ops::Range;
use tokio::sync::mpsc::{self as channel, UnboundedReceiver};

mod header;
mod navigation;
mod rows;
mod yandex;
mod youtube_detail;
use catalog::yandex::catalogue::Kind;

const SOURCES: [Catalog; 3] = [Catalog::Music, Catalog::YouTube, Catalog::SoundCloud];
const EXTRA: [Catalog; 1] = [Catalog::Subsonic];

fn available(page: Page, a: &catalog::Accounts, spotify: bool) -> bool {
    match page {
        Page::Spotify => spotify,
        Page::Online(Catalog::Yandex) => a.yandex.is_some(),
        Page::Online(Catalog::Subsonic) => a.subsonic.is_some(),
        _ => true,
    }
}

fn sources(a: &catalog::Accounts, spotify: bool) -> impl Iterator<Item = Page> + '_ {
    SOURCES
        .into_iter()
        .map(Page::Online)
        .chain([Page::Online(Catalog::Yandex), Page::Spotify])
        .chain(EXTRA.into_iter().map(Page::Online))
        .filter(move |page| available(*page, a, spotify))
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub(in crate::ui) enum Scope {
    #[default]
    All,
    Local,
    Lyrics,
    Yandex(Kind),
    Likes,
    Playlists,
}

enum Slot {
    Waiting,
    Ready(Range<usize>),
    Failed(String),
}

struct Match {
    text: String,
    position: Option<f32>,
}

#[derive(Default)]
struct Matches {
    items: Vec<(Track, Match)>,
    indexed: bool,
}

enum Batch {
    Catalog(Page, Result<Vec<Track>, String>),
    Lyrics(Result<Matches, String>),
}

#[derive(Default)]
pub(crate) struct Search {
    pub(crate) recent: Vec<String>,
    pub(in crate::ui) scope: Scope,
    deadline: Option<f64>,
    cursor: usize,
    activate: bool,
    rows: usize,
    mounted: bool,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    rx: Option<UnboundedReceiver<Batch>>,
    yandex: yandex::Board,
    yt_detail: youtube_detail::Board,
    route: Option<navigation::Lookup>,
    catalog_tx: Option<channel::UnboundedSender<Batch>>,
    slots: Vec<(Page, Slot)>,
    local: usize,
    lyrics: Option<Result<Matches, String>>,
}

impl Search {
    fn cancel(&mut self) {
        self.rx = None;
        self.catalog_tx = None;
        self.yandex = Default::default();
        self.route = None;
        for task in self.tasks.drain(..) {
            task.abort();
        }
        self.deadline = None;
        self.cursor = 0;
        self.rows = 0;
        self.activate = false;
        self.slots.clear();
        self.local = 0;
        self.lyrics = None;
    }

    pub(in crate::ui) fn leave(&mut self) {
        self.cancel();
        self.mounted = false;
        self.scope = Scope::All;
    }

    pub(in crate::ui) fn resume(&mut self, scope: Scope, reload: bool) {
        self.scope = scope;
        self.mounted = true;
        self.deadline = reload.then_some(0.);
    }

    pub(in crate::ui) fn submitted(&self) -> bool {
        self.rx.is_some() || self.deadline.is_some() || self.yandex.view.is_some()
    }

    pub(in crate::ui) fn loading(&self) -> bool {
        self.deadline.is_some()
            || self.yandex.pending.is_some()
            || self
                .slots
                .iter()
                .any(|(_, slot)| matches!(slot, Slot::Waiting))
            || self.scope == Scope::Lyrics && self.rx.is_some() && self.lyrics.is_none()
    }

    fn remember(&mut self, value: &str) {
        let value = value.trim();
        if !value.is_empty() {
            self.recent.retain(|v| v != value);
            self.recent.insert(0, value.to_owned());
            self.recent.truncate(12);
        }
    }

    // Row numbers are one-based so zero keeps the focus on the query field.
    fn section(&mut self, ui: &Ui, count: usize, height: f32) -> (Option<usize>, bool) {
        let selected = self
            .cursor
            .checked_sub(self.rows + 1)
            .filter(|i| *i < count);
        self.rows += count;
        if let Some(i) = selected
            && ui.input(|k| k.key_pressed(Key::ArrowDown) || k.key_pressed(Key::ArrowUp))
        {
            let top = ui.cursor().min + vec2(0., height * i as f32);
            ui.scroll_to_rect(rect(top, ui.available_width(), height), None);
        }
        (selected, self.activate)
    }

    fn load_source(
        &mut self,
        kind: Page,
        q: &str,
        accounts: &catalog::Accounts,
        spotify: Option<&spotify::Api>,
        ctx: &Context,
    ) {
        let Some(tx) = self.catalog_tx.clone() else {
            return;
        };
        if let Some((_, slot)) = self.slots.iter_mut().find(|(k, _)| *k == kind) {
            if !matches!(slot, Slot::Failed(_)) {
                return;
            }
            *slot = Slot::Waiting;
        } else {
            self.slots.push((kind, Slot::Waiting));
        }
        let ctx = ctx.clone();
        let spotify = spotify.cloned();
        let accounts = accounts.clone();
        let q = q.trim().to_owned();
        self.tasks.retain(|task| !task.is_finished());
        self.tasks.push(tokio::spawn(async move {
            let items = match (kind, spotify) {
                (Page::Online(catalog), _) => catalog::search(catalog, &q, &accounts).await,
                (Page::Spotify, Some(api)) => api
                    .browse(&spotify::View::query(spotify::Kind::Track, &q), None)
                    .await
                    .map(|page| page.tracks),
                _ => return,
            }
            .map_err(|e| e.to_string());
            if tx.send(Batch::Catalog(kind, items)).is_ok() {
                ctx.request_repaint();
            }
        }));
    }

    fn poll(&mut self, results: &mut Vec<Track>) {
        let Some(rx) = &mut self.rx else { return };
        while let Ok(batch) = rx.try_recv() {
            match batch {
                Batch::Catalog(kind, tracks) => {
                    let Some((_, slot)) = self.slots.iter_mut().find(|(k, _)| *k == kind) else {
                        continue;
                    };
                    *slot = match tracks {
                        Ok(items) => {
                            let start = results.len();
                            results.extend(items);
                            Slot::Ready(start..results.len())
                        }
                        Err(msg) => Slot::Failed(msg),
                    };
                }
                Batch::Lyrics(matches) => self.lyrics = Some(matches),
            }
        }
    }
}

fn normalize(value: &str) -> String {
    value.to_lowercase().replace('ё', "е")
}

fn matches_track(t: &Track, terms: &[&str]) -> bool {
    let haystack = normalize(&format!("{} {} {}", t.title, t.artist, t.album));
    terms.iter().all(|word| haystack.contains(word))
}

fn lyric_match(sheet: &lyrics::Sheet, query: &str) -> Option<Match> {
    if let Some(line) = sheet
        .lines
        .iter()
        .find(|l| normalize(&l.text).contains(query))
    {
        return Some(Match {
            text: line.text.clone(),
            position: Some(line.t as f32),
        });
    }
    sheet
        .plain
        .lines()
        .find(|line| normalize(line).contains(query))
        .map(|line| Match {
            text: line.to_string(),
            position: None,
        })
}

// Only send service links to the provider that owns the URL.
fn destination(query: &str) -> Option<Page> {
    let url = reqwest::Url::parse(query).ok()?;
    if url.scheme() == "spotify" {
        return Some(Page::Spotify);
    }
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    Some(match url.host_str()?.trim_start_matches("www.") {
        "open.spotify.com" => Page::Spotify,
        "music.youtube.com" => Page::Online(Catalog::Music),
        "youtube.com" | "m.youtube.com" | "youtu.be" => Page::Online(Catalog::YouTube),
        "soundcloud.com" | "on.soundcloud.com" | "m.soundcloud.com" => {
            Page::Online(Catalog::SoundCloud)
        }
        "music.yandex.ru" | "music.yandex.com" | "music.yandex.kz" | "music.yandex.by"
        | "music.yandex.uz" | "music.yandex.ua" => Page::Online(Catalog::Yandex),
        _ => return None,
    })
}

impl Mora {
    fn run_search(&mut self, ctx: &Context) {
        let search = &mut self.shell.search;
        search.yt_detail.close();
        search.cancel();
        let q = self.query.trim();
        if self.page != Page::Search {
            if self.page == Page::Online(Catalog::Yandex) && self.store.accounts.yandex.is_none() {
                self.connect_yandex();
            } else if self.page != Page::Spotify || self.player.spotify.is_some() {
                self.request();
            }
            return;
        }
        self.results.clear();
        if q.is_empty() {
            return;
        }
        if search.scope == Scope::All
            && let Some(page) = destination(q)
        {
            self.choose_scope(ctx, page, Scope::All);
            return;
        }
        if search.scope == Scope::All && reqwest::Url::parse(q).is_ok_and(|url| url.has_host()) {
            return;
        }
        let query = normalize(q);
        let visible = self
            .tracks
            .iter()
            .filter(|t| t.collected() && !self.shell.hidden.contains(&t.id));
        let (tx, rx) = channel::unbounded_channel();
        search.rx = Some(rx);
        if search.scope == Scope::Lyrics {
            if !query.chars().any(char::is_alphanumeric) {
                return;
            }
            let tracks: Vec<_> = visible.cloned().collect();
            let dir = self.store.dir.clone();
            let ctx = ctx.clone();
            search.tasks.push(tokio::task::spawn_blocking(move || {
                let scan = || -> anyhow::Result<Matches> {
                    let read = store::Store::lyric_reader(dir.as_deref())?;
                    let mut matches = Matches::default();
                    for t in tracks {
                        if tx.is_closed() {
                            break;
                        }
                        let key = lyrics::key(&t);
                        let edit = read(&format!("lyricsEdit:{key}"))?;
                        let cache = read(&format!("lyricsCache:{key}"))?;
                        if let Some(sheet) = lyrics::local(&t, dir.as_deref(), edit, cache) {
                            matches.indexed = true;
                            if let Some(mut found) = lyric_match(&sheet, &query) {
                                if let Some(position) = &mut found.position {
                                    let offset = read(&format!("lyricsOffset:{key}"))?
                                        .and_then(|v| v.parse::<i32>().ok())
                                        .unwrap_or_default();
                                    *position = (*position
                                        - offset.clamp(-30000, 30000) as f32 / 1000.)
                                        .max(0.);
                                }
                                matches.items.push((t, found));
                            }
                        }
                    }
                    Ok(matches)
                };
                if tx
                    .send(Batch::Lyrics(scan().map_err(|e| e.to_string())))
                    .is_ok()
                {
                    ctx.request_repaint();
                }
            }));
            return;
        }
        let terms: Vec<_> = query.split_whitespace().collect();
        self.results
            .extend(visible.filter(|t| matches_track(t, &terms)).cloned());
        search.local = self.results.len();
        if search.scope == Scope::Local {
            return;
        }
        search.catalog_tx = Some(tx);
        for kind in sources(&self.store.accounts, self.player.spotify.is_some()) {
            search.load_source(
                kind,
                q,
                &self.store.accounts,
                self.player.spotify.as_ref().map(|p| &p.api),
                ctx,
            );
        }
    }

    fn choose_scope(&mut self, ctx: &Context, page: Page, scope: Scope) {
        if !available(page, &self.store.accounts, self.player.spotify.is_some()) {
            if page == Page::Online(Catalog::Yandex) {
                self.connect_yandex();
            } else if page == Page::Spotify {
                self.connect_spotify();
            } else {
                self.open_sources();
            }
            return;
        }
        if self.page != page {
            let q = self.query.clone();
            self.switch_page(page);
            self.query = q;
        }
        if self.shell.search.scope != scope && page == Page::Online(Catalog::Yandex) {
            self.pending = None;
        }
        self.shell.search.scope = scope;
        let load = match page {
            Page::Spotify if self.query.trim().is_empty() => {
                self.sp.kind = None;
                self.browse_spotify(spotify::View::Find, false, false);
                self.shell.focus_search = true;
                false
            }
            Page::Spotify => self.player.spotify.is_some(),
            Page::Online(Catalog::Yandex) => self.store.accounts.yandex.is_some(),
            Page::Online(Catalog::Subsonic) => self.store.accounts.subsonic.is_some(),
            Page::Search => true,
            _ => !self.query.trim().is_empty(),
        };
        if load {
            self.run_search(ctx);
        }
    }

    pub(in crate::ui) fn reset_unavailable_search(&mut self) {
        if !available(
            self.page,
            &self.store.accounts,
            self.player.spotify.is_some(),
        ) {
            self.switch_page(Page::Search);
            self.shell.search.leave();
        } else if self
            .shell
            .search
            .slots
            .iter()
            .any(|(page, _)| !available(*page, &self.store.accounts, self.player.spotify.is_some()))
        {
            self.shell.search.leave();
            self.results.clear();
            self.query.clear();
        }
    }

    pub(in crate::ui) fn search_page(&mut self, ui: &mut Ui) {
        let yt_detail = matches!(self.page, Page::Online(Catalog::Music | Catalog::YouTube))
            && self.shell.search.yt_detail.is_open();
        if (self.page != Page::Online(Catalog::Yandex) || !self.yandex_detail_open()) && !yt_detail
        {
            self.search_header(ui);
        }
        self.shell.search.rows = 0;
        if yt_detail {
            return self.youtube_detail_view(ui);
        }
        if self.page == Page::Online(Catalog::Yandex) {
            return self.yandex_results(ui);
        }
        if self.page != Page::Search {
            self.provider_results(ui);
            return;
        }
        let old = self.results.len();
        self.shell.search.poll(&mut self.results);
        if self.results.len() > old {
            let mut tracks = self.results.split_off(old);
            self.apply_local_state(&mut tracks);
            self.results.append(&mut tracks);
        }
        if self.shell.search.scope == Scope::Lyrics {
            self.lyric_results(ui);
        } else if self.query.trim().is_empty() {
            self.recent_searches(ui);
        } else if self.shell.search.deadline.is_none() {
            self.grouped_results(ui);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn song() -> Track {
        let mut t = Track::new(
            "one".into(),
            library::Source::File("fixture".into()),
            "Ёлка".into(),
        );
        t.artist = "Рассвет".into();
        t.album = "Снег".into();
        t
    }

    #[test]
    fn catalog_links_select_their_provider_by_host() {
        assert_eq!(
            destination("https://open.spotify.com/track/1"),
            Some(Page::Spotify)
        );
        assert_eq!(destination("spotify:album:one"), Some(Page::Spotify));
        assert_eq!(
            destination("https://music.youtube.com/watch?v=abc"),
            Some(Page::Online(Catalog::Music))
        );
        assert_eq!(destination("https://www.youtube.com.evil.example"), None);
        assert_eq!(destination("ordinary search"), None);
    }

    #[test]
    fn search_terms_match_any_field_but_must_all_be_present() {
        let q = normalize("  СНЕГ елка рассвет ");
        assert!(matches_track(
            &song(),
            &q.split_whitespace().collect::<Vec<_>>()
        ));
        assert!(!matches_track(&song(), &["елка", "закат"]));
    }

    #[test]
    fn partial_results_keep_their_source_and_cancel_discards_stale_messages() {
        let mut search = Search::default();
        let (tx, rx) = channel::unbounded_channel();
        search.rx = Some(rx);
        search.slots = SOURCES
            .iter()
            .map(|k| (Page::Online(*k), Slot::Waiting))
            .collect();
        let mut results = vec![song()];
        tx.send(Batch::Catalog(
            Page::Online(Catalog::SoundCloud),
            Ok(vec![song()]),
        ))
        .unwrap();
        tx.send(Batch::Catalog(
            Page::Online(Catalog::Music),
            Err("offline".into()),
        ))
        .unwrap();
        search.poll(&mut results);
        assert!(matches!(search.slots[0].1, Slot::Failed(_)));
        assert!(matches!(search.slots[1].1, Slot::Waiting));
        assert!(matches!(&search.slots[2].1,Slot::Ready(r) if *r==(1..2)));
        tx.send(Batch::Catalog(
            Page::Online(Catalog::YouTube),
            Ok(vec![song()]),
        ))
        .unwrap();
        search.leave();
        search.poll(&mut results);
        assert!(tx.is_closed());
        assert_eq!(results.len(), 2);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn retry_only_replaces_the_failed_source() {
        let (tx, rx) = channel::unbounded_channel();
        let mut search = Search {
            catalog_tx: Some(tx.clone()),
            rx: Some(rx),
            slots: vec![
                (Page::Online(Catalog::Music), Slot::Ready(1..2)),
                (
                    Page::Online(Catalog::YouTube),
                    Slot::Failed("offline".into()),
                ),
                (Page::Online(Catalog::SoundCloud), Slot::Waiting),
            ],
            local: 1,
            ..Default::default()
        };
        // Do not yield to the network task. Inject the retry reply and cancel before polling it.
        for kind in SOURCES {
            search.load_source(
                Page::Online(kind),
                "fixture",
                &Default::default(),
                None,
                &Context::default(),
            );
        }
        assert_eq!(search.tasks.len(), 1);
        assert!(matches!(search.slots[1].1, Slot::Waiting));
        let mut results = vec![song(), song()];
        tx.send(Batch::Catalog(
            Page::Online(Catalog::YouTube),
            Ok(vec![song()]),
        ))
        .unwrap();
        search.poll(&mut results);
        assert_eq!(search.local, 1);
        assert!(matches!(&search.slots[0].1,Slot::Ready(r) if *r==(1..2)));
        assert!(matches!(&search.slots[1].1,Slot::Ready(r) if *r==(2..3)));
        assert!(matches!(search.slots[2].1, Slot::Waiting));
        search.leave();
        assert!(tx.is_closed());
    }

    #[test]
    fn recents_are_unique_trimmed_and_bounded() {
        let mut search = Search::default();
        for i in 0..15 {
            search.remember(&i.to_string());
        }
        search.remember(" 13 ");
        search.remember("  ");
        assert_eq!(search.recent.len(), 12);
        assert_eq!(search.recent[0], "13");
        assert_eq!(search.recent[1], "14");
        assert_eq!(search.recent[11], "3");
        search.leave();
        assert_eq!(search.recent.len(), 12);
    }

    #[test]
    fn lyrics_return_the_first_matching_line_with_its_optional_position() {
        let sheet = lyrics::parse(
            "[00:01.00]Первая\n[00:03.45]Ёлка в снегу\n[00:05.00]Ёлка",
            "local",
        )
        .unwrap();
        let hit = lyric_match(&sheet, "елка").unwrap();
        assert_eq!(hit.text, "Ёлка в снегу");
        assert_eq!(hit.position, Some(3.45));
        let sheet = lyrics::Sheet {
            plain: "Первая\nЁлка в снегу".into(),
            ..Default::default()
        };
        assert!(lyric_match(&sheet, "елка").unwrap().position.is_none());
        assert!(lyric_match(&sheet, "закат").is_none());
    }
}
