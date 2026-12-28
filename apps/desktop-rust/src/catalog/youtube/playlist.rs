use super::*;

pub(super) fn id(q: &str) -> Option<String> {
    let url = Url::parse(q).ok()?;
    if !allowed(&url, &["youtube.com"]) || url.path().trim_end_matches('/') != "/playlist" {
        return None;
    }
    let id = url.query_pairs().find(|(k, _)| k == "list")?.1;
    ((2..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')))
    .then(|| id.into_owned())
}

// Read only the playlist shelf. Related releases in side panels are not items.
fn shelf(v: &Value) -> Option<(&[Value], Option<&str>)> {
    let mut stack = vec![v];
    while let Some(node) = stack.pop() {
        match node {
            Value::Array(a) => stack.extend(a.iter().rev()),
            Value::Object(o) => {
                if let Some(items) = o
                    .get("appendContinuationItemsAction")
                    .and_then(|a| a["continuationItems"].as_array())
                {
                    return Some((items, None));
                }
                if let Some(s) = o
                    .get("musicPlaylistShelfRenderer")
                    .or_else(|| o.get("musicPlaylistShelfContinuation"))
                    .or_else(|| o.get("musicShelfContinuation"))
                {
                    let token =
                        s["continuations"][0]["nextContinuationData"]["continuation"].as_str();
                    return Some((rows(&s["contents"]), token));
                }
                stack.extend(o.values().rev());
            }
            _ => {}
        }
    }
    None
}

fn append(v: &Value, kind: Catalog, tracks: &mut Vec<Track>) -> Result<Option<String>> {
    let (items, mut continuation) = shelf(v).context(crate::i18n::tr("Плейлист YouTube недоступен", "YouTube playlist unavailable"))?;
    for entry in items {
        if let Some(item) = entry
            .get("musicResponsiveListItemRenderer")
            .or_else(|| entry.get("playlistPanelVideoRenderer"))
        {
            if let Some(track) = row(item, kind) {
                tracks.push(track)
            }
        } else if let Some(token) = entry
            .pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token")
            .and_then(Value::as_str)
        {
            continuation = Some(token);
        }
    }
    ensure!(tracks.len() <= 5000, "{}", crate::i18n::tr("В плейлисте больше 5000 треков", "Playlist exceeds 5,000 tracks"));
    Ok(continuation.filter(|s| !s.is_empty()).map(String::from))
}

pub(super) async fn open(c: &Client, kind: Catalog, id: &str) -> Result<Vec<Track>> {
    let mut tracks = Vec::new();
    let mut seen = HashSet::new();
    let mut body = json!({"browseId":format!("VL{id}")});
    loop {
        let v = request(c, "browse", body).await?;
        let Some(token) = append(&v, kind, &mut tracks)? else {
            return Ok(tracks);
        };
        ensure!(
            token.len() <= 16384 && seen.len() < 100 && seen.insert(token.clone()),
            "{}", crate::i18n::tr("Не удалось получить плейлист YouTube целиком", "Could not get the entire YouTube playlist")
        );
        body = json!({"continuation":token});
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn playlist_preserves_duplicates_short_tracks_and_fixed_durations_only_inside_shelf() {
        let url = "https://music.youtube.com/playlist?list=PL-example_1&feature=shared";
        assert_eq!(id(url).as_deref(), Some("PL-example_1"));
        assert!(id("https://youtube.com/watch?v=abcdefghijk&list=PL123").is_none());
        assert!(id("https://youtube.com.invalid/playlist?list=PL123").is_none());
        assert!(id("https://youtube.com/playlist?list=PL%2fother").is_none());
        let item = json!({"musicResponsiveListItemRenderer":{
          "playlistItemData":{"videoId":"abcdefghijk"},
          "flexColumns":[{"musicResponsiveListItemFlexColumnRenderer":{"text":{"simpleText":"Intro"}}},
            {"musicResponsiveListItemFlexColumnRenderer":{"text":{"simpleText":"Artist"}}},
            {"musicResponsiveListItemFlexColumnRenderer":{"text":{"simpleText":"Album"}}}],
          "fixedColumns":[{"musicResponsiveListItemFixedColumnRenderer":{"text":{"simpleText":"0:23"}}}]}});
        let v = json!({"contents":[item,{"musicPlaylistShelfRenderer":{"contents":[item,item,
            {"continuationItemRenderer":{"continuationEndpoint":{"continuationCommand":{"token":"next"}}}}]}}]});
        let mut tracks = vec![];
        assert_eq!(
            append(&v, Catalog::Music, &mut tracks).unwrap().as_deref(),
            Some("next")
        );
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].duration, 23.);
        assert_eq!(tracks[0].artist, "Artist");
        assert_eq!(tracks[0].album, "Album");
        let v = json!({"onResponseReceivedActions":[{"appendContinuationItemsAction":{"continuationItems":[item]}}]});
        assert_eq!(append(&v, Catalog::Music, &mut tracks).unwrap(), None);
        assert_eq!(tracks.len(), 3);
    }
}
