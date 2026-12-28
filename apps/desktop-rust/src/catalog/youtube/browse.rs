use super::*;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub title: String,
    pub subtitle: String,
    pub browse_id: String,
    pub cover: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct ArtistPage {
    pub name: String,
    pub browse_id: String,
    pub cover: Option<String>,
    pub tracks: Vec<Track>,
    pub releases: Vec<Release>,
}

#[derive(Clone, Debug, Default)]
pub struct AlbumPage {
    pub title: String,
    pub artist: String,
    pub year: String,
    #[allow(dead_code)]
    pub browse_id: String,
    pub cover: Option<String>,
    pub tracks: Vec<Track>,
}

fn valid_browse_id(id: &str) -> bool {
    (2..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn find_header<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    let mut stack = vec![v];
    while let Some(node) = stack.pop() {
        match node {
            Value::Array(a) => stack.extend(a.iter().rev()),
            Value::Object(o) => {
                for &k in keys {
                    if let Some(h) = o.get(k) {
                        return Some(h);
                    }
                }
                stack.extend(o.values().rev());
            }
            _ => {}
        }
    }
    None
}

pub fn parse_artist(v: &Value, browse_id: &str, fallback_name: &str) -> ArtistPage {
    let header = find_header(
        v,
        &["musicImmersiveHeaderRenderer", "musicVisualHeaderRenderer"],
    );
    let name = header
        .map(|h| text(&h["title"]).trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_name.to_owned());
    let cover = header.and_then(|h| {
        thumbnail(&h["thumbnail"]["musicThumbnailRenderer"]["thumbnail"])
            .or_else(|| thumbnail(&h["foregroundThumbnail"]["musicThumbnailRenderer"]["thumbnail"]))
    });

    let mut tracks = Vec::new();
    let mut releases = Vec::new();
    let mut seen_releases = HashSet::new();
    let contents = v.pointer(
        "/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents",
    );
    for section in rows(contents.unwrap_or(&Value::Null)) {
        if let Some(shelf) = section.get("musicShelfRenderer") {
            for item in rows(&shelf["contents"]) {
                if let Some(renderer) = item.get("musicResponsiveListItemRenderer")
                    && let Some(mut t) = row(renderer, Catalog::Music)
                {
                    if t.artist.is_empty() {
                        t.artist = name.clone();
                    }
                    tracks.push(t);
                }
            }
        } else if let Some(carousel) = section.get("musicCarouselShelfRenderer") {
            for item in rows(&carousel["contents"]) {
                let Some(two) = item.get("musicTwoRowItemRenderer") else {
                    continue;
                };
                let title = text(&two["title"]).trim().to_owned();
                if title.is_empty() {
                    continue;
                }
                let Some(bid) = two
                    .pointer("/navigationEndpoint/browseEndpoint/browseId")
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                if !(bid.starts_with("MPREb_")
                    || bid.starts_with("OLAK5uy_")
                    || bid.starts_with("FEmusic_"))
                    || !valid_browse_id(bid)
                    || !seen_releases.insert(bid.to_owned())
                {
                    continue;
                }
                let subtitle = text(&two["subtitle"]).trim().to_owned();
                let card_cover =
                    thumbnail(&two["thumbnailRenderer"]["musicThumbnailRenderer"]["thumbnail"]);
                releases.push(Release {
                    title,
                    subtitle,
                    browse_id: bid.to_owned(),
                    cover: card_cover,
                });
            }
        }
    }

    ArtistPage {
        name,
        browse_id: browse_id.to_owned(),
        cover,
        tracks,
        releases,
    }
}

pub fn parse_album(v: &Value, browse_id: &str) -> AlbumPage {
    let header = find_header(
        v,
        &["musicResponsiveHeaderRenderer", "musicDetailHeaderRenderer"],
    );
    let title = header
        .map(|h| text(&h["title"]).trim().to_owned())
        .unwrap_or_default();
    let artist = header
        .map(|h| {
            let s = text(&h["straplineTextOne"]).trim().to_owned();
            if !s.is_empty() {
                s
            } else {
                text(&h["subtitle"])
                    .split(" • ")
                    .nth(1)
                    .unwrap_or_default()
                    .trim()
                    .to_owned()
            }
        })
        .unwrap_or_default();
    let year = header
        .and_then(|h| {
            text(&h["subtitle"])
                .split(" • ")
                .find(|part| part.trim().len() == 4 && part.trim().bytes().all(|b| b.is_ascii_digit()))
                .map(|s| s.trim().to_owned())
        })
        .unwrap_or_default();
    let cover = header.and_then(|h| {
        thumbnail(&h["thumbnail"]["musicThumbnailRenderer"]["thumbnail"])
            .or_else(|| thumbnail(&h["thumbnail"]))
    });

    let mut tracks = parse(v, Catalog::Music, "");
    for t in &mut tracks {
        if (t.artist.is_empty() || duration(&t.artist) > 0.) && !artist.is_empty() {
            t.artist = artist.clone();
        }
        if t.album.is_empty() && !title.is_empty() {
            t.album = title.clone();
        }
        if t.cover.is_none() {
            t.cover = cover.clone();
        }
    }

    AlbumPage {
        title,
        artist,
        year,
        browse_id: browse_id.to_owned(),
        cover,
        tracks,
    }
}

pub async fn artist(browse_id: Option<String>, name: String) -> Result<ArtistPage> {
    let c = client()?;
    let id = match browse_id.filter(|id| valid_browse_id(id)) {
        Some(id) => id,
        None => {
            let res = request(
                &c,
                "search",
                json!({
                    "query": name,
                    "params": "EgWKAQIgAWoMEA4QChADEAQQCRAF"
                }),
            )
            .await?;
            let found = res
                .pointer("/contents")
                .and_then(|root| find_header(root, &["musicResponsiveListItemRenderer"]))
                .and_then(|r| {
                    r.pointer("/navigationEndpoint/browseEndpoint/browseId")
                        .and_then(Value::as_str)
                })
                .filter(|s| valid_browse_id(s))
                .context(crate::i18n::tr(
                    "Исполнитель не найден в YouTube Music",
                    "Artist not found on YouTube Music",
                ))?;
            found.to_owned()
        }
    };
    let v = request(&c, "browse", json!({ "browseId": id })).await?;
    Ok(parse_artist(&v, &id, &name))
}

pub async fn album(browse_id: String) -> Result<AlbumPage> {
    ensure!(
        valid_browse_id(&browse_id),
        "{}",
        crate::i18n::tr("Некорректный альбом YouTube", "Invalid YouTube album")
    );
    let c = client()?;
    let v = request(&c, "browse", json!({ "browseId": browse_id })).await?;
    Ok(parse_album(&v, &browse_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_youtube_artist_and_album_pages() {
        let artist_json = json!({
            "header": {
                "musicImmersiveHeaderRenderer": {
                    "title": { "runs": [{ "text": "BUSHIDO ZHO" }] },
                    "thumbnail": {
                        "musicThumbnailRenderer": {
                            "thumbnail": { "thumbnails": [{ "url": "https://lh3.googleusercontent.com/artist.jpg" }] }
                        }
                    }
                }
            },
            "contents": {
                "singleColumnBrowseResultsRenderer": {
                    "tabs": [{
                        "tabRenderer": {
                            "content": {
                                "sectionListRenderer": {
                                    "contents": [
                                        {
                                            "musicShelfRenderer": {
                                                "contents": [{
                                                    "musicResponsiveListItemRenderer": {
                                                        "playlistItemData": { "videoId": "abcdefghijk" },
                                                        "flexColumns": [
                                                            { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [{ "text": "KLIKI" }] } } },
                                                            { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [{ "text": "BUSHIDO ZHO • 2:18" }] } } }
                                                        ]
                                                    }
                                                }]
                                            }
                                        },
                                        {
                                            "musicCarouselShelfRenderer": {
                                                "contents": [{
                                                    "musicTwoRowItemRenderer": {
                                                        "title": { "runs": [{ "text": "NO BANG! HOLD ON!" }] },
                                                        "subtitle": { "runs": [{ "text": "Альбом • 2022" }] },
                                                        "navigationEndpoint": { "browseEndpoint": { "browseId": "MPREb_123456" } },
                                                        "thumbnailRenderer": {
                                                            "musicThumbnailRenderer": {
                                                                "thumbnail": { "thumbnails": [{ "url": "https://lh3.googleusercontent.com/album.jpg" }] }
                                                            }
                                                        }
                                                    }
                                                }]
                                            }
                                        }
                                    ]
                                }
                            }
                        }
                    }]
                }
            }
        });

        let artist_page = parse_artist(&artist_json, "UC_test", "Fallback");
        assert_eq!(artist_page.name, "BUSHIDO ZHO");
        assert_eq!(artist_page.tracks.len(), 1);
        assert_eq!(artist_page.tracks[0].title, "KLIKI");
        assert_eq!(artist_page.releases.len(), 1);
        assert_eq!(artist_page.releases[0].browse_id, "MPREb_123456");

        let album_json = json!({
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [{
                        "tabRenderer": {
                            "content": {
                                "sectionListRenderer": {
                                    "contents": [{
                                        "musicResponsiveHeaderRenderer": {
                                            "title": { "runs": [{ "text": "NO BANG! HOLD ON!" }] },
                                            "straplineTextOne": { "runs": [{ "text": "BUSHIDO ZHO" }] },
                                            "subtitle": { "runs": [{ "text": "Альбом • 2022" }] },
                                            "thumbnail": {
                                                "musicThumbnailRenderer": {
                                                    "thumbnail": { "thumbnails": [{ "url": "https://lh3.googleusercontent.com/album.jpg" }] }
                                                }
                                            }
                                        }
                                    }]
                                }
                            }
                        }
                    }],
                    "secondaryContents": {
                        "sectionListRenderer": {
                            "contents": [{
                                "musicShelfRenderer": {
                                    "contents": [{
                                        "musicResponsiveListItemRenderer": {
                                            "playlistItemData": { "videoId": "12345678901" },
                                            "flexColumns": [
                                                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [{ "text": "Vodila" }] } } },
                                                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [{ "text": "2:30" }] } } }
                                            ]
                                        }
                                    }]
                                }
                            }]
                        }
                    }
                }
            }
        });

        let album_page = parse_album(&album_json, "MPREb_123456");
        assert_eq!(album_page.title, "NO BANG! HOLD ON!");
        assert_eq!(album_page.artist, "BUSHIDO ZHO");
        assert_eq!(album_page.year, "2022");
        assert_eq!(album_page.tracks.len(), 1);
        assert_eq!(album_page.tracks[0].title, "Vodila");
        assert_eq!(album_page.tracks[0].artist, "BUSHIDO ZHO");
        assert_eq!(album_page.tracks[0].album, "NO BANG! HOLD ON!");
    }
}
