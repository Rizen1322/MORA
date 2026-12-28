use super::*;
use reqwest::Method;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Track,
    Artist,
    Album,
    Playlist,
}

impl Kind {
    fn key(self) -> &'static str {
        match self {
            Self::Track => "track",
            Self::Artist => "artist",
            Self::Album => "album",
            Self::Playlist => "playlist",
        }
    }
}

#[derive(Clone)]
pub struct Card {
    pub kind: Kind,
    pub url: String,
    pub title: String,
    pub caption: String,
    pub image: Option<String>,
}

#[derive(Clone)]
pub enum View {
    Home,
    Query(String, Option<Kind>),
    Detail(Card),
}

#[derive(Default)]
pub struct Results {
    pub tracks: Vec<Track>,
    pub cards: Vec<Card>,
    pub best: Option<Kind>,
    pub more: bool,
    pub artist: Option<Card>,
    pub popular: usize,
}

pub(super) fn image(v: &Value) -> Option<String> {
    [
        &v["cover"]["uri"],
        &v["cover"]["itemsUri"][0],
        &v["coverUri"],
        &v["ogImage"],
        &v["image"],
    ]
    .into_iter()
    .chain(rows(&v["covers"]).iter().map(|cover| &cover["uri"]))
    .filter_map(Value::as_str)
    .find_map(|uri| {
        let path = uri
            .trim_start_matches("https://")
            .trim_start_matches("//")
            .replace("%%", "400x400");
        let url = cover(
            &format!("https://{path}"),
            &["yandex.net", "yandex.ru", "yastatic.net"],
        )?;
        let lower = url.to_ascii_lowercase();
        (!lower.contains(['?', '#'])
            && !lower.contains("/get-mp3/")
            && ![".mp3", ".flac", ".wav", ".aac", ".m3u8", ".ogg"]
                .iter()
                .any(|ext| lower.ends_with(ext)))
        .then_some(url)
    })
}

fn number(v: &Value) -> Option<String> {
    id_string(v).filter(|s| links::number(s))
}

fn card(v: &Value, kind: Kind) -> Option<Card> {
    let title = v[if kind == Kind::Artist {
        "name"
    } else {
        "title"
    }]
    .as_str()?
    .trim();
    if title.is_empty() || !v["error"].is_null() {
        return None;
    }
    let (path, caption) = match kind {
        Kind::Artist => (
            format!("artist/{}", number(&v["id"])?),
            crate::i18n::tr("Исполнитель", "Artist").into(),
        ),
        Kind::Album => {
            let artist = v["artists"][0]["name"].as_str().unwrap_or(crate::i18n::tr("Альбом", "Album"));
            let caption = number(&v["year"])
                .map_or_else(|| artist.to_string(), |year| format!("{artist} · {year}"));
            (format!("album/{}", number(&v["id"])?), caption)
        }
        Kind::Playlist => {
            let uid = number(&v["owner"]["uid"]).or_else(|| number(&v["uid"]))?;
            let author = v["owner"]["name"]
                .as_str()
                .or_else(|| v["owner"]["login"].as_str())
                .unwrap_or(crate::i18n::tr("Плейлист", "Playlist"));
            (
                format!("users/{uid}/playlists/{}", number(&v["kind"])?),
                author.into(),
            )
        }
        Kind::Track => return None,
    };
    Some(Card {
        kind,
        url: format!("https://music.yandex.ru/{path}"),
        title: title.into(),
        caption,
        image: image(v),
    })
}

fn has_more(section: &Value, page: u32, requested: u32, len: usize) -> bool {
    let count = |key: &str| {
        let v = section.get(key).or_else(|| section["pager"].get(key))?;
        v.as_u64().or_else(|| v.as_str()?.parse().ok())
    };
    let size = count("perPage")
        .filter(|v| *v > 0)
        .unwrap_or(requested.into());
    if size == 0 || len == 0 {
        return false;
    }
    if let Some(total) = count("total") {
        (u64::from(page) + 1).saturating_mul(size) < total
    } else {
        requested > 0 && len as u64 >= size
    }
}

const TRACK_PAGE: u32 = 50;
const ALBUM_PAGE: u32 = 20;

pub(super) async fn artist_tracks(
    c: &Client,
    a: &Accounts,
    id: &str,
    page: u32,
) -> Result<Results> {
    let req = api(c, a, Method::GET, &format!("artists/{id}/tracks"))?
        .query(&[("page", page), ("page-size", TRACK_PAGE)]);
    let data = result(req).await?;
    Ok(artist_page(&data, Kind::Track, page))
}

pub async fn releases(a: &Accounts, artist: &Card, page: u32) -> Result<Results> {
    let id = artist_id(artist)?;
    let c = client()?;
    let req = api(&c, a, Method::GET, &format!("artists/{id}/direct-albums"))?
        .query(&[("page", page), ("page-size", ALBUM_PAGE)])
        .query(&[("sort-by", "year")]);
    let data = result(req).await?;
    Ok(artist_page(&data, Kind::Album, page))
}

fn artist_id(item: &Card) -> Result<&str> {
    item.url
        .rsplit('/')
        .next()
        .filter(|v| links::number(v))
        .context(crate::i18n::tr("Некорректный ID исполнителя", "Invalid artist ID"))
}

fn artist_page(data: &Value, kind: Kind, page: u32) -> Results {
    let mut out = Results::default();
    if kind == Kind::Track {
        let tracks = rows(&data["tracks"]);
        out.tracks = tracks.iter().filter_map(track).collect();
        out.more = has_more(data, page, TRACK_PAGE, tracks.len());
    } else {
        let albums = rows(&data["albums"]);
        out.cards = albums.iter().filter_map(|v| card(v, Kind::Album)).collect();
        out.more = has_more(data, page, ALBUM_PAGE, albums.len());
    }
    out
}

fn parse(v: &Value, filter: Option<Kind>, page: u32) -> Results {
    let mut out = Results::default();
    for kind in [Kind::Track, Kind::Artist, Kind::Album, Kind::Playlist] {
        if filter.is_some_and(|f| f != kind) {
            continue;
        }
        let section = &v[format!("{}s", kind.key())];
        let mut values: Vec<_> = rows(&section["results"]).iter().collect();
        out.more |= has_more(section, page, 0, values.len());
        if matches!(kind, Kind::Album | Kind::Playlist) {
            values.sort_by_key(|r| std::cmp::Reverse(r["likesCount"].as_u64().unwrap_or_default()));
        }
        let best = &v["best"]["result"];
        let promote = filter.is_none() && page == 0 && v["best"]["type"] == kind.key();
        if kind == Kind::Track {
            out.tracks = values.into_iter().filter_map(track).collect();
            if promote && let Some(t) = track(best) {
                out.tracks.retain(|other| other.id != t.id);
                out.tracks.insert(0, t);
                out.best = Some(kind);
            }
        } else {
            let first = out.cards.len();
            out.cards
                .extend(values.into_iter().filter_map(|r| card(r, kind)));
            if promote && let Some(item) = card(best, kind) {
                out.cards.retain(|other| other.url != item.url);
                out.cards.insert(first, item);
                out.best = Some(kind);
            }
        }
    }
    out
}

fn home_cards(tracks: &[Value], landing: &Value) -> Vec<Card> {
    let mut found = HashSet::new();
    let mut cards = Vec::new();
    for (field, kind) in [("artists", Kind::Artist), ("albums", Kind::Album)] {
        cards.extend(
            tracks
                .iter()
                .flat_map(|t| rows(&t[field]))
                .filter_map(|v| card(v, kind))
                .filter(|item| found.insert(item.url.clone()))
                .take(8),
        );
    }
    cards.extend(
        rows(&landing["blocks"])
            .iter()
            .flat_map(|block| rows(&block["entities"]))
            .filter_map(|e| {
                let data = &e["data"];
                card(data.get("data").unwrap_or(data), Kind::Playlist)
            })
            .filter(|item| found.insert(item.url.clone()))
            .take(12),
    );
    cards
}

async fn home(c: &Client, a: &Accounts) -> Result<Results> {
    let uid = user_id(c, a).await?;
    let likes = api(c, a, Method::GET, &format!("users/{uid}/likes/tracks"))?;
    let landing = api(c, a, Method::GET, "landing3")?
        .query(&[("blocks", "personalplaylists,new-releases,chart")]);
    let (likes, landing) = tokio::join!(result(likes), result(landing));
    let ids = Likes::parse(&likes?, crate::store::now())?;
    let ids = &ids.ids[..ids.ids.len().min(20)];
    let raw = if ids.is_empty() {
        Value::Null
    } else {
        result(api(c, a, Method::POST, "tracks")?.form(&[("track-ids", ids.join(","))])).await?
    };
    Ok(Results {
        tracks: links::ordered(ids, rows(&raw)),
        cards: home_cards(rows(&raw), &landing.unwrap_or_default()),
        ..Default::default()
    })
}

#[derive(Default)]
pub struct Discovery {
    pub albums: Vec<Card>,
    pub tracks: Vec<Track>,
}

fn parse_new_releases(raw: &Value, albums_raw: &Value) -> Vec<Card> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for v in rows(&raw["newReleases"]) {
        if let Some(id) = number(v)
            && seen.insert(id.clone())
        {
            ids.push(id);
            if ids.len() >= 16 {
                break;
            }
        }
    }
    let mut by_id = std::collections::HashMap::new();
    for v in rows(albums_raw) {
        if let Some(id) = number(&v["id"])
            && let Some(c) = card(v, Kind::Album)
        {
            by_id.insert(id, c);
        }
    }
    ids.into_iter().filter_map(|id| by_id.remove(&id)).collect()
}

fn parse_chart(raw: &Value) -> Vec<Track> {
    let mut seen = HashSet::new();
    let mut tracks = Vec::new();
    for row in rows(&raw["chart"]["tracks"]) {
        let item = row.get("track").filter(|v| v.is_object()).unwrap_or(row);
        if let Some(t) = track(item)
            && seen.insert(t.id.clone())
        {
            tracks.push(t);
            if tracks.len() >= 20 {
                break;
            }
        }
    }
    tracks
}

pub async fn discovery(accounts: &Accounts) -> Result<Discovery> {
    let c = client()?;
    let releases_fut = async {
        let req = api(&c, accounts, Method::GET, "landing3/new-releases")?;
        let raw = result(req).await?;
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        for v in rows(&raw["newReleases"]) {
            if let Some(id) = number(v)
                && seen.insert(id.clone())
            {
                ids.push(id);
                if ids.len() >= 16 {
                    break;
                }
            }
        }
        if ids.is_empty() {
            return Ok::<_, anyhow::Error>(Vec::new());
        }
        let albums_req =
            api(&c, accounts, Method::POST, "albums")?.form(&[("album-ids", ids.join(","))]);
        let albums_raw = result(albums_req).await?;
        Ok(parse_new_releases(&raw, &albums_raw))
    };
    let chart_fut = async {
        let req = api(&c, accounts, Method::GET, "landing3/chart")?;
        let raw = result(req).await?;
        Ok::<_, anyhow::Error>(parse_chart(&raw))
    };
    let (albums, tracks) = tokio::join!(releases_fut, chart_fut);
    let albums = albums.unwrap_or_default();
    let tracks = tracks.unwrap_or_default();
    if albums.is_empty() && tracks.is_empty() {
        anyhow::bail!("{}", crate::i18n::tr("Яндекс Музыка не вернула новинки и чарт", "Yandex Music returned no new releases or charts"));
    }
    Ok(Discovery { albums, tracks })
}

pub async fn load(accounts: &Accounts, view: View, page: u32) -> Result<Results> {
    let c = client()?;
    match view {
        View::Home => home(&c, accounts).await,
        View::Query(q, _) if Url::parse(&q).is_ok() || Catalog::Yandex.valid_id(&q) => {
            Ok(Results {
                tracks: search(&c, accounts, &q).await?,
                ..Default::default()
            })
        }
        View::Query(q, kind) => {
            let v = result(api(&c, accounts, Method::GET, "search")?.query(&[
                ("text", q.as_str()),
                ("type", kind.map_or("all", Kind::key)),
                ("page", &page.to_string()),
                ("playlist-in-best", "true"),
            ]))
            .await?;
            Ok(parse(&v, kind, page))
        }
        View::Detail(item) if item.kind == Kind::Artist => {
            let id = artist_id(&item)?;
            let brief = async {
                if page != 0 {
                    return None;
                }
                result(
                    api(
                        &c,
                        accounts,
                        Method::GET,
                        &format!("artists/{id}/brief-info"),
                    )
                    .ok()?,
                )
                .await
                .ok()
            };
            let (data, info) = tokio::join!(artist_tracks(&c, accounts, id, page), brief);
            let mut out = data?;
            if let Some(info) = info {
                if let Some(mut artist) = card(&info["artist"], Kind::Artist)
                    && artist.url == item.url
                {
                    if let Some(listeners) = info["stats"]["lastMonthListeners"]
                        .as_u64()
                        .or_else(|| info["artist"]["listeners"].as_u64())
                    {
                        artist.caption = crate::i18n::format_tr!("{listeners} слушателей в месяц", "{listeners} monthly listeners");
                    }
                    if artist.image.is_none() {
                        artist.image = item.image;
                    }
                    out.artist = Some(artist);
                }
                let mut popular: Vec<_> = rows(
                    info.get("popularTracks")
                        .unwrap_or(&info["artist"]["popularTracks"]),
                )
                .iter()
                .filter_map(track)
                .take(30)
                .collect();
                if !popular.is_empty() {
                    // Brief-info often omits artwork present in the full track list.
                    for t in popular.iter_mut().filter(|t| t.cover.is_none()) {
                        if let Some(full) = out.tracks.iter().find(|full| full.id == t.id) {
                            t.cover.clone_from(&full.cover);
                        }
                    }
                    popular.append(&mut out.tracks);
                    out.tracks = popular;
                }
                for (field, kind) in [("albums", Kind::Album), ("similarArtists", Kind::Artist)] {
                    out.cards
                        .extend(rows(&info[field]).iter().filter_map(|v| card(v, kind)));
                }
            }
            let mut seen = HashSet::new();
            out.tracks.retain(|t| seen.insert(t.id.clone()));
            if page == 0 {
                out.popular = out.tracks.len().min(5);
            }
            Ok(out)
        }
        View::Detail(item) => Ok(Results {
            tracks: links::open(&c, accounts, &Url::parse(&item.url)?).await?,
            ..Default::default()
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn artist_pages_use_total_with_missing_page_size_and_fall_back_to_full_batches() {
        let mut count = 0;
        for page in 0..3 {
            let start = 50 * page;
            let tracks: Vec<_> = (start..(start + 50).min(123))
                .map(|id| json!({"id":id+1,"title":"Test"}))
                .collect();
            let data = artist_page(
                &json!({"tracks":tracks,"pager":{"total":"123"}}),
                Kind::Track,
                page,
            );
            assert_eq!(data.more, page < 2);
            count += data.tracks.len();
        }
        assert_eq!(count, 123);
        let albums: Vec<_> = (0..20).map(|id| json!({"id":id+1,"title":"A"})).collect();
        let data = artist_page(&json!({"albums":albums}), Kind::Album, 0);
        assert!(data.more);
        assert_eq!(data.cards.len(), 20);
        assert!(
            !artist_page(
                &json!({"albums":albums,"pager":{"total":60,"perPage":20}}),
                Kind::Album,
                2
            )
            .more
        );
        assert!(!artist_page(&json!({"tracks":[],"pager":{"total":500}}), Kind::Track, 1).more);
    }

    #[test]
    fn search_types_promote_best_without_duplicates_and_use_the_correct_pager() {
        let v = json!({
            "best":{"type":"artist","result":{"id":2,"name":"Second"}},
            "artists":{"results":[{"id":1,"name":"First"},{"id":2,"name":"Second"}],"total":3,"perPage":2},
            "tracks":{"results":[{"id":7,"title":"Fixture"}],"pager":{"total":1,"perPage":20}},
            "albums":{"results":[{"id":4,"title":"A","likesCount":1},{"id":3,"title":"B","likesCount":8}]},
            "playlists":{"results":[{"owner":{"uid":10},"kind":40,"title":"List"},{"owner":{"uid":"../"},"kind":1,"title":"invalid"}]}
        });
        let result = parse(&v, None, 0);
        assert!(result.more);
        assert_eq!(result.best, Some(Kind::Artist));
        assert_eq!(result.tracks.len(), 1);
        assert_eq!(
            result
                .cards
                .iter()
                .map(|c| c.title.as_str())
                .collect::<Vec<_>>(),
            ["Second", "First", "B", "A", "List"]
        );
        assert_eq!(
            result.cards.last().unwrap().url,
            "https://music.yandex.ru/users/10/playlists/40"
        );
        let tracks = parse(&v, Some(Kind::Track), 0);
        assert!(tracks.cards.is_empty() && !tracks.more);
        let artists = parse(&v, Some(Kind::Artist), 1);
        assert!(artists.tracks.is_empty() && !artists.more);
        assert_eq!(artists.cards[0].title, "First");
    }

    #[test]
    fn home_keeps_unique_artist_album_and_playlist_cards_and_only_public_art() {
        let fixture = json!({"artists":[{"name":"Someone","id":9,"cover":{"uri":"avatars.yandex.net/get-test/%%"}}],"albums":[{"id":"7","title":"A","coverUri":"localhost/a"}]});
        let landing = json!({"blocks":[{"entities":[{"data":{"data":{"owner":{"uid":"1"},"kind":2,"title":"P","coverUri":"api.yandex.net/get-mp3/file"}}}]}]});
        let cards = home_cards(&[fixture.clone(), fixture], &landing);
        assert_eq!(cards.len(), 3);
        assert_eq!(
            cards[0].image.as_deref(),
            Some("https://avatars.yandex.net/get-test/400x400")
        );
        assert!(cards[1].image.is_none() && cards[2].image.is_none());
    }

    #[test]
    fn discovery_parses_new_releases_and_chart_with_dedup_and_order() {
        let raw = json!({"newReleases": [12, 10, 12, "bad", "../"]});
        let albums = json!([
            {"id": 10, "title": "First", "artists": [{"name": "A"}], "year": 2025},
            {"id": 12, "title": "Second", "artists": [{"name": "B"}], "year": 2026}
        ]);
        let cards = parse_new_releases(&raw, &albums);
        assert_eq!(
            cards.iter().map(|c| c.title.as_str()).collect::<Vec<_>>(),
            ["Second", "First"]
        );

        let chart = json!({"chart": {"tracks": [
            {"track": {"id": 101, "title": "One", "artists": [{"name": "X"}]}},
            {"id": 100, "title": "Two", "artists": [{"name": "Y"}]},
            {"track": {"id": 101, "title": "One Dup", "artists": [{"name": "X"}]}}
        ]}});
        let tracks = parse_chart(&chart);
        assert_eq!(
            tracks.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(),
            ["One", "Two"]
        );
    }
}
