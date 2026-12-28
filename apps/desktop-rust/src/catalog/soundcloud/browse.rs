use super::*;

pub enum View {
    Query(String),
    Likes,
    Recent,
    Playlists,
    More(Cursor),
}
#[derive(Clone, Copy)]
enum Kind {
    Tracks,
    Playlists,
    Ordered,
}
#[derive(Clone)]
pub struct Cursor {
    url: Url,
    kind: Kind,
}
pub struct Page {
    pub tracks: Vec<Track>,
    pub lists: Vec<Playlist>,
    pub next: Option<Cursor>,
}

fn page(body: &Value, kind: Kind, base: &Url) -> Result<Page> {
    let mut tracks = vec![];
    let mut lists = vec![];
    let entries = rows(body.get("collection").unwrap_or(body));
    match kind {
        Kind::Tracks => tracks = parse(body),
        Kind::Ordered => tracks = entries.iter().filter_map(track).collect(),
        Kind::Playlists => {
            for v in entries {
                let Some(id) = id(v, "playlists") else {
                    continue;
                };
                let Some(name) = v["title"].as_str().map(str::trim).filter(|s| !s.is_empty())
                else {
                    continue;
                };
                lists.push(Playlist {
                    url: format!("soundcloud:playlists:{id}"),
                    name: name.chars().take(120).collect(),
                    count: v["track_count"].as_u64().unwrap_or_default(),
                });
            }
        }
    }
    let next = body["next_href"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| api_redirect(base, s))
        .transpose()?
        .filter(|url| url != base)
        .map(|url| Cursor { url, kind });
    Ok(Page {
        tracks,
        lists,
        next,
    })
}

fn collection(c: &Client, token: &str, urn: &str) -> Result<(RequestBuilder, Kind)> {
    let v = serde_json::json!({"urn":urn});
    let (path, kind) =
        if let Some(user) = id(&v, "users").filter(|_| urn.starts_with("soundcloud:users:")) {
            (
                format!("users/soundcloud:users:{user}/tracks"),
                Kind::Tracks,
            )
        } else if let Some(list) =
            id(&v, "playlists").filter(|_| urn.starts_with("soundcloud:playlists:"))
        {
            (
                format!("playlists/soundcloud:playlists:{list}/tracks"),
                Kind::Ordered,
            )
        } else {
            bail!(
                "{}",
                crate::i18n::tr("Неверная ссылка SoundCloud", "Invalid SoundCloud link")
            )
        };
    Ok((
        api(c, token, &path).query(&[("access", "playable"), ("linked_partitioning", "true")]),
        kind,
    ))
}

pub(super) async fn fetch_page(c: &Client, token: &str, view: View) -> Result<Page> {
    tokio::time::timeout(Duration::from_secs(12), request_page(c, token, view))
        .await
        .context(crate::i18n::tr(
            "SoundCloud не ответил вовремя",
            "SoundCloud timed out",
        ))?
}

async fn request_page(c: &Client, token: &str, view: View) -> Result<Page> {
    use Kind::*;
    let paging = [("limit", "100"), ("linked_partitioning", "true")];
    let (request, kind) = match view {
        View::More(cursor) => (
            c.get(cursor.url)
                .header("Authorization", format!("OAuth {token}")),
            cursor.kind,
        ),
        View::Likes => (
            api(c, token, "me/likes/tracks")
                .query(&paging)
                .query(&[("access", "playable")]),
            Tracks,
        ),
        View::Playlists => (
            api(c, token, "me/playlists")
                .query(&paging)
                .query(&[("show_tracks", "false")]),
            Playlists,
        ),
        View::Recent => (
            api(c, token, "me/recently-played/tracks").query(&[("access", "playable")]),
            Ordered,
        ),
        View::Query(q) if q.starts_with("soundcloud:") => collection(c, token, &q)?,
        View::Query(q)
            if Url::parse(&q)
                .ok()
                .is_some_and(|url| allowed(&url, &["soundcloud.com"])) =>
        {
            let data = resolve(c, token, &q).await?;
            let group = match data["kind"].as_str() {
                Some("user") => "users",
                Some("playlist") => "playlists",
                _ => {
                    return page(
                        &data,
                        Tracks,
                        &Url::parse("https://api.soundcloud.com/resolve")?,
                    );
                }
            };
            let id = id(&data, group).context(crate::i18n::tr(
                "Неверный ID SoundCloud",
                "Invalid SoundCloud ID",
            ))?;
            collection(c, token, &format!("soundcloud:{group}:{id}"))?
        }
        View::Query(q) => (
            api(c, token, "tracks").query(&[
                ("q", q.as_str()),
                ("limit", "30"),
                ("access", "playable"),
                ("linked_partitioning", "true"),
            ]),
            Tracks,
        ),
    };
    let res = send(request).await?;
    let url = res.url().clone();
    page(&read_json(res).await?, kind, &url)
}

pub async fn browse(token: String, view: View) -> Result<Page> {
    fetch_page(&client()?, &token, view).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn current_urns_and_untrusted_pagination_never_expose_account_headers() {
        let base = Url::parse("https://api.soundcloud.com/me/playlists").unwrap();
        let data = json!({"collection":[{"urn":"soundcloud:playlists:551","title":"Тест","track_count":12},{"urn":"soundcloud:playlists:1/..","title":"Bad"}],"next_href":"/me/playlists?cursor=abc"});
        let p = page(&data, Kind::Playlists, &base).unwrap();
        assert_eq!(p.lists.len(), 1);
        assert_eq!(p.next.unwrap().url.query(), Some("cursor=abc"));
        let c = client().unwrap();
        let req = collection(&c, "token", &p.lists[0].url)
            .unwrap()
            .0
            .build()
            .unwrap();
        assert_eq!(
            req.url().path(),
            "/playlists/soundcloud:playlists:551/tracks"
        );
        assert!(!req.url().as_str().contains("token"));
        assert_eq!(req.headers()["authorization"], "OAuth token");
        for bad in [
            "12",
            "soundcloud:users:12/stream",
            "soundcloud:playlists:1?url=evil",
        ] {
            assert!(collection(&c, "token", bad).is_err());
        }
        assert!(
            page(
                &json!({"next_href":"https://external.invalid/"}),
                Kind::Tracks,
                &base
            )
            .is_err()
        );
    }
    #[test]
    fn playlists_preserve_repeated_short_tracks_without_previews() {
        let item = json!({"urn":"soundcloud:tracks:56","duration":15500,"title":"Test","user":{"urn":"soundcloud:users:12","username":"Artist"}});
        let body = json!({"collection":[item,{"urn":"soundcloud:tracks:33","title":"Bad","duration":140000,"access":"preview"},item]});
        let base = Url::parse("https://api.soundcloud.com/tracks").unwrap();
        assert_eq!(page(&body, Kind::Tracks, &base).unwrap().tracks.len(), 1);
        let rows = page(&body, Kind::Ordered, &base).unwrap().tracks;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].duration, 15.5);
        assert_eq!(rows[0].soundcloud_artist.as_deref(), Some("12"));
        assert_eq!(rows[0].id, "soundcloud:56");
    }
}
