//! Match against the current MORA library. Never search remote providers with
//! a file's contents. Keep references by recording ID across library refreshes.
use super::{Choice, Item, LIMIT, Row};
use crate::library::Track;
use std::collections::HashMap;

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
