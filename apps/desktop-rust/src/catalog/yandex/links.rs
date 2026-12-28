use super::*;
use std::collections::HashMap;

#[derive(Debug, PartialEq)]
enum Link {
    Track(String),
    Album(String),
    Artist(String),
    Playlist(String),
}
pub(super) fn number(s: &str) -> bool {
    !s.is_empty() && s.len() <= 24 && s.bytes().all(|c| c.is_ascii_digit())
}
fn playlist_id(s: &str) -> bool {
    let uuid = match s.split_once('.') {
        Some((prefix, id))
            if prefix.len() == 2 && prefix.bytes().all(|c| c.is_ascii_alphabetic()) =>
        {
            id
        }
        _ => s,
    };
    uuid.len() == 36 && uuid.as_bytes()[8] == b'-' && Catalog::Yandex.valid_id(uuid)
}
fn parse(url: &Url) -> Result<Link> {
    ensure!(
        allowed(
            url,
            &[
                "music.yandex.ru",
                "music.yandex.com",
                "music.yandex.kz",
                "music.yandex.by",
                "music.yandex.uz",
                "music.yandex.ua"
            ]
        ),
        "{}", crate::i18n::tr("Нужна ссылка Яндекс Музыки", "Enter a Yandex Music link")
    );
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    Ok(match parts.as_slice() {
        ["track", id] if Catalog::Yandex.valid_id(id) => Link::Track(id.to_string()),
        ["album", album, "track", id]
            if number(album) && !id.contains(':') && Catalog::Yandex.valid_id(id) =>
        {
            Link::Track(format!("{id}:{album}"))
        }
        ["album", album] if number(album) => Link::Album(album.to_string()),
        ["artist", id] | ["artist", id, "tracks" | "albums"] if number(id) => {
            Link::Artist(id.to_string())
        }
        ["playlists", id] if playlist_id(id) => Link::Playlist(format!("playlist/{id}")),
        ["users", owner, "playlists", kind]
            if number(kind)
                && (1..=64).contains(&owner.len())
                && owner
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_')) =>
        {
            Link::Playlist(format!("users/{owner}/playlists/{kind}"))
        }
        _ => bail!("{}", crate::i18n::tr("Нужна ссылка на трек, альбом, исполнителя или плейлист Яндекс Музыки", "Enter a Yandex Music track, album, artist or playlist link")),
    })
}
fn lookup<'a>(items: &'a HashMap<String, &'a Value>, id: &str) -> Option<Track> {
    let (key, album) = id
        .split_once(':')
        .map_or((id, None), |(key, a)| (key, Some(a)));
    edition(items.get(key)?, album)
}
fn index(items: &[Value]) -> HashMap<String, &Value> {
    items
        .iter()
        .filter_map(|t| Some((id_string(&t["id"])?.split(':').next()?.to_owned(), t)))
        .collect()
}
pub(super) fn ordered(ids: &[String], items: &[Value]) -> Vec<Track> {
    let by_id = index(items);
    ids.iter().filter_map(|id| lookup(&by_id, id)).collect()
}
fn playlist_ids(v: &Value) -> Result<Vec<String>> {
    let items = v["tracks"].as_array().context(crate::i18n::tr("Нет состава плейлиста", "Playlist contents unavailable"))?;
    ensure!(
        items.len() <= 10_000
            && v["trackCount"]
                .as_u64()
                .is_none_or(|n| n == items.len() as u64),
        "{}", crate::i18n::tr("Состав плейлиста получен не целиком", "Incomplete playlist contents")
    );
    Ok(items
        .iter()
        .filter_map(|row| {
            let id = id_string(&row["id"]).or_else(|| id_string(&row["track"]["id"]))?;
            let album = id_string(&row["albumId"]).filter(|_| !id.contains(':'));
            let id = album.map_or_else(|| id.clone(), |a| format!("{id}:{a}"));
            Catalog::Yandex.valid_id(&id).then_some(id)
        })
        .collect())
}
async fn playlist(c: &Client, accounts: &Accounts, v: Value) -> Result<Vec<Track>> {
    let ids = playlist_ids(&v)?;
    let records: Vec<_> = rows(&v["tracks"])
        .iter()
        .filter_map(|r| r.get("track").filter(|t| t["title"].is_string()).cloned())
        .collect();
    let by_id = index(&records);
    let mut missing = vec![];
    let mut seen = HashSet::new();
    let mut known = HashMap::new();
    for id in &ids {
        if !seen.insert(id) {
            continue;
        }
        if let Some(t) = lookup(&by_id, id) {
            known.insert(id.clone(), t);
        } else {
            missing.push(id.clone())
        }
    }
    for chunk in missing.chunks(100) {
        for t in details(c, accounts, chunk).await? {
            if let Source::Remote(_, id) = &t.source {
                known
                    .entry(id.split(':').next().unwrap().to_string())
                    .or_insert_with(|| t.clone());
                known.insert(id.clone(), t);
            }
        }
    }
    Ok(ids.iter().filter_map(|id| known.get(id).cloned()).collect())
}
pub(crate) fn artist_card(query: &str) -> Option<catalogue::Card> {
    let url = Url::parse(query).ok()?;
    let Link::Artist(id) = parse(&url).ok()? else {
        return None;
    };
    Some(catalogue::Card {
        kind: catalogue::Kind::Artist,
        url: format!("https://music.yandex.ru/artist/{id}"),
        title: crate::i18n::tr("Исполнитель", "Artist").into(),
        caption: crate::i18n::tr("Исполнитель", "Artist").into(),
        image: None,
    })
}

fn album_tracks(album: &Value, id: &str) -> Vec<Track> {
    // with-tracks may omit the parent album in individual volume entries.
    let metadata =
        json!({"id":id,"title":album["title"],"year":album["year"],"genre":album["genre"]});
    let image = catalogue::image(album);
    rows(&album["volumes"])
        .iter()
        .flat_map(rows)
        .filter_map(|row| {
            let mut t = if rows(&row["albums"])
                .iter()
                .any(|a| id_string(&a["id"]).as_deref() == Some(id))
            {
                edition(row, Some(id))?
            } else {
                let mut item = row.as_object()?.clone();
                item.insert("albums".into(), json!([metadata]));
                edition(&Value::Object(item), Some(id))?
            };
            if t.album.is_empty() {
                t.album = album["title"].as_str().unwrap_or_default().into();
            }
            if t.cover.is_none() {
                t.cover = image.clone();
            }
            Some(t)
        })
        .collect()
}

pub(super) async fn open(c: &Client, accounts: &Accounts, url: &Url) -> Result<Vec<Track>> {
    let get = |path: &str| api(c, accounts, reqwest::Method::GET, path);
    match parse(url)? {
        Link::Track(id) => details(c, accounts, &[id]).await,
        Link::Album(id) => {
            let album = result(get(&format!("albums/{id}/with-tracks"))?).await?;
            Ok(album_tracks(&album, &id))
        }
        Link::Artist(id) => {
            let mut tracks = Vec::new();
            let mut known = HashSet::new();
            for page in 0..1000 {
                let batch = catalogue::artist_tracks(c, accounts, &id, page).await?;
                let before = tracks.len();
                let empty = batch.tracks.is_empty();
                tracks.extend(
                    batch
                        .tracks
                        .into_iter()
                        .filter(|t| known.insert(t.id.clone())),
                );
                if !batch.more || (!empty && tracks.len() == before) {
                    break;
                }
            }
            Ok(tracks)
        }
        Link::Playlist(path) => playlist(c, accounts, result(get(&path)?).await?).await,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn album_volumes_keep_their_parent_cover_and_missing_edition_metadata() {
        let tracks = album_tracks(
            &json!({"id":"3","title":"Релиз","coverUri":"avatars.yandex.net/get-test/%%",
            "volumes":[[{"id":"7","title":"Intro","albums":[{"id":3}]}],
                [{"id":8,"title":"B"},{"id":"9","title":"C","cover":{"uri":"//avatars.yandex.net/other/%%"}}]]}),
            "3",
        );
        assert_eq!(tracks.len(), 3);
        for (i, t) in tracks.iter().enumerate() {
            assert_eq!(t.album, "Релиз");
            assert_eq!(
                t.source,
                Source::Remote(Catalog::Yandex, format!("{}:3", i + 7))
            );
            let image = if i < 2 { "get-test" } else { "other" };
            assert_eq!(
                t.cover.as_ref().unwrap(),
                &format!("https://avatars.yandex.net/{image}/400x400")
            );
        }
        for suffix in ["", "/tracks", "/albums/?foo=1"] {
            let card = artist_card(&format!("https://music.yandex.ru/artist/72{suffix}")).unwrap();
            assert!(card.url.ends_with("/artist/72"));
        }
        assert!(artist_card("https://example.invalid/artist/72").is_none());
    }
    #[test]
    fn playlist_links_use_the_same_identifiers_as_the_importer() {
        let link = |s: &str| parse(&Url::parse(&format!("https://music.yandex.ru/{s}")).unwrap());
        assert_eq!(
            link("album/724/track/1?utm_source=x").unwrap(),
            Link::Track("1:724".into())
        );
        assert_eq!(
            link("users/ya.user/playlists/331/").unwrap(),
            Link::Playlist("users/ya.user/playlists/331".into())
        );
        let id = "lk.2351beea-b13e-49ef-a787-f83bc6675180";
        assert_eq!(
            link(&format!("playlists/{id}")).unwrap(),
            Link::Playlist(format!("playlist/{id}"))
        );
        for s in [
            "users/%2e%2e/playlists/12",
            "album/12/track/x",
            "playlists/123",
            "artist/9%2fother",
        ] {
            assert!(link(s).is_err())
        }
        assert!(parse(&Url::parse("https://music.yandex.ru.invalid/album/1").unwrap()).is_err());
    }
    #[tokio::test]
    async fn preserve_repeated_items_and_exact_editions_with_out_of_order_details() {
        let a = json!({"id":8,"title":"Test","version":"Live","artists":[{"id":"456","name":"A"}],"albums":[{"id":2,"title":"Other"},{"id":3,"title":"Live"}]});
        let b = json!({"id":4,"title":"Second"});
        let mut v = json!({"trackCount":3,"tracks":[{"id":8,"albumId":3,"track":a},{"track":b},{"id":8,"albumId":"3"}]});
        let ids = playlist_ids(&v).unwrap();
        let items = ordered(&ids, &[b, a]);
        let actual = playlist(&client().unwrap(), &Accounts::default(), v.clone())
            .await
            .unwrap();
        for tracks in [items, actual] {
            assert_eq!(tracks.len(), 3);
            assert_eq!(
                tracks[0].source,
                Source::Remote(Catalog::Yandex, "8:3".into())
            );
            assert_eq!(tracks[0].album, "Live");
            assert_eq!(tracks[0].title, "Test (Live)");
            assert_eq!(tracks[0].yandex_artist.as_deref(), Some("456"));
            assert_eq!(tracks[1].title, "Second");
            assert_eq!(tracks[0].source, tracks[2].source);
        }
        v["trackCount"] = json!(4);
        assert!(playlist_ids(&v).is_err());
    }
}
