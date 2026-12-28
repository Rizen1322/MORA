use super::*;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Chip {
    pub title: String,
    pub params: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Card {
    pub title: String,
    pub subtitle: String,
    pub playlist_id: String,
    pub cover: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Shelf {
    pub title: String,
    pub cards: Vec<Card>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Feed {
    pub chips: Vec<Chip>,
    pub shelves: Vec<Shelf>,
}

fn valid_playlist_id(id: &str) -> bool {
    (2..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn card_from_two_row(v: &Value) -> Option<Card> {
    let title = text(&v["title"]).trim().to_owned();
    if title.is_empty() {
        return None;
    }
    let browse_id = v
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .and_then(Value::as_str);
    let watch_id = v
        .pointer("/navigationEndpoint/watchPlaylistEndpoint/playlistId")
        .and_then(Value::as_str);
    let raw_id = browse_id
        .map(|s| s.strip_prefix("VL").unwrap_or(s))
        .or(watch_id)?;
    if !valid_playlist_id(raw_id) {
        return None;
    }
    let subtitle = text(&v["subtitle"]).trim().to_owned();
    let cover = thumbnail(&v["thumbnailRenderer"]["musicThumbnailRenderer"]["thumbnail"]);
    Some(Card {
        title,
        subtitle,
        playlist_id: raw_id.to_owned(),
        cover,
    })
}

pub fn parse_feed(v: &Value) -> Feed {
    let section_list = v
        .pointer("/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer");
    let Some(section_list) = section_list else {
        return Feed::default();
    };
    let mut chips = Vec::new();
    for entry in rows(&section_list["header"]["chipCloudRenderer"]["chips"]) {
        let renderer = &entry["chipCloudChipRenderer"];
        let title = text(&renderer["text"]).trim().to_owned();
        let params = renderer
            .pointer("/navigationEndpoint/browseEndpoint/params")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if !title.is_empty() && !params.is_empty() {
            chips.push(Chip { title, params });
        }
    }

    let mut shelves = Vec::new();
    for entry in rows(&section_list["contents"]) {
        let Some(carousel) = entry.get("musicCarouselShelfRenderer") else {
            continue;
        };
        let title = text(&carousel["header"]["musicCarouselShelfBasicHeaderRenderer"]["title"])
            .trim()
            .to_owned();
        if title.is_empty() {
            continue;
        }
        let cards: Vec<Card> = rows(&carousel["contents"])
            .iter()
            .filter_map(|item| item.get("musicTwoRowItemRenderer").and_then(card_from_two_row))
            .collect();
        if !cards.is_empty() {
            shelves.push(Shelf { title, cards });
        }
    }
    Feed { chips, shelves }
}

pub async fn fetch(params: Option<String>) -> Result<Feed> {
    let c = client()?;
    let mut body = json!({ "browseId": "FEmusic_home" });
    if let Some(p) = params {
        body["params"] = Value::String(p);
    }
    let v = request(&c, "browse", body).await?;
    Ok(parse_feed(&v))
}

pub async fn open_playlist(playlist_id: String) -> Result<Vec<Track>> {
    ensure!(
        valid_playlist_id(&playlist_id),
        "{}",
        crate::i18n::tr("Некорректный плейлист YouTube", "Invalid YouTube playlist")
    );
    let c = client()?;
    playlist::open(&c, Catalog::Music, &playlist_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chips_and_playlist_shelves_from_femuisc_home() {
        let v = json!({
            "contents": {
                "singleColumnBrowseResultsRenderer": {
                    "tabs": [{
                        "tabRenderer": {
                            "content": {
                                "sectionListRenderer": {
                                    "header": {
                                        "chipCloudRenderer": {
                                            "chips": [{
                                                "chipCloudChipRenderer": {
                                                    "text": { "runs": [{ "text": "Заряд энергии" }] },
                                                    "navigationEndpoint": { "browseEndpoint": { "params": "ggMPOg1uX1JOQWZFeDByc2Jm" } }
                                                }
                                            }]
                                        }
                                    },
                                    "contents": [{
                                        "musicCarouselShelfRenderer": {
                                            "header": {
                                                "musicCarouselShelfBasicHeaderRenderer": {
                                                    "title": { "runs": [{ "text": "Все хиты" }] }
                                                }
                                            },
                                            "contents": [{
                                                "musicTwoRowItemRenderer": {
                                                    "title": { "runs": [{ "text": "Pop Gold" }] },
                                                    "subtitle": { "runs": [{ "text": "Alicia Keys, Ed Sheeran" }] },
                                                    "navigationEndpoint": { "browseEndpoint": { "browseId": "VLRDCLAK5uy_k" } },
                                                    "thumbnailRenderer": {
                                                        "musicThumbnailRenderer": {
                                                            "thumbnail": { "thumbnails": [{ "url": "https://lh3.googleusercontent.com/cover.jpg" }] }
                                                        }
                                                    }
                                                }
                                            }]
                                        }
                                    }]
                                }
                            }
                        }
                    }]
                }
            }
        });

        let feed = parse_feed(&v);
        assert_eq!(feed.chips.len(), 1);
        assert_eq!(feed.chips[0].title, "Заряд энергии");
        assert_eq!(feed.chips[0].params, "ggMPOg1uX1JOQWZFeDByc2Jm");
        assert_eq!(feed.shelves.len(), 1);
        assert_eq!(feed.shelves[0].title, "Все хиты");
        assert_eq!(feed.shelves[0].cards[0].title, "Pop Gold");
        assert_eq!(feed.shelves[0].cards[0].playlist_id, "RDCLAK5uy_k");
        assert_eq!(
            feed.shelves[0].cards[0].cover.as_deref(),
            Some("https://lh3.googleusercontent.com/cover.jpg")
        );
    }
}
