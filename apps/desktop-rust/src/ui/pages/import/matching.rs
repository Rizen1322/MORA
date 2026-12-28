//! Match against the current library first. Only send artist and title when
//! the listener requests an online search, never the source path or URL.
use super::{Choice, Item, LIMIT, Report, Row};
use crate::catalog::{self, Accounts, Catalog};
use crate::library::Track;
use std::{
    collections::HashMap,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(|w| match w.to_lowercase().replace('ё', "е").as_str() {
            "ft" | "featuring" => "feat".into(),
            other => other.to_string(),
        })
        .collect()
}

fn versions(words: &[String]) -> u16 {
    let mut bits = 0;
    for word in words {
        bits |= match word.as_str() {
            "remix" | "rmx" | "bootleg" | "flip" | "ремикс" => 1,
            "live" | "концерт" | "лайв" => 2,
            "demo" | "демо" => 4,
            "cover" | "кавер" => 8,
            "acoustic" | "акустика" => 16,
            "instrumental" | "минус" | "инструментал" => 32,
            "karaoke" | "караоке" => 64,
            "slowed" | "замедленный" => 128,
            "reverb" => 256,
            "sped" | "ускоренный" => 512,
            "nightcore" => 1024,
            "mashup" | "мэшап" => 2048,
            "extended" => 4096,
            "8d" => 8192,
            _ => 0,
        }
    }
    bits
}

struct Terms {
    title: Vec<String>,
    artist: Vec<String>,
    duration: f32,
    alternate: u16,
}

impl Terms {
    fn new(item: &Item) -> Self {
        let title = words(&item.title);
        Self {
            alternate: versions(&title),
            title,
            artist: words(&item.artist),
            duration: item.duration,
        }
    }
    // Same title / artist / duration weights as public/match.ts. A different
    // version or an ambiguous tie always needs the listener's review.
    fn score(&self, c: &Self) -> u8 {
        let title = self.title.iter().filter(|s| c.title.contains(s)).count() as f32
            / self.title.len() as f32;
        let artist = if self.artist.is_empty() {
            0.5
        } else {
            self.artist
                .iter()
                .filter(|s| c.artist.contains(s) || c.title.contains(s))
                .count() as f32
                / self.artist.len() as f32
        };
        let delta = (self.duration - c.duration).abs();
        let duration = if self.duration <= 0. || c.duration <= 0. {
            5.
        } else if delta <= 3. {
            15.
        } else if delta <= 8. {
            8.
        } else if delta > 30. {
            -25.
        } else {
            0.
        };
        let extra = (c.alternate & !self.alternate).count_ones() as f32;
        let score = (55. * title + 30. * artist + duration - 30. * extra).round() as u8;
        if self.alternate != c.alternate {
            score.min(79)
        } else {
            score
        }
    }
}

fn lookup_key(raw: &str) -> String {
    if let Some(id) = raw.strip_prefix("https://open.spotify.com/track/") {
        return format!(
            "spotify:track:{}",
            id.split(['?', '#', '/']).next().unwrap_or_default()
        );
    }
    raw.replace('\\', "/").replace("/./", "/")
}

pub(super) fn snapshot(track: &Track) -> (String, Item) {
    let mut item = Item::from(track);
    if let crate::library::Source::File(path) = &track.source {
        item.key = path.to_string_lossy().into_owned();
    }
    (track.id.clone(), item)
}

pub(super) fn resolve(items: Vec<Item>, library: &[(String, Item)]) -> Vec<Row> {
    let mut exact = HashMap::new();
    let mut postings: HashMap<&str, Vec<usize>> = HashMap::new();
    let terms: Vec<_> = library.iter().map(|(_, item)| Terms::new(item)).collect();
    for (i, (id, item)) in library.iter().enumerate() {
        exact.insert(id.clone(), i);
        if !item.key.is_empty() {
            exact.insert(lookup_key(&item.key), i);
        }
        for word in &terms[i].title {
            let hits = postings.entry(word).or_default();
            if hits.last() != Some(&i) {
                hits.push(i);
            }
        }
    }
    let resolve = |item: &Item| {
        if let Some(&i) = exact.get(&lookup_key(&item.key)) {
            return Some(Choice::Local(library[i].0.clone(), 100));
        }
        let query = Terms::new(item);
        // Rarest title term keeps a long playlist out of the quadratic path.
        let hits = query
            .title
            .iter()
            .filter_map(|s| postings.get(s.as_str()))
            .min_by_key(|v| v.len())?;
        let mut best = (0, false, 0);
        let mut tied = false;
        for &i in hits {
            let album =
                !item.album.is_empty() && item.album.eq_ignore_ascii_case(&library[i].1.album);
            let ranking = (query.score(&terms[i]), album);
            if ranking > (best.0, best.1) {
                best = (ranking.0, album, i);
                tied = false;
            } else if ranking == (best.0, best.1) {
                tied = true;
            }
        }
        let confidence = if tied { best.0.min(79) } else { best.0 };
        (confidence >= 55).then(|| Choice::Local(library[best.2].0.clone(), confidence))
    };
    items
        .into_iter()
        .take(LIMIT)
        .map(|item| Row {
            choice: resolve(&item),
            item,
        })
        .collect()
}

fn online_choice(item: &Item, mut hits: Vec<Track>) -> Option<Choice> {
    hits.retain(|t| t.available);
    let library: Vec<_> = hits.iter().map(snapshot).collect();
    let Choice::Local(id, mut score) = resolve(vec![item.clone()], &library).pop()?.choice? else {
        return None;
    };
    let t = hits.into_iter().find(|t| t.id == id)?;
    if item.artist.is_empty()
        || (item.duration > 0. && (t.duration - item.duration).abs() > 8.)
        || words(&item.title) != words(&t.title)
        || words(&item.artist) != words(t.artist.trim_end_matches(" - Topic"))
    {
        score = score.min(79);
    }
    Some(Choice::Online(Box::new(t), score))
}

async fn search(item: Item, accounts: Accounts) -> Option<Choice> {
    let query = format!("{} {}", item.artist, item.title);
    if query.contains("://")
        || query.contains('\\')
        || query.trim().starts_with('/')
        || query.contains("spotify:")
    {
        return None;
    }
    let mut best = None;
    let mut high = 0;
    for kind in [
        Catalog::Music,
        Catalog::Yandex,
        Catalog::SoundCloud,
        Catalog::YouTube,
    ] {
        if kind == Catalog::Yandex && accounts.yandex.is_none() {
            continue;
        }
        if let Ok(Ok(hits)) = tokio::time::timeout(
            Duration::from_secs(8),
            catalog::search(kind, &query, &accounts),
        )
        .await
            && let Some(Choice::Online(track, score)) = online_choice(&item, hits)
            && score > high
        {
            best = Some(Choice::Online(track, score));
            high = score;
            if high >= 80 {
                break;
            }
        }
    }
    best
}

impl Report {
    pub(super) fn resolve_local(&mut self, library: &[(String, Item)]) {
        let missing: Vec<_> = self
            .rows
            .iter()
            .filter(|r| r.choice.is_none())
            .map(|r| r.item.clone())
            .collect();
        if missing.is_empty() {
            return;
        }
        for (row, found) in self
            .rows
            .iter_mut()
            .filter(|r| r.choice.is_none())
            .zip(resolve(missing, library))
        {
            row.choice = found.choice;
        }
    }

    pub(super) async fn resolve_online(&mut self, accounts: &Accounts) {
        self.search_missing(accounts, &AtomicUsize::new(0)).await
    }

    pub(super) async fn search_missing(&mut self, accounts: &Accounts, progress: &AtomicUsize) {
        self.online = true;
        let mut groups = HashMap::<_, Vec<usize>>::new();
        for (i, row) in self
            .rows
            .iter()
            .enumerate()
            .filter(|(_, r)| r.choice.is_none())
        {
            let item = &row.item;
            groups
                .entry((
                    item.artist.clone(),
                    item.title.clone(),
                    item.duration.to_bits(),
                ))
                .or_default()
                .push(i);
        }
        let mut groups = groups.into_values();
        let mut jobs = tokio::task::JoinSet::new();
        loop {
            while jobs.len() < 3 {
                let Some(indices) = groups.next() else {
                    break;
                };
                let original = self.rows[indices[0]].item.clone();
                let accounts = accounts.clone();
                jobs.spawn(async move { (indices, search(original, accounts).await) });
            }
            let Some(result) = jobs.join_next().await else {
                break;
            };
            if let Ok((indices, choice)) = result {
                progress.fetch_add(indices.len(), Ordering::Relaxed);
                for i in indices {
                    self.rows[i].choice = choice.clone();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn item(title: &str, artist: &str, duration: f32) -> Item {
        Item {
            title: title.into(),
            artist: artist.into(),
            duration,
            ..Default::default()
        }
    }

    #[test]
    fn online_candidates_need_review_when_versions_or_artists_differ() {
        let mut t = Catalog::Music.track("abcdefghijk", "Song").unwrap();
        t.artist = "Performer".into();
        t.duration = 90.;
        let q = item("Song", "Performer", 91.);
        let score = |hits| match online_choice(&q, hits) {
            Some(Choice::Online(_, s)) => s,
            _ => 0,
        };
        assert_eq!(score(vec![t.clone()]), 100);
        assert_eq!(score(vec![t.clone(), t.clone()]), 79);
        t.title = "Song (Remix)".into();
        assert!(score(vec![t]) < 80);
    }

    #[test]
    fn exact_versions_ambiguous_alternatives_and_missing_items_keep_their_slots() {
        let library = vec![
            ("a".into(), item("Демонстрация Ё", "Пример", 91.)),
            ("b".into(), item("Демо 22 (live)", "X", 102.)),
            ("c".into(), item("Тест 3", "Пример", 127.)),
            ("d".into(), item("Тест 3", "Пример", 127.)),
        ];
        let rows = resolve(
            vec![
                item("демонстрация Е", "пример", 93.),
                item("Демо 22", "X", 102.),
                item("нет", "Y", 15.),
                item("Тест 3", "Пример", 127.),
                item("демонстрация Е", "пример", 93.),
            ],
            &library,
        );
        let scores: Vec<_> = rows
            .iter()
            .map(|row| match &row.choice {
                Some(Choice::Local(_, s)) => *s,
                _ => 0,
            })
            .collect();
        assert_eq!(scores, [100, 70, 0, 79, 100]);
    }
}
