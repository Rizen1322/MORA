//! Metadata only. Sign-in is used by the Yandex API, never by its file host.
use super::*;
use crate::lyrics::{Sheet, parse};
use yamuse::LyricsFormat;

fn track_id(external: &str) -> Option<&str> {
    let id = external.split(':').next()?;
    (Catalog::Yandex.valid_id(external) && id.bytes().all(|c| c.is_ascii_digit())).then_some(id)
}

fn file_request(c: &Client, url: &str) -> Result<RequestBuilder> {
    let url = Url::parse(url)?;
    ensure!(
        allowed(&url, Catalog::Yandex.hosts()),
        "{}", crate::i18n::tr("Неверный адрес текста Яндекс Музыки", "Invalid Yandex Music lyrics URL")
    );
    Ok(c.get(url).timeout(Duration::from_secs(5)))
}

pub(crate) async fn lookup(external: &str, token: &str) -> Result<Option<Sheet>> {
    let Some(id) = track_id(external) else {
        return Ok(None);
    };
    let api = yamuse::Client::builder().token(token).build()?;
    let c = client()?;
    for format in [LyricsFormat::Lrc, LyricsFormat::Text] {
        let info = match api.track_lyrics(id, format).await {
            Ok(info) => info,
            Err(yamuse::Error::NotFound(_)) => continue,
            Err(_) => bail!("{}", crate::i18n::tr("Не удалось получить текст Яндекс Музыки", "Could not get lyrics from Yandex Music")),
        };
        let Some(url) = info.download_url else {
            continue;
        };
        let mut response = file_request(&c, &url)?
            .send()
            .await
            .map_err(|e| e.without_url())?;
        if !response.status().is_success() {
            continue;
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| e.without_url())? {
            ensure!(body.len() + chunk.len() <= 800_000, "{}", crate::i18n::tr("Слишком большой текст", "Lyrics too large"));
            body.extend_from_slice(&chunk);
        }
        if let Some(data) = parse(std::str::from_utf8(&body)?, "yandex") {
            return Ok(Some(data));
        }
    }
    Ok(None)
}

#[test]
fn recording_id_omits_album_and_lyrics_host_never_receives_account_headers() {
    assert_eq!(track_id("891:57"), Some("891"));
    assert_eq!(track_id("891"), Some("891"));
    assert!(track_id("891:../other").is_none());
    let c = client().unwrap();
    let req = file_request(&c, "https://example.yandex.net/test.lrc")
        .unwrap()
        .build()
        .unwrap();
    assert!(!req.headers().contains_key("authorization"));
    for url in [
        "https://yandex.net.example.org/test",
        "http://example.yandex.net/test",
        "https://a@ya.yandex.net/test",
    ] {
        assert!(file_request(&c, url).is_err());
    }
}
