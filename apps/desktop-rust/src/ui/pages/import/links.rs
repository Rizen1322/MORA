//! Resolve playlist metadata through the existing provider clients only.
//! A pasted string is never used as a general HTTP request or a media URL.
use super::{LIMIT, Report, Track};
use crate::{
    catalog::{self, Accounts, Catalog, soundcloud},
    spotify,
};
use anyhow::{Context, Result, bail, ensure};
use reqwest::Url;

#[derive(Debug)]
enum Link {
    Spotify(spotify::View),
    Catalog(Catalog, String),
}

fn parse(raw: &str) -> Result<Link> {
    let raw = raw.trim();
    if let view @ spotify::View::Open(_) = spotify::View::query(spotify::Kind::Playlist, raw) {
        ensure!(
            matches!(&view, spotify::View::Open(s) if s.starts_with("spotify:playlist:")),
            "{}", crate::i18n::tr("Нужна ссылка на плейлист Spotify", "Enter a Spotify playlist link")
        );
        return Ok(Link::Spotify(view));
    }
    let mut url = Url::parse(raw).context(crate::i18n::tr("Вставьте ссылку на плейлист", "Paste a playlist link"))?;
    ensure!(
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none(),
        "{}", crate::i18n::tr("Нужна ссылка HTTPS на плейлист", "Enter an HTTPS playlist link")
    );
    let host = url.host_str().unwrap_or_default();
    let path: Vec<_> = url.path().trim_matches('/').split('/').collect();
    let kind = match host {
        "www.youtube.com" | "youtube.com" | "music.youtube.com" | "m.youtube.com" | "youtu.be" => {
            let list = url
                .query_pairs()
                .find(|(k, _)| k == "list")
                .context(crate::i18n::tr("В ссылке YouTube нет номера плейлиста", "Missing playlist ID in YouTube link"))?
                .1;
            ensure!(
                (2..=128).contains(&list.len())
                    && list
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')),
                "{}", crate::i18n::tr("Некорректный номер плейлиста YouTube", "Invalid YouTube playlist ID")
            );
            let kind = if host == "music.youtube.com" {
                Catalog::Music
            } else {
                Catalog::YouTube
            };
            return Ok(Link::Catalog(
                kind,
                format!("https://www.youtube.com/playlist?list={list}"),
            ));
        }
        "music.yandex.ru" | "music.yandex.com" | "music.yandex.kz" | "music.yandex.by"
        | "music.yandex.uz" | "music.yandex.ua" => {
            ensure!(
                matches!(
                    path.as_slice(),
                    ["users", _, "playlists", _] | ["playlists", _]
                ),
                "{}", crate::i18n::tr("Нужна ссылка на плейлист Яндекс Музыки", "Enter a Yandex Music playlist link")
            );
            Catalog::Yandex
        }
        "soundcloud.com" | "www.soundcloud.com" | "m.soundcloud.com" => {
            ensure!(
                matches!(path.as_slice(), [_, "sets", _] | [_, "sets", _, _]),
                "{}", crate::i18n::tr("Нужна ссылка на подборку SoundCloud /sets/", "Enter a SoundCloud playlist link containing /sets/")
            );
            Catalog::SoundCloud
        }
        _ => {
            bail!("{}", crate::i18n::tr("Поддерживаются ссылки на плейлисты Spotify, Яндекс Музыки, YouTube и SoundCloud", "Supported playlist links include Spotify, Yandex Music, YouTube and SoundCloud"))
        }
    };
    url.set_query(None);
    url.set_fragment(None);
    // catalog::search caps ordinary queries at 200 characters.
    ensure!(
        url.as_str().len() <= 200,
        "{}", crate::i18n::tr("Ссылка на плейлист слишком длинная", "Playlist link too long")
    );
    Ok(Link::Catalog(kind, url.into()))
}

async fn pages<C, F: Future<Output = Result<(Vec<Track>, Option<C>)>>>(
    fetch: impl Fn(Option<C>) -> F,
) -> Result<(Vec<Track>, bool)> {
    let mut tracks = vec![];
    let mut next = None;
    for _ in 0..100 {
        let (page, cursor) = match fetch(next).await {
            Ok(p) => p,
            Err(e) if tracks.is_empty() => return Err(e),
            Err(_) => return Ok((tracks, true)),
        };
        tracks.extend(page);
        next = cursor;
        if next.is_none() {
            return Ok((tracks, false));
        }
        if tracks.len() >= LIMIT {
            break;
        }
    }
    Ok((tracks, true))
}

pub(super) async fn read(
    raw: &str,
    accounts: Accounts,
    api: Option<spotify::Api>,
) -> Result<Report> {
    let (source, tracks, partial) = match parse(raw)? {
        Link::Spotify(view) => {
            let api = api.context(crate::i18n::tr("Подключите Spotify, чтобы прочитать этот плейлист", "Connect Spotify to load this playlist"))?;
            let (api, view) = (&api, &view);
            let (tracks, partial) = pages(|cursor| async move {
                let page = api.browse(view, cursor).await?;
                Ok((page.tracks, page.next))
            })
            .await?;
            ("Spotify", tracks, partial)
        }
        Link::Catalog(Catalog::SoundCloud, link) if accounts.soundcloud.is_some() => {
            let token = accounts.soundcloud.as_ref().unwrap();
            let link = &link;
            let (tracks, partial) = pages(|cursor| async move {
                let view = cursor.map_or_else(
                    || soundcloud::View::Query(link.clone()),
                    soundcloud::View::More,
                );
                let page = soundcloud::browse(token.clone(), view).await?;
                Ok((page.tracks, page.next))
            })
            .await?;
            ("SoundCloud", tracks, partial)
        }
        Link::Catalog(kind, link) => {
            let tracks = catalog::search(kind, &link, &accounts).await?;
            let partial = kind == Catalog::SoundCloud && tracks.len() >= 100;
            (kind.name(), tracks, partial)
        }
    };
    ensure!(!tracks.is_empty(), "{}", crate::i18n::tr("В этом плейлисте нет доступных треков", "No tracks available in this playlist"));
    Ok(Report::direct(source, tracks, partial))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_playlist_links_reach_the_service_clients() {
        for url in [
            "spotify:playlist:0123456789ABCDEFGHIJKL",
            "https://open.spotify.com/intl-ru/playlist/0123456789ABCDEFGHIJKL?si=test",
            "https://music.yandex.ru/users/test/playlists/45",
            "https://soundcloud.com/test/sets/example",
        ] {
            assert!(parse(url).is_ok(), "{url}");
        }
        let Link::Catalog(Catalog::Music, link) =
            parse("https://music.youtube.com/watch?v=test&list=PL_test-01").unwrap()
        else {
            panic!()
        };
        assert_eq!(link, "https://www.youtube.com/playlist?list=PL_test-01");
        for url in [
            "https://soundcloud.com.evil.example/test/sets/aa",
            "https://youtube.com/watch?v=wrong",
            "https://localhost/abc",
            "spotify:track:0123456789ABCDEFGHIJKL",
            "https://open.spotify.com/playlist/wrong",
            "https://music.yandex.ru/album/1",
            "https://name:secret@music.yandex.ru/users/a/playlists/9",
        ] {
            assert!(parse(url).is_err(), "{url}");
        }
    }

    #[tokio::test]
    async fn repeated_items_survive_paging_and_a_partial_result_is_marked() {
        let (rows, partial) = pages(|cursor: Option<u8>| async move {
            let n = cursor.unwrap_or_default();
            ensure!(n < 2, "incomplete fixture");
            let t = Track::new(
                "x".into(),
                crate::library::Source::File("x".into()),
                "test".into(),
            );
            Ok((vec![t], Some(n + 1)))
        })
        .await
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert!(partial);
    }
}
