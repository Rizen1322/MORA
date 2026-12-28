//! Parse playlist exports as metadata only. In particular, paths and links
//! inside a playlist are never opened, fetched or handed to a decoder.
//! Parse playlist exports as metadata only. In particular, paths and links
//! inside a playlist are never opened, fetched or handed to a decoder.
use super::{Item, LIMIT};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{io::Read, path::Path};

const BYTES: u64 = 8 << 20;

pub(super) fn read(path: &Path) -> Result<(String, Vec<Item>)> {
    let file = std::fs::File::open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= BYTES,
        "{}", crate::i18n::tr("Выберите файл плейлиста до 8 МиБ", "Choose a playlist file up to 8 MiB")
    );
    let mut text = String::new();
    file.take(BYTES + 1)
        .read_to_string(&mut text)
        .context(crate::i18n::tr("Нужен текстовый файл в UTF-8", "Choose a UTF-8 text file"))?;
    ensure!(text.len() <= BYTES as usize, "{}", crate::i18n::tr("Файл больше 8 МиБ", "File exceeds 8 MiB"));
    parse(path, &text)
}

fn parse(path: &Path, text: &str) -> Result<(String, Vec<Item>)> {
    let mut name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(crate::i18n::tr("Импорт", "Import"))
        .to_string();
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let text = text.trim_start_matches('\u{feff}').trim_start();
    let rows = if matches!(ext.as_str(), "m3u" | "m3u8") || text.starts_with("#EXTM3U") {
        m3u(text, path, &mut name)
    } else if ext == "json" || text.starts_with(['[', '{']) {
        json(text, &mut name)?
    } else if ext == "txt"
        && !text
            .lines()
            .next()
            .unwrap_or_default()
            .contains([',', ';', '\t'])
    {
        text.lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .take(LIMIT + 1)
            .map(split)
            .collect()
    } else {
        csv(text)?
    };
    ensure!(!rows.is_empty(), "{}", crate::i18n::tr("В файле не нашлось треков", "No tracks found in file"));
    Ok((name.chars().take(200).collect(), rows))
}

fn duration(s: &str, ms: bool) -> f32 {
    let s = s.trim();
    let n = if s.contains(':') {
        s.split(':')
            .try_fold(0_f32, |t, p| Some(60. * t + p.parse::<f32>().ok()?))
            .unwrap_or_default()
    } else {
        let n = s.parse().unwrap_or_default();
        if ms || n > 10_000. { n / 1000. } else { n }
    };
    if n.is_finite() { n.max(0.) } else { 0. }
}

pub(super) fn pasted(text: &str) -> Vec<Item> {
    text.lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(split)
        .filter(|t| !t.title.is_empty())
        .take(LIMIT + 1)
        .collect()
}

fn split(text: &str) -> Item {
    let (artist, title) = [" - ", " — ", " – ", "\t"]
        .into_iter()
        .find_map(|sep| text.split_once(sep))
        .unwrap_or(("", text));
    Item {
        artist: artist.trim().into(),
        title: title.trim().into(),
        ..Item::default()
    }
}

fn m3u(text: &str, path: &Path, name: &mut String) -> Vec<Item> {
    let mut items = vec![];
    let mut pending = None;
    for line in text.lines().map(str::trim) {
        if let Some(title) = line.strip_prefix("#PLAYLIST:") {
            if !title.trim().is_empty() {
                *name = title.trim().into();
            }
        } else if let Some((length, title)) = line
            .strip_prefix("#EXTINF:")
            .and_then(|s| s.split_once(','))
        {
            let mut item = split(title);
            item.duration = duration(length.split_whitespace().next().unwrap_or_default(), false);
            pending = Some(item);
        } else if !line.is_empty() && !line.starts_with('#') {
            let filename = line.rsplit(['/', '\\']).next().unwrap_or(line);
            let mut item = pending.take().unwrap_or_default();
            if item.title.is_empty() {
                let title = filename.rsplit_once('.').map_or(filename, |(stem, _)| stem);
                let fallback = split(title);
                item.title = fallback.title;
                item.artist = fallback.artist;
            }
            item.key = if line.starts_with("file://") {
                reqwest::Url::parse(line)
                    .ok()
                    .and_then(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default()
            } else if line.contains("://") || line.starts_with("spotify:") {
                line.into()
            } else {
                path.with_file_name(line).to_string_lossy().into_owned()
            };
            items.push(item);
            if items.len() > LIMIT {
                break;
            }
        }
    }
    items
}

fn json(text: &str, name: &mut String) -> Result<Vec<Item>> {
    let data: Value =
        serde_json::from_str(text).context(crate::i18n::tr("Не удалось разобрать JSON-файл плейлиста", "Could not parse playlist JSON"))?;
    if let Some(title) = data["name"].as_str().filter(|s| !s.trim().is_empty()) {
        *name = title.trim().into();
    }
    let entries = [
        &data,
        &data["items"],
        &data["tracks"],
        &data["tracks"]["items"],
    ]
    .into_iter()
    .find_map(Value::as_array)
    .context(crate::i18n::tr("Нужен массив треков в tracks или items", "Expected a track array in tracks or items"))?;
    // In a MORA backup the track table is unique, but the playlist order
    // references its keys once per occurrence, including repeated tracks.
    let rows = if data["format"] == "mora-playlists" {
        let lists = data["playlists"]
            .as_array()
            .context(crate::i18n::tr("Нет списка плейлистов", "Missing playlist list"))?;
        ensure!(lists.len() == 1, "{}", crate::i18n::tr("Выберите файл одного плейлиста MORA", "Choose a single MORA playlist file"));
        let by_id: std::collections::HashMap<_, _> = entries
            .iter()
            .filter_map(|row| row["key"].as_str().map(|key| (key, row)))
            .collect();
        if let Some(title) = lists[0]["name"].as_str().filter(|s| !s.trim().is_empty()) {
            *name = title.trim().into();
        }
        lists[0]["tracks"]
            .as_array()
            .context(crate::i18n::tr("В плейлисте нет списка треков", "Missing track list in playlist"))?
            .iter()
            .take(LIMIT + 1)
            .map(|id| {
                id.as_str()
                    .and_then(|id| by_id.get(id).copied())
                    .context(crate::i18n::tr("В файле нет указанного трека", "Track missing from file"))
            })
            .collect::<Result<Vec<_>>>()?
    } else {
        entries.iter().collect()
    };
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let t = row.get("track").or_else(|| row.get("item")).unwrap_or(row);
            let field = |names: &[&str]| {
                names
                    .iter()
                    .find_map(|k| t[*k].as_str())
                    .unwrap_or_default()
                    .trim()
            };
            let title = field(&["title", "name", "trackName", "track_name"]);
            if title.is_empty() {
                return None;
            }
            let artist = t["artists"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|s| s["name"].as_str().or_else(|| s.as_str()))
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_else(|| field(&["artist", "artistName", "artist_name"]).into());
            let d = t
                .get("duration")
                .or_else(|| t.get("duration_ms"))
                .or_else(|| t.get("durationMs"));
            let length = d
                .map(|x| {
                    x.as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| x.to_string())
                })
                .unwrap_or_default();
            Some(Item {
                title: title.into(),
                artist,
                key: field(&["uri", "trackUri", "track_uri", "id", "key"]).into(),
                duration: duration(&length, t.get("duration").is_none()),
                album: t["album"]["name"]
                    .as_str()
                    .unwrap_or_else(|| field(&["album", "albumName"]))
                    .into(),
            })
        })
        .take(LIMIT + 1)
        .collect())
}

fn csv(text: &str) -> Result<Vec<Item>> {
    let head = text.lines().next().unwrap_or_default();
    let separator = b";\t,"
        .iter()
        .copied()
        .max_by_key(|sep| head.bytes().filter(|b| b == sep).count())
        .unwrap();
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(separator)
        .trim(csv::Trim::All)
        .flexible(true)
        .from_reader(text.as_bytes());
    let keys: Vec<_> = reader
        .headers()?
        .iter()
        .map(|s| s.to_lowercase().replace('_', " "))
        .collect();
    let col = |names: &[&str]| names.iter().find_map(|s| keys.iter().position(|k| k == s));
    let title = col(&[
        "track name",
        "title",
        "track title",
        "название трека",
        "название",
        "трек",
        "track",
        "name",
    ])
    .context(crate::i18n::tr("В CSV нет колонки с названием трека", "Missing track title column in CSV"))?;
    let artist = col(&[
        "artist name(s)",
        "artist name",
        "artist",
        "artists",
        "исполнитель",
        "исполнители",
        "артист",
    ]);
    let album = col(&["album name", "album", "альбом"]);
    let key = col(&["track uri", "spotify uri", "uri", "id"]);
    let length = keys
        .iter()
        .position(|s| s.contains("duration") || s.contains("длительность"));
    let ms = length.is_some_and(|i| keys[i].contains("ms") || keys[i].contains("мс"));
    let mut items = vec![];
    for record in reader.records() {
        let r = record?;
        let get = |i: Option<usize>| i.and_then(|j| r.get(j)).unwrap_or_default();
        let title = get(Some(title));
        if !title.is_empty() {
            items.push(Item {
                title: title.into(),
                artist: get(artist).into(),
                album: get(album).into(),
                key: get(key).into(),
                duration: duration(get(length), ms),
            });
        }
        if items.len() > LIMIT {
            break;
        }
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exportify_and_localized_csv_keep_quoted_fields_and_order() {
        let (_, tracks) = parse(Path::new("x.csv"), "\u{feff}Album Name,Artist Name(s),Track Name,Duration (ms)\r\nA,\"x,y\",\"10 \"\"B\"\"\nC\",3200\r\nB,y,20,60000").unwrap();
        assert_eq!(tracks[0].title, "10 \"B\"\nC");
        assert_eq!(tracks[0].artist, "x,y");
        assert_eq!(tracks[0].duration, 3.2);
        assert_eq!(tracks[1].duration, 60.);
        let (_, tracks) = parse(
            Path::new("x.csv"),
            "Название;Исполнитель;Длительность\nТест 1;Пример;1:02:03",
        )
        .unwrap();
        assert_eq!(tracks[0].duration, 3723.);
    }

    #[test]
    fn json_accepts_wrapped_rows_and_mixed_artist_shapes() {
        let (name, tracks) = parse(Path::new("x.json"), r#"{"name":"A","tracks":{"items":[{"track":{"name":"B","artists":["x",{"name":"y"}],"duration_ms":999}},{"title":"Z","duration":"2:03"}]}}"#).unwrap();
        assert_eq!(name, "A");
        assert_eq!(tracks[0].artist, "x, y");
        assert_eq!(tracks[0].duration, 0.999);
        assert_eq!(tracks[1].duration, 123.);
        assert!(parse(Path::new("x.json"), "{}").is_err());
    }

    #[test]
    fn m3u_reads_metadata_and_paths_as_text_only() {
        let (name, tracks) = parse(Path::new("x.m3u8"), "#EXTM3U\n#PLAYLIST:Тест\n#EXTINF:41,А - Б - В\nnot-present.mp3\n#EXTINF:41,А - Б - В\nnot-present.mp3\nz\\x - y.wav").unwrap();
        assert_eq!(name, "Тест");
        assert_eq!(tracks.len(), 3);
        assert_eq!(tracks[0].duration, 41.);
        assert_eq!(tracks[1].title, "Б - В");
        assert_eq!(tracks[2].artist, "x");
        assert_eq!(tracks[2].title, "y");
    }

    #[test]
    fn mora_backup_resolves_track_keys_in_playlist_order_with_repeats() {
        let source = r#"{
        "format":"mora-playlists", "version":1,
        "tracks":[{"key":"a","title":"Тест A"},{"key":"b","title":"Тест B"}],
        "playlists":[{"name":"Пример","tracks":["b","a","b"]}]
    }"#;
        let (name, items) = parse(Path::new("test.json"), source).unwrap();
        assert_eq!(name, "Пример");
        assert_eq!(
            items.iter().map(|t| t.key.as_str()).collect::<Vec<_>>(),
            ["b", "a", "b"]
        );
        assert!(
            parse(
                Path::new("test.json"),
                &source.replace("\"a\",\"b\"", "\"missing\",\"b\"")
            )
            .is_err()
        );
    }
}
