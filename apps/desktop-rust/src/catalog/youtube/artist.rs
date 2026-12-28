use super::*;
use crate::catalog::yandex::catalogue::{Card, Kind, Results};
use crate::i18n::tr;

const PREFIX: &str = "https://music.youtube.com/";
fn valid(id: &str) -> bool {
    (3..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(super) fn channel(id: &str) -> bool {
    id.starts_with("UC") && valid(id)
}

pub(crate) fn card(name: &str, id: Option<&str>) -> Card {
    Card {
        kind: Kind::Artist,
        url: id
            .filter(|id| channel(id))
            .map_or_else(String::new, |id| format!("{PREFIX}channel/{id}")),
        title: name.into(),
        caption: tr("Исполнитель", "Artist").into(),
        image: None,
    }
}

fn artwork(item: &Value) -> Option<String> {
    let thumb = item.get("thumbnailRenderer").unwrap_or(&item["thumbnail"]);
    thumbnail(&thumb["musicThumbnailRenderer"]["thumbnail"])
        .or_else(|| thumbnail(&thumb["croppedSquareThumbnailRenderer"]["thumbnail"]))
}

fn parse_page(v: &Value, mut current: Card) -> Results {
    let artist = current.kind == Kind::Artist;
    let mut out = Results::default();
    let mut album_artist = String::new();
    let mut seen = HashSet::from([current.url.clone()]);
    let mut stack = vec![&v["contents"], &v["header"]];
    while let Some(node) = stack.pop() {
        if let Some(h) = node
            .get("musicImmersiveHeaderRenderer")
            .or_else(|| node.get("musicVisualHeaderRenderer"))
            .or_else(|| node.get("musicResponsiveHeaderRenderer"))
        {
            current.image = artwork(h).or(current.image);
            let name = text(&h["title"]);
            if !name.is_empty() {
                current.title = name;
            }
            album_artist = text(&h["straplineTextOne"]);
            let subtitle = text(h.get("monthlyListenerCount").unwrap_or(&h["subtitle"]));
            if !subtitle.is_empty() {
                current.caption = subtitle;
            }
        } else if let Some(s) = node
            .get("musicShelfRenderer")
            .or_else(|| node.get("musicPlaylistShelfRenderer"))
        {
            for item in rows(&s["contents"]) {
                if let Some(t) = row(&item["musicResponsiveListItemRenderer"], Catalog::Music)
                    && seen.insert(t.id.clone())
                {
                    out.tracks.push(t);
                }
            }
        } else if let Some(item) = node.get("musicTwoRowItemRenderer") {
            if !artist {
                continue;
            }
            let Some(id) = [&item["title"]["runs"][0], item]
                .into_iter()
                .filter_map(|node| {
                    node["navigationEndpoint"]["browseEndpoint"]["browseId"].as_str()
                })
                .find(|s| valid(s))
            else {
                continue;
            };
            let title = text(&item["title"]);
            if title.is_empty() {
                continue;
            }
            let mut next = if channel(id) {
                card(&title, Some(id))
            } else if id.starts_with("MPRE") {
                Card {
                    kind: Kind::Album,
                    url: format!("{PREFIX}browse/{id}"),
                    title,
                    caption: text(&item["subtitle"]),
                    image: None,
                }
            } else {
                continue;
            };
            if seen.insert(next.url.clone()) {
                next.image = artwork(item);
                out.cards.push(next);
            }
        } else if let Some(a) = node.as_array() {
            stack.extend(a.iter().rev());
        } else if let Some(o) = node.as_object() {
            stack.extend(o.values().rev());
        }
    }
    for t in &mut out.tracks {
        if artist && t.artist.is_empty() {
            t.artist.clone_from(&current.title);
            if let Some(id) = current.url.rsplit('/').next().filter(|id| channel(id)) {
                t.artist_links.push((t.artist.clone(), id.into()));
            }
        } else if !artist {
            t.album.clone_from(&current.title);
            if t.artist.is_empty() {
                t.artist.clone_from(&album_artist);
            }
            if t.cover.is_none() {
                t.cover.clone_from(&current.image);
            }
        }
    }
    if artist {
        out.popular = 5;
    }
    out.artist = Some(current);
    out
}

async fn read(c: &Client, mut current: Card) -> Result<Results> {
    let message = tr(
        "Страница YouTube Music недоступна",
        "YouTube Music page unavailable",
    );
    if current.url.is_empty() && current.kind == Kind::Artist {
        let tracks = search(c, Catalog::Music, &current.title).await?;
        let name = current.title.to_lowercase();
        let mut ids = tracks
            .iter()
            .flat_map(|t| &t.artist_links)
            .filter(|(n, _)| n.to_lowercase() == name)
            .map(|(_, id)| id);
        if let Some(id) = ids.next().filter(|id| ids.all(|other| other == *id)) {
            current = card(&current.title, Some(id));
        } else {
            let tracks: Vec<_> = tracks
                .into_iter()
                .filter(|t| t.artist.split(", ").any(|s| s.to_lowercase() == name))
                .collect();
            ensure!(!tracks.is_empty(), "{message}");
            return Ok(Results {
                tracks,
                ..Default::default()
            });
        }
    }
    let id = current
        .url
        .strip_prefix(PREFIX)
        .and_then(|path| match current.kind {
            Kind::Artist => path.strip_prefix("channel/").filter(|id| channel(id)),
            Kind::Album => path
                .strip_prefix("browse/")
                .filter(|id| id.starts_with("MPRE") && valid(id)),
            _ => None,
        })
        .context(message)?;
    let v = request(c, "browse", json!({"browseId":id})).await?;
    let result = parse_page(&v, current);
    ensure!(
        !result.tracks.is_empty() || !result.cards.is_empty(),
        "{message}"
    );
    Ok(result)
}

pub(crate) async fn load(current: Card) -> Result<Results> {
    tokio::time::timeout(Duration::from_secs(12), read(&client()?, current))
        .await
        .context(tr(
            "YouTube Music не отвечает",
            "YouTube Music is not responding",
        ))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn artist_page_keeps_channel_links_and_scopes_releases() {
        let artist = json!({"text":"Guest","navigationEndpoint":{"browseEndpoint":{"browseId":"UCguest","browseEndpointContextSupportedConfigs":{"browseEndpointContextMusicConfig":{"pageType":"MUSIC_PAGE_TYPE_ARTIST"}}}}});
        let track = json!({"musicResponsiveListItemRenderer":{"playlistItemData":{"videoId":"abcdefghijk"},"flexColumns":[{"musicResponsiveListItemFlexColumnRenderer":{"text":{"simpleText":"Song"}}},{"musicResponsiveListItemFlexColumnRenderer":{"text":{"runs":[artist]}}}]}});
        let tile = |id: &str| json!({"musicTwoRowItemRenderer":{"title":{"simpleText":"Name"},"navigationEndpoint":{"browseEndpoint":{"browseId":id}}}});
        let page = json!({"header":{"musicImmersiveHeaderRenderer":{"title":{"simpleText":"Artist"},"thumbnail":{"musicThumbnailRenderer":{"thumbnail":{"thumbnails":[{"url":"https://i.ytimg.com/art"}]}}}}},
    "contents":[{"musicShelfRenderer":{"contents":[track,track]}},{"musicCarouselShelfRenderer":{"contents":[tile("MPREabc"),{"musicTwoRowItemRenderer":{"title":{"runs":[{"text":"Guest","navigationEndpoint":{"browseEndpoint":{"browseId":"UCguest"}}}]}}},tile("UCself"),tile("MPREabc"),tile("UC../bad")]}}]});
        let result = parse_page(&page, card("artist", Some("UCself")));
        assert!(result.artist.unwrap().image.is_some());
        assert_eq!(result.tracks.len(), 1);
        assert_eq!(
            result.tracks[0].artist_links,
            [("Guest".into(), "UCguest".into())]
        );
        assert_eq!(result.cards.len(), 2);
        assert_eq!(result.cards[1].kind, Kind::Artist);
        let album = parse_page(&page, result.cards[0].clone());
        assert_eq!(album.tracks[0].album, "Artist");
        assert!(album.cards.is_empty());
        assert!(card("a", Some("UCbad/path")).url.is_empty());
    }
}
