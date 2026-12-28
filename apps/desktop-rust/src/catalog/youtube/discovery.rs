//! Public YouTube Music home shelves. Only validated playlist IDs can be opened.
use super::*;

pub(crate) struct Playlist {
    pub id: String,
    pub title: String,
    pub caption: String,
    pub image: Option<String>,
}

pub(crate) struct Shelf {
    pub title: String,
    pub items: Vec<Playlist>,
}

fn card(v: &Value) -> Option<Playlist> {
    let v = v
        .get("musicTwoRowItemRenderer")
        .or_else(|| v.get("musicResponsiveListItemRenderer"))?;
    let column =
        |i: usize| &v["flexColumns"][i]["musicResponsiveListItemFlexColumnRenderer"]["text"];
    let title = v.get("title").unwrap_or_else(|| column(0));
    let id = [v, &title["runs"][0]].into_iter().find_map(|node| {
        let endpoint = &node["navigationEndpoint"];
        if let Some(browse) = endpoint["browseEndpoint"]["browseId"].as_str() {
            return browse.strip_prefix("VL");
        }
        let watch = &endpoint["watchEndpoint"];
        endpoint["watchPlaylistEndpoint"]["playlistId"]
            .as_str()
            .or_else(|| {
                if watch["videoId"].is_string() {
                    return None;
                }
                watch["playlistId"].as_str()
            })
    })?;
    if !(2..=128).contains(&id.len())
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return None;
    }
    let title = text(title);
    let thumbnail_node = v.get("thumbnailRenderer").unwrap_or(&v["thumbnail"]);
    let image = thumbnail(&thumbnail_node["musicThumbnailRenderer"]["thumbnail"]);
    let caption = text(v.get("subtitle").unwrap_or_else(|| column(1)));
    (!title.trim().is_empty()).then(|| Playlist {
        id: id.into(),
        title,
        caption,
        image,
    })
}

fn shelves(data: &Value, fallback_title: &str) -> Vec<Shelf> {
    let mut shelves = vec![];
    let mut seen = HashSet::new();
    let mut stack = vec![&data["contents"]];
    while let Some(node) = stack.pop() {
        if let Some(s) = node
            .get("musicCarouselShelfRenderer")
            .or_else(|| node.get("musicShelfRenderer"))
            .or_else(|| node.get("gridRenderer"))
        {
            let items: Vec<_> = rows(s.get("items").unwrap_or(&s["contents"]))
                .iter()
                .filter_map(card)
                .filter(|p| seen.insert(p.id.clone()))
                .take(18)
                .collect();
            if items.is_empty() {
                continue;
            }
            let title = text(&s["header"]["musicCarouselShelfBasicHeaderRenderer"]["title"]);
            shelves.push(Shelf {
                title: if title.trim().is_empty() {
                    fallback_title.into()
                } else {
                    title
                },
                items,
            });
            if shelves.len() == 2 {
                break;
            }
        } else if let Some(a) = node.as_array() {
            stack.extend(a.iter().rev());
        } else if let Some(o) = node.as_object() {
            stack.extend(o.values().rev());
        }
    }
    shelves
}

pub(crate) async fn load(mood: Option<&str>) -> Result<Vec<Shelf>> {
    let client = client()?;
    let hits = crate::i18n::tr("Все хиты", "All hits");
    let load = async {
        if mood.is_none()
            && let Ok(Ok(data)) = tokio::time::timeout(
                Duration::from_secs(5),
                request(&client, "browse", json!({"browseId":"FEmusic_home"})),
            )
            .await
        {
            let sections = shelves(&data, hits);
            if !sections.is_empty() {
                return Ok(sections);
            }
        }
        let title = mood.unwrap_or(hits);
        let data = request(
            &client,
            "search",
            json!({"query":title,"params":"Eg-KAQwIABAAGAAgACgBMABqChAEEAMQCRAFEAo%3D"}),
        )
        .await?;
        let sections = shelves(&data, title);
        ensure!(
            !sections.is_empty(),
            "{}",
            crate::i18n::tr("Нет доступных плейлистов", "No playlists available")
        );
        Ok(sections)
    };
    tokio::time::timeout(Duration::from_secs(12), load).await?
}

#[test]
fn discovery_shelves_accept_only_playlist_cards_and_trusted_artwork() {
    let card = |id: &str, url: &str| {
        json!({"musicTwoRowItemRenderer":{
            "title":{"runs":[{"text":"Playlist"}]},
            "subtitle":{"runs":[{"text":"Artist"}]},
            "navigationEndpoint":{"browseEndpoint":{"browseId":id}},
            "thumbnailRenderer":{"musicThumbnailRenderer":{"thumbnail":{"thumbnails":[{"url":url}]}}}
        }})
    };
    let valid = card("VLPL-1", "https://i.ytimg.com/img.jpg");
    let data = json!({"contents":[{"musicCarouselShelfRenderer":{
        "header":{"musicCarouselShelfBasicHeaderRenderer":{"title":{"runs":[{"text":"Hits"}]}}},
        "contents":[valid, valid,card("MPRE123",""),card("VL?wrong","")]}},
        {"musicShelfRenderer":{"contents":[card("VLPL-2","https://other.invalid/img.jpg")]}}]});
    let result = shelves(&data, "More");
    assert_eq!(result.len(), 2);
    assert_eq!(result[0].title, "Hits");
    assert_eq!(result[0].items.len(), 1);
    assert_eq!(result[0].items[0].id, "PL-1");
    assert!(result[0].items[0].image.is_some());
    assert!(result[1].items[0].image.is_none());
}

#[test]
fn playlist_search_accepts_watch_links_but_not_track_queues() {
    let entry = |id: &str| {
        json!({"musicResponsiveListItemRenderer":{
            "navigationEndpoint":{"watchPlaylistEndpoint":{"playlistId":id}},
            "flexColumns":[{"musicResponsiveListItemFlexColumnRenderer":{"text":{"simpleText":"List"}}}]
        }})
    };
    assert_eq!(card(&entry("PL_123")).unwrap().id, "PL_123");
    assert!(card(&entry("../bad")).is_none());
    assert!(
        card(&json!({"musicTwoRowItemRenderer":{
            "title":{"simpleText":"Video"},
            "navigationEndpoint":{"watchEndpoint":{"videoId":"abcdefghijk","playlistId":"PL_123"}}
        }}))
        .is_none()
    );
}
