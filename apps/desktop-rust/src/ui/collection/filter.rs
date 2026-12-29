use super::*;
use std::{
    collections::{HashMap, HashSet},
    hash::{Hash, Hasher},
    sync::Arc,
};

#[derive(Clone, Copy, PartialEq, Eq, Default, Hash, Debug)]
pub(in crate::ui) enum Tab {
    Tracks,
    Albums,
    Artists,
    Genres,
    Folders,
    #[default]
    Playlists,
    Hidden,
}

impl Tab {
    pub(super) fn groups(self, t: &Track) -> impl Iterator<Item = (&str, &str)> {
        let (name, extra) = match self {
            Tab::Albums => (t.album.as_str(), home::album_artist(t)),
            Tab::Artists => (t.artist.as_str(), ""),
            Tab::Genres => (
                if t.genre.trim_matches([' ', ';']).is_empty() {
                    crate::i18n::tr("Без жанра", "No genre")
                } else {
                    t.genre.as_str()
                },
                "",
            ),
            Tab::Folders => (
                t.local_path()
                    .and_then(|p| p.parent()?.to_str())
                    .unwrap_or(""),
                "",
            ),
            _ => ("", ""),
        };
        let names = if self == Tab::Artists {
            if t.artist_links.is_empty() {
                motion::artist_names(name)
            } else {
                t.artist_links
                    .iter()
                    .map(|(name, _)| name.as_str())
                    .collect()
            }
        } else {
            vec![name]
        };
        names
            .into_iter()
            .flat_map(move |s| s.split(move |c| self == Tab::Genres && c == ';'))
            .map(move |s| if self == Tab::Genres { s.trim() } else { s })
            .filter(|s| !s.trim().is_empty())
            .map(move |s| (s, extra))
    }
}

#[derive(Clone, Copy, PartialEq, Default, Hash)]
pub(super) enum Sort {
    #[default]
    Added,
    Title,
    Artist,
    Album,
    Duration,
    Bpm,
    Plays,
}

impl Sort {
    pub(super) fn name(self, desc: bool) -> &'static str {
        match (self, desc) {
            (Self::Added, true) => crate::i18n::tr("Сначала новые", "Newest first"),
            (Self::Added, false) => crate::i18n::tr("Сначала старые", "Oldest first"),
            (Self::Title, _) => crate::i18n::tr("Название", "Title"),
            (Self::Artist, _) => crate::i18n::tr("Исполнитель", "Artist"),
            (Self::Album, _) => crate::i18n::tr("Альбом", "Album"),
            (Self::Duration, _) => crate::i18n::tr("Длительность", "Duration"),
            (Self::Bpm, _) => crate::i18n::tr("Темп", "Tempo"),
            (Self::Plays, _) => crate::i18n::tr("Прослушивания", "Plays"),
        }
    }
}

#[derive(Default, Clone, PartialEq, Hash)]
pub(super) struct Filters {
    pub liked: bool,
    pub no_dislikes: bool,
    pub analyzed: bool,
    pub beat: bool,
    pub issues: bool,
    pub min_bpm: String,
    pub max_bpm: String,
    pub camelot: String,
    pub energy: usize,
    pub duplicates: bool,
}

pub(super) struct TracksCache {
    key: u64,
    pub items: Vec<usize>,
    pub seconds: f32,
}

#[derive(Default, Clone)]
pub(in crate::ui) struct Browser {
    pub tab: Tab,
    pub group: Option<(String, String)>,
    pub(super) sort: Sort,
    pub(super) ascending: bool,
    pub(super) filters: Filters,
    pub(super) expanded: bool,
    pub(super) selection: Option<HashSet<String>>,
    pub(super) suggestions: Option<suggestions::Suggestions>,
    cache: Option<Arc<TracksCache>>,
}

impl Browser {
    pub(super) fn set_sort(&mut self, key: Sort) {
        self.ascending = if self.sort == key {
            !self.ascending
        } else {
            matches!(key, Sort::Title | Sort::Album | Sort::Artist)
        };
        self.sort = key;
    }

    pub(super) fn tracks(
        &mut self,
        list: &[Track],
        hidden: &HashSet<String>,
        query: &str,
        favorites: bool,
        custom: bool,
    ) -> Arc<TracksCache> {
        let query = query.trim();
        let f = &self.filters;
        let mut h = eframe::egui::ahash::AHasher::default();
        (
            list.len(),
            query,
            favorites,
            custom,
            self.tab,
            &self.group,
            self.sort,
            self.ascending,
            f,
        )
            .hash(&mut h);
        // Only fields consulted by the current view can change its order or membership.
        let group = self.group.as_ref().map(|_| self.tab);
        let search = !query.is_empty();
        let title = search || f.duplicates || matches!(self.sort, Sort::Title | Sort::Artist);
        let artist = search
            || f.duplicates
            || self.sort == Sort::Artist
            || matches!(group, Some(Tab::Albums | Tab::Artists));
        let album = search || self.sort == Sort::Album || group == Some(Tab::Albums);
        let genre = search || group == Some(Tab::Genres);
        let numbers =
            self.sort == Sort::Album || self.sort == Sort::Added && group == Some(Tab::Albums);
        let analysis = f.analyzed
            || f.beat
            || f.energy != 0
            || !f.camelot.is_empty()
            || !f.min_bpm.is_empty()
            || !f.max_bpm.is_empty()
            || self.sort == Sort::Bpm;
        if !custom {
            hidden.len().hash(&mut h);
            for id in hidden {
                id.hash(&mut h);
            }
        }
        for t in list {
            (t.unsaved, t.reaction, t.available, t.duration.to_bits()).hash(&mut h);
            if !custom && !hidden.is_empty() {
                t.id.hash(&mut h);
            }
            match self.sort {
                Sort::Added if favorites => t.liked_at.hash(&mut h),
                Sort::Added => t.added_at.hash(&mut h),
                Sort::Plays => t.plays.hash(&mut h),
                _ => {}
            }
            if title {
                t.title.hash(&mut h);
            }
            if artist {
                t.artist.hash(&mut h);
            }
            if album {
                t.album.hash(&mut h);
            }
            if genre {
                t.genre.hash(&mut h);
            }
            if numbers {
                (t.disc_no, t.track_no).hash(&mut h);
            }
            match group {
                Some(Tab::Artists) => t.artist_links.hash(&mut h),
                Some(Tab::Albums) => t.album_artist.hash(&mut h),
                Some(Tab::Folders) => t.local_path().hash(&mut h),
                _ => {}
            }
            if analysis {
                t.features
                    .as_ref()
                    .map(|a| (a.bpm.map(f64::to_bits), &a.camelot, a.energy().to_bits()))
                    .hash(&mut h);
            }
        }
        let key = h.finish();
        if let Some(cached) = &self.cache
            && cached.key == key
        {
            return cached.clone();
        }
        let items = self.filter_tracks(list, hidden, query, favorites, custom);
        let seconds = items.iter().map(|&i| list[i].duration).sum();
        let result = Arc::new(TracksCache {
            key,
            items,
            seconds,
        });
        self.cache = Some(result.clone());
        result
    }

    fn filter_tracks(
        &self,
        list: &[Track],
        hidden: &HashSet<String>,
        query: &str,
        favorites: bool,
        custom: bool,
    ) -> Vec<usize> {
        let f = &self.filters;
        let low = f.min_bpm.trim().parse::<f64>().ok();
        let high = f.max_bpm.trim().parse::<f64>().ok();
        let query = query.to_lowercase();
        let mut items: Vec<_> = list
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                if !custom
                    && (hidden.contains(&t.id) != (self.tab == Tab::Hidden)
                        || favorites && t.reaction <= 0
                        || !favorites && !t.collected() && self.tab != Tab::Hidden)
                {
                    return false;
                }
                if let Some((name, extra)) = &self.group
                    && !self
                        .tab
                        .groups(t)
                        .any(|group| group == (name.as_str(), extra.as_str()))
                {
                    return false;
                }
                if !query.is_empty()
                    && ![&t.title, &t.artist, &t.album, &t.genre]
                        .iter()
                        .any(|s| s.to_lowercase().contains(&query))
                {
                    return false;
                }
                let analysis = t.features.as_ref();
                let bpm = analysis.and_then(|a| a.bpm);
                if f.liked && t.reaction <= 0
                    || f.no_dislikes && t.reaction < 0
                    || f.analyzed && analysis.is_none()
                    || f.beat && bpm.is_none()
                    || f.issues && t.available
                    || low.is_some_and(|min| bpm.unwrap_or(0.) < min)
                    || high.is_some_and(|max| bpm.is_none_or(|b| b > max))
                {
                    return false;
                }
                if !f.camelot.is_empty()
                    && !analysis
                        .and_then(|a| a.camelot.as_ref())
                        .is_some_and(|v| v.eq_ignore_ascii_case(f.camelot.trim()))
                {
                    return false;
                }
                f.energy == 0
                    || analysis.is_some_and(|a| match f.energy {
                        1 => a.energy() < 0.4,
                        2 => (0.4..0.7).contains(&a.energy()),
                        _ => a.energy() >= 0.7,
                    })
            })
            .map(|(i, _)| i)
            .collect();
        if f.duplicates {
            let key = |i: usize| {
                (
                    list[i].artist.trim().to_lowercase(),
                    list[i].title.trim().to_lowercase(),
                )
            };
            let mut groups = HashMap::<_, usize>::new();
            for i in &items {
                *groups.entry(key(*i)).or_default() += 1;
            }
            items.retain(|i| groups[&key(*i)] > 1);
            items.sort_by_cached_key(|i| key(*i));
            return items;
        }
        let date = |t: &Track| if favorites { t.liked_at } else { t.added_at };
        match self.sort {
            Sort::Added if custom && !self.ascending => {}
            Sort::Added if self.tab == Tab::Albums && self.group.is_some() => {
                items.sort_by_key(|i| (list[*i].disc_no, list[*i].track_no))
            }
            Sort::Added => items.sort_by_key(|i| std::cmp::Reverse(date(&list[*i]))),
            Sort::Title => items.sort_by_cached_key(|i| list[*i].title.to_lowercase()),
            Sort::Artist => items.sort_by_cached_key(|i| {
                (
                    list[*i].artist.to_lowercase(),
                    list[*i].title.to_lowercase(),
                )
            }),
            Sort::Album => items.sort_by_cached_key(|i| {
                (
                    list[*i].album.to_lowercase(),
                    list[*i].disc_no,
                    list[*i].track_no,
                )
            }),
            Sort::Duration => items.sort_by(|i, j| list[*i].duration.total_cmp(&list[*j].duration)),
            Sort::Bpm => items.sort_by(|i, j| {
                let bpm = |i: usize| {
                    list[i]
                        .features
                        .as_ref()
                        .and_then(|a| a.bpm)
                        .unwrap_or_default()
                };
                bpm(*i).total_cmp(&bpm(*j))
            }),
            Sort::Plays => items.sort_by_key(|i| list[*i].plays),
        }
        if self.ascending == (self.sort == Sort::Added) {
            items.reverse();
        }
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_collection_follows_changes_with_the_same_lengths_and_counts() {
        let mut b = Browser::default();
        let mut tracks = ["a", "b", "c"].map(|id| {
            Track::new(
                id.into(),
                library::Source::File("test.wav".into()),
                id.into(),
            )
        });
        let mut hidden = HashSet::from(["b".into()]);
        assert_eq!(b.tracks(&tracks, &hidden, "", false, false).items, [0, 2]);
        hidden = HashSet::from(["a".into()]);
        assert_eq!(b.tracks(&tracks, &hidden, "", false, false).items, [1, 2]);
        hidden.clear();
        tracks[0].reaction = 1;
        assert_eq!(b.tracks(&tracks, &hidden, "", true, false).items, [0]);
        tracks[0].reaction = 0;
        tracks[1].reaction = 1;
        assert_eq!(b.tracks(&tracks, &hidden, "", true, false).items, [1]);
        b.set_sort(Sort::Plays);
        tracks[1].plays = 1;
        assert_eq!(b.tracks(&tracks, &hidden, "", false, false).items[0], 1);
        tracks[2].plays = 2;
        assert_eq!(b.tracks(&tracks, &hidden, "", false, false).items[0], 2);
        assert_eq!(b.tracks(&tracks, &hidden, "b", false, false).items, [1]);
        tracks[1].title = "x".into();
        assert!(
            b.tracks(&tracks, &hidden, "b", false, false)
                .items
                .is_empty()
        );
    }

    #[test]
    fn unchanged_rows_reuse_indices_and_duration_tracks_the_filtered_rows() {
        let mut b = Browser::default();
        let hidden = HashSet::new();
        let mut tracks = ["a", "b"].map(|id| {
            Track::new(
                id.into(),
                library::Source::File("test.wav".into()),
                id.into(),
            )
        });
        tracks[0].duration = 10.;
        let first = b.tracks(&tracks, &hidden, "a", false, false);
        assert_eq!(first.seconds, 10.);
        assert!(Arc::ptr_eq(
            &first,
            &b.tracks(&tracks, &hidden, " a ", false, false)
        ));
        tracks[0].duration = 30.;
        assert_eq!(b.tracks(&tracks, &hidden, "a", false, false).seconds, 30.);
    }

    #[test]
    fn cached_view_only_reloads_for_relevant_metadata() {
        let hidden = HashSet::new();
        let mut b = Browser::default();
        b.set_sort(Sort::Title);
        let mut tracks = ["a", "b"].map(|id| {
            Track::new(
                id.into(),
                library::Source::File("test.wav".into()),
                id.into(),
            )
        });
        let first = b.tracks(&tracks, &hidden, "", false, false);
        tracks[0].genre = "Jazz".into();
        assert!(Arc::ptr_eq(
            &first,
            &b.tracks(&tracks, &hidden, "", false, false)
        ));
        tracks[0].title = "c".into();
        assert_eq!(b.tracks(&tracks, &hidden, "", false, false).items, [1, 0]);
        assert_eq!(b.tracks(&tracks, &hidden, "jazz", false, false).items, [0]);
        tracks[1].album = "Jazz".into();
        assert_eq!(
            b.tracks(&tracks, &hidden, "jazz", false, false).items,
            [1, 0]
        );
    }

    #[test]
    fn genre_tiles_match_tracks_with_multiple_or_missing_genres() {
        let mut track = Track::new(
            "one".into(),
            library::Source::File("test.wav".into()),
            "Title".into(),
        );
        assert_eq!(Tab::Genres.groups(&track).next(), Some(("Без жанра", "")));
        track.genre = "Rock; Alternative ; ".into();
        assert_eq!(
            Tab::Genres.groups(&track).collect::<Vec<_>>(),
            [("Rock", ""), ("Alternative", "")]
        );
        let mut b = Browser {
            tab: Tab::Genres,
            group: Some(("Alternative".into(), String::new())),
            ..Default::default()
        };
        assert_eq!(
            b.tracks(&[track], &HashSet::new(), "", false, false).items,
            [0]
        );
    }

    #[test]
    fn album_identity_keeps_disc_order_and_other_editions_separate() {
        let tracks: Vec<_> = (0..4)
            .map(|i| {
                let mut t = Track::new(
                    i.to_string(),
                    library::Source::File("test.wav".into()),
                    "Title".into(),
                );
                t.album = "EP".into();
                t.artist = if i < 3 { "One" } else { "Two" }.into();
                t.disc_no = Some(if i == 1 { 2 } else { 1 });
                t.track_no = Some(4 - i);
                t.added_at = i as i64;
                t
            })
            .collect();
        let mut b = Browser::default();
        let hidden = HashSet::from(["2".into()]);
        assert_eq!(
            b.tracks(&tracks, &hidden, "", false, false).items,
            [3, 1, 0]
        );
        assert_eq!(
            b.tracks(&tracks, &hidden, "", false, true).items,
            [0, 1, 2, 3]
        );
        b.tab = Tab::Hidden;
        assert_eq!(b.tracks(&tracks, &hidden, "", false, false).items, [2]);
        b.tab = Tab::Albums;
        b.group = Some(("EP".into(), "One".into()));
        assert_eq!(
            b.tracks(&tracks, &HashSet::new(), "one", false, false)
                .items,
            [2, 0, 1]
        );
        b.filters.beat = true;
        assert!(
            b.tracks(&tracks, &HashSet::new(), "", false, false)
                .items
                .is_empty()
        );
    }
}
