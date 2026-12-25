use super::*;
use crate::{catalog, library::Source};
use anyhow::{Context, Result, ensure};
use lofty::{file::TaggedFileExt, tag::ItemKey};
use regex::Regex;
use serde_json::Value;
use std::{io::Read, path::Path, sync::LazyLock, time::Duration};

fn read_file(path: &Path, limit: usize) -> Option<String> {
    let meta = path.metadata().ok()?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return None;
    }
    let mut raw = String::new();
    std::fs::File::open(path)
        .ok()?
        .take(limit as u64 + 1)
        .read_to_string(&mut raw)
        .ok()?;
    (raw.len() <= limit).then_some(raw)
}

fn stored(raw: &str) -> Option<Sheet> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let value = value.get("lyrics").unwrap_or(&value);
    let mut data: Sheet = serde_json::from_value(value.clone()).ok()?;
    if let Some(words) = value.get("wordLines")
        && let Ok(lines) = serde_json::from_value::<Vec<Line>>(words.clone())
        && !lines.is_empty()
    {
        data.lines = lines;
    } else if let Some(lrc) = data.lrc.as_deref()
        && !data.lines.iter().any(|l| !l.words.is_empty())
        && let Some(parsed) = parse(lrc, data.source.as_deref().unwrap_or("file"))
    {
        data.lines = parsed.lines;
        data.plain = parsed.plain;
    }
    data.lines.retain(|l| !parse::metadata(&l.text));
    data.lines.sort_by(|a, b| a.t.total_cmp(&b.t));
    if data.lines.is_empty() {
        let parsed = parse(&data.plain, data.source.as_deref().unwrap_or("file"))?;
        data.lines = parsed.lines;
        data.plain = parsed.plain;
    }
    Some(data)
}

#[test]
fn cached_variants_survive_reparsing_the_original_lrc() {
    let data =
        stored(r#"{"lyrics":{"lrc":"[00:02]123","translation":"abc","romanized":"def"}}"#).unwrap();
    assert_eq!(data.lines[0].t, 2.);
    assert_eq!(data.translation.as_deref(), Some("abc"));
    assert_eq!(data.romanized.as_deref(), Some("def"));
}

// Runs on a blocking worker, including file tags and large timed documents.
pub fn local(
    t: &Track,
    dir: Option<&Path>,
    edit: Option<String>,
    cache: Option<String>,
) -> Option<Sheet> {
    if let Some(data) = edit.as_deref().and_then(stored) {
        return Some(data);
    }
    if let Source::File(path) = &t.source {
        for ext in ["lrc", "LRC", "txt"] {
            if let Some(sheet) =
                read_file(&path.with_extension(ext), LIMIT).and_then(|s| parse(&s, "file"))
            {
                return Some(sheet);
            }
        }
    }
    if let Some(data) = cache.as_deref().and_then(stored) {
        return Some(data);
    }
    if let Some(dir) = dir {
        let path = dir.join("cache/lyrics").join(format!("{}.json", key(t)));
        if let Some(data) = read_file(&path, LIMIT * 4).and_then(|raw| stored(&raw)) {
            return Some(data);
        }
    }
    if let Source::File(path) = &t.source
        && path.is_file()
        && let Ok(file) = lofty::read_from_path(path)
    {
        for tag in file.tags() {
            if let Some(data) = tag
                .get_strings(&ItemKey::Lyrics)
                .find_map(|s| parse(s, "tag"))
            {
                return Some(data);
            }
        }
    }
    None
}

fn clean(title: &str) -> String {
    static DECORATION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[(\[]\s*(?:official (?:music )?)?(?:video|audio|clip|lyrics?|lyric video|hd|4k|клип)\s*[\])]").unwrap()
    });
    DECORATION.replace_all(title, "").trim().to_owned()
}

fn matched(row: &Value, title: &str, artist: &str, duration: f32) -> Option<Sheet> {
    let normalized = |s: &str| {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect::<String>()
    };
    if normalized(&clean(row["trackName"].as_str()?)) != normalized(title)
        || normalized(row["artistName"].as_str()?.split([',', ';', '&']).next()?)
            != normalized(artist)
        || duration > 0.
            && row["duration"]
                .as_f64()
                .is_some_and(|s| (s - f64::from(duration)).abs() > 4.)
    {
        return None;
    }
    ["syncedLyrics", "plainLyrics"]
        .iter()
        .find_map(|&k| parse(row[k].as_str()?, "lrclib"))
}

pub async fn search(t: &Track) -> Result<Option<Sheet>> {
    let title = clean(&t.title);
    let artist = t
        .artist
        .split([',', ';', '&'])
        .next()
        .unwrap_or_default()
        .trim();
    ensure!(
        !title.is_empty() && !artist.is_empty() && artist != "Локальный файл",
        "Для поиска нужны название и исполнитель"
    );
    let client = catalog::client()?;
    let query = [("track_name", title.as_str()), ("artist_name", artist)];
    let mut exact = client.get("https://lrclib.net/api/get").query(&query);
    if !t.album.is_empty() {
        exact = exact.query(&[("album_name", &t.album)]);
    }
    if t.duration > 0. {
        exact = exact.query(&[("duration", t.duration.round() as u32)]);
    }
    let fetch = async |request: reqwest::RequestBuilder| -> Result<Value> {
        let r = request
            .timeout(Duration::from_secs(6))
            .send()
            .await
            .map_err(|e| e.without_url())
            .context("LRCLIB недоступен")?;
        if r.status() == 404 {
            return Ok(Value::Null);
        }
        ensure!(
            r.status().is_success(),
            "LRCLIB недоступен (HTTP {})",
            r.status().as_u16()
        );
        catalog::read_json(r).await
    };
    let match_row = |v: &Value| matched(v, &title, artist, t.duration);
    let first = fetch(exact).await.ok().as_ref().and_then(match_row);
    if first.as_ref().is_some_and(|x| !x.lines.is_empty()) {
        return Ok(first);
    }
    let search = fetch(client.get("https://lrclib.net/api/search").query(&query)).await;
    if first.is_some() && search.is_err() {
        return Ok(first);
    }
    let result = search?;
    let mut best = first;
    for row in result.as_array().into_iter().flatten() {
        if let Some(data) = match_row(row) {
            if !data.lines.is_empty() {
                return Ok(Some(data));
            }
            best.get_or_insert(data);
        }
    }
    Ok(best)
}

#[test]
fn sidecars_edits_tags_and_previous_cache_stay_local() {
    let dir = tempfile::tempdir().unwrap();
    let f = dir.path().join("файл.wav");
    let t = Track::new("one:two".into(), Source::File(f.clone()), "Data".into());
    let load = |edit: Option<String>| local(&t, Some(dir.path()), edit, None).unwrap();
    let cache = dir.path().join("cache/lyrics");
    std::fs::create_dir_all(&cache).unwrap();
    std::fs::write(cache.join("one_two.json"),r#"{"lyrics":{"source":"netease","lines":[{"t":1,"text":"123","words":[{"t":1,"end":2,"text":"123"}]}]}}"#).unwrap();
    assert_eq!(load(None).lines[0].words[0].t, 1.);
    std::fs::write(f.with_extension("LRC"), "[00:04]456").unwrap();
    assert_eq!(load(None).lines[0].t, 4.);
    assert_eq!(
        load(Some(r#"{"source":"edit","plain":"789"}"#.into())).plain,
        "789"
    );
}

#[test]
fn lyrics_lookup_rejects_mismatched_names_and_editions() {
    let mut item = serde_json::json!({"artistName":"test","trackName":"A (Official Video)","duration":180,"syncedLyrics":"[00:00]123"});
    assert!(matched(&item, "A", "Test", 184.).is_some());
    assert!(matched(&item, "A", "Test", 185.).is_none());
    assert!(matched(&item, "A", "Other", 180.).is_none());
    item["trackName"] = Value::String("A (Live)".into());
    assert!(matched(&item, "A", "test", 180.).is_none());
}
