use super::*;
use crate::{
    catalog::{self, Catalog},
    library::Source,
};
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

// Read the word timings created by MORA's existing local transcription cache.
fn transcript(dir: &Path, track: &Track) -> Option<Sheet> {
    #[derive(Deserialize)]
    struct Transcript {
        version: String,
        lines: Vec<Word>,
        words: Vec<Word>,
    }
    let hash = &track.hash;
    if hash.len() != 64 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let file = dir
        .join("cache/stems")
        .join(hash)
        .join("hdemucs-v1/lyrics.json");
    let raw: Transcript = serde_json::from_str(&read_file(&file, LIMIT * 4)?).ok()?;
    if raw.version != "whisper-words-1"
        || !raw.words.is_sorted_by(|a, b| a.t <= b.t)
        || raw.words.iter().chain(&raw.lines).any(|w| {
            w.t < 0.
                || w.end <= w.t
                || w.text.trim().is_empty()
                || (track.duration > 0. && w.end > track.duration as f64 + 1.)
        })
    {
        return None;
    }
    let mut sheet = Sheet {
        source: Some("whisper".into()),
        ..Default::default()
    };
    let mut words = raw.words.into_iter().peekable();
    for row in raw.lines {
        while words.peek().is_some_and(|w| w.t < row.t - 0.01) {
            words.next();
        }
        let mut line = Line {
            t: row.t,
            text: row.text,
            words: vec![],
        };
        while words.peek().is_some_and(|w| w.end <= row.end + 0.01) {
            line.words.push(words.next()?);
        }
        if !line.words.is_empty() {
            sheet.lines.push(line);
        }
    }
    sheet.plain = sheet
        .lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    (!sheet.lines.is_empty()).then_some(sheet)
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
        let folder = dir.join("cache/lyrics");
        for key in keys(t) {
            if let Some(data) = read_file(&folder.join(format!("{key}.json")), LIMIT * 4)
                .and_then(|raw| stored(&raw))
            {
                return Some(data);
            }
        }
        if let Some(sheet) = transcript(dir, t) {
            return Some(sheet);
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

fn lead_artist(name: &str) -> &str {
    static MORE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)[,;&]|\s+(?:feat|ft)\.?\s+").unwrap());
    MORE.split(name).next().unwrap_or_default().trim()
}

fn matched(row: &Value, title: &str, artist: &str, duration: f32) -> Option<Sheet> {
    let normalized = |s: &str| {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect::<String>()
    };
    if normalized(&clean(row["trackName"].as_str()?)) != normalized(title)
        || normalized(lead_artist(row["artistName"].as_str()?)) != normalized(artist)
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

// A local filename or private Subsonic title must not be sent to a public
// service simply because the user opened the player.
pub fn automatic(t: &Track) -> bool {
    matches!(
        t.source,
        Source::Spotify(_)
            | Source::Remote(
                Catalog::Yandex | Catalog::SoundCloud | Catalog::Music | Catalog::YouTube,
                _
            )
    )
}

async fn fetch(request: reqwest::RequestBuilder) -> Result<Value> {
    let r = request
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .map_err(|e| e.without_url())
        .context(crate::i18n::tr("LRCLIB недоступен", "LRCLIB unavailable"))?;
    if r.status() == 404 {
        return Ok(Value::Null);
    }
    ensure!(
        r.status().is_success(),
        "{}", crate::i18n::format_tr!("LRCLIB недоступен (HTTP {})", "LRCLIB unavailable (HTTP {})",
        r.status().as_u16()
    ));
    catalog::read_json(r).await
}

fn editions(rows: &Value, title: &str, artist: &str) -> Vec<(String, Sheet)> {
    let mut choices: Vec<(String, Sheet)> = Vec::new();
    for row in rows.as_array().into_iter().flatten() {
        let Some(mut sheet) = matched(row, title, artist, 0.) else { continue };
        if choices.iter().any(|(_, prev)| prev.lrc == sheet.lrc && prev.plain == sheet.plain) {
            continue;
        }
        let album = row["albumName"].as_str().filter(|s| !s.is_empty()).unwrap_or("LRCLIB");
        let duration = row["duration"].as_f64().unwrap_or_default().round() as u32;
        let timing = if sheet.lines.is_empty() {
            crate::i18n::tr("Текст", "Plain")
        } else {
            crate::i18n::tr("Синхронный", "Synced")
        };
        sheet.source = Some("lrclib-choice".into());
        choices.push((format!("{timing} · {}:{:02} · {album}", duration / 60, duration % 60), sheet));
    }
    choices
}

pub async fn alternatives(track: &Track) -> Result<Vec<(String, Sheet)>> {
    let title = clean(&track.title);
    let artist = lead_artist(&track.artist);
    ensure!(!title.is_empty() && !artist.is_empty(), "{}", crate::i18n::tr("Для поиска нужны название и исполнитель", "Search requires a title and artist"));
    let query = [("track_name", title.as_str()), ("artist_name", artist)];
    let rows = fetch(catalog::client()?.get("https://lrclib.net/api/search").query(&query)).await?;
    Ok(editions(&rows, &title, artist))
}

#[test]
fn explicit_lyric_choices_keep_distinct_timings_and_exclude_other_tracks() {
    let mut row = serde_json::json!({"artistName":"A","trackName":"B","duration":155,"syncedLyrics":"[00:02]123"});
    let mut rows = vec![row.clone(), row.clone()];
    row["syncedLyrics"] = "[00:04]123".into();
    rows.push(row.clone());
    row["artistName"] = "C".into();
    rows.push(row);
    let choices = editions(&Value::Array(rows),"B","A");
    assert_eq!(choices.len(), 2);
    assert_eq!(choices[1].1.lines[0].t, 4.);
}

pub async fn search(t: &Track, token: Option<&str>) -> Result<Option<Sheet>> {
    if let (Source::Remote(Catalog::Yandex, id), Some(token)) = (&t.source, token)
        && let Ok(Ok(Some(sheet))) = tokio::time::timeout(
            Duration::from_secs(7),
            catalog::yandex::lyrics::lookup(id, token),
        )
        .await
    {
        return Ok(Some(sheet));
    }
    let title = clean(&t.title);
    let artist = lead_artist(&t.artist);
    ensure!(
        !title.is_empty() && !artist.is_empty() && !matches!(artist, "Локальный файл" | "Local file"),
        "{}", crate::i18n::tr("Для поиска нужны название и исполнитель", "Search requires a title and artist")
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
fn legacy_yandex_album_cache_is_visible_to_a_new_catalogue_track() {
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("cache/lyrics");
    std::fs::create_dir_all(&cache).unwrap();
    let t = Catalog::Yandex.track("201:39", "Пример").unwrap();
    let path = cache.join("remote_yandex_201_39.json");
    let payload =
        br#"{"version":4,"lyrics":{"status":"synced","source":"yandex","lrc":"[00:02]123"}}"#;
    std::fs::write(&path, payload).unwrap();
    let load = |t| local(t, Some(dir.path()), None, None);
    let sheet = load(&t).unwrap();
    assert_eq!(sheet.source.as_deref(), Some("yandex"));
    assert_eq!(sheet.lines[0].t, 2.);
    assert!(load(&Catalog::Yandex.track("202:39", "Пример").unwrap()).is_none());
    assert_eq!(std::fs::read(path).unwrap(), payload);
}

#[test]
fn opening_a_public_track_can_lookup_lyrics_but_private_metadata_stays_local() {
    assert!(automatic(
        &Catalog::Yandex.track("201:39", "Пример").unwrap()
    ));
    assert!(automatic(
        &Catalog::SoundCloud.track("201", "Пример").unwrap()
    ));
    assert!(!automatic(
        &Catalog::Subsonic.track("201", "Пример").unwrap()
    ));
    assert!(!automatic(&Track::new(
        "one".into(),
        Source::File("private.wav".into()),
        "Пример".into()
    )));
}

#[test]
fn lyrics_lookup_rejects_mismatched_names_and_editions() {
    let mut item = serde_json::json!({"artistName":"test","trackName":"A (Official Video)","duration":180,"syncedLyrics":"[00:00]123"});
    assert!(matched(&item, "A", "Test", 184.).is_some());
    item["artistName"] = Value::String("Test feat. XYZ".into());
    assert!(matched(&item, "A", "Test", 180.).is_some());
    assert!(matched(&item, "A", "Test", 185.).is_none());
    assert!(matched(&item, "A", "Other", 180.).is_none());
    item["trackName"] = Value::String("A (Live)".into());
    assert!(matched(&item, "A", "test", 180.).is_none());
}
