//! Finite, unencrypted SoundCloud audio playlists. Only one segment is prefetched.
use super::*;
use m3u8_rs::{KeyMethod, Playlist};

enum Manifest {
    Variant(Url),
    Segments(Vec<Url>),
}

fn parse(base: &Url, bytes: &[u8], quality: Quality) -> Result<Manifest> {
    let url = |path: &str| -> Result<Url> {
        let url = base.join(path)?;
        ensure!(
            allowed(&url, Catalog::SoundCloud.hosts()),
            "{}", crate::i18n::tr("Неверный адрес сегмента", "Invalid segment URL")
        );
        Ok(url)
    };
    let text = std::str::from_utf8(bytes)?;
    ensure!(
        !text.lines().any(|s| s.starts_with("#EXT-X-SESSION-KEY")
            || s.starts_with("#EXT-X-KEY:") && !s.starts_with("#EXT-X-KEY:METHOD=NONE")),
        "{}", crate::i18n::tr("Зашифрованный поток не поддерживается", "Encrypted streams are unsupported")
    );
    let (rest, playlist) =
        m3u8_rs::parse_playlist(bytes).map_err(|_| anyhow::anyhow!("{}", crate::i18n::tr("Неверный плейлист HLS", "Invalid HLS playlist")))?;
    ensure!(
        rest.iter().all(u8::is_ascii_whitespace),
        "{}", crate::i18n::tr("Неполный плейлист HLS", "Incomplete HLS playlist")
    );
    match playlist {
        Playlist::MasterPlaylist(master) => {
            let audio = master
                .variants
                .iter()
                .filter(|v| !v.is_i_frame && v.resolution.is_none())
                .max_by_key(|v| quality.rank(v.bandwidth))
                .context(crate::i18n::tr("Нет звуковой дорожки HLS", "No HLS audio track"))?;
            Ok(Manifest::Variant(url(&audio.uri)?))
        }
        Playlist::MediaPlaylist(list) => {
            ensure!(
                list.end_list && (1..=4096).contains(&list.segments.len()),
                "{}", crate::i18n::tr("Нужна конечная звуковая дорожка HLS", "A finite HLS audio track is required")
            );
            let mut parts = vec![];
            for segment in list.segments {
                ensure!(
                    segment.key.is_none_or(|k| k.method == KeyMethod::None)
                        && !segment.discontinuity
                        && segment.byte_range.is_none(),
                    "{}", crate::i18n::tr("Неподдерживаемый тип сегмента", "Unsupported segment type")
                );
                if let Some(map) = segment.map {
                    ensure!(
                        map.byte_range.is_none() && parts.is_empty(),
                        "{}", crate::i18n::tr("Неожиданная смена контейнера HLS", "Unexpected HLS container change")
                    );
                    parts.push(url(&map.uri)?);
                }
                parts.push(url(&segment.uri)?);
            }
            Ok(Manifest::Segments(parts))
        }
    }
}

pub async fn open(
    c: Client,
    mut response: Response,
    quality: Quality,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    for _ in 0..=2 {
        let mut body = vec![];
        while let Some(bytes) = response.chunk().await.map_err(|e| e.without_url())? {
            ensure!(
                body.len() + bytes.len() <= 1024 * 1024,
                "{}", crate::i18n::tr("Слишком большой плейлист HLS", "HLS playlist too large")
            );
            body.extend_from_slice(&bytes);
        }
        match parse(response.url(), &body, quality)? {
            Manifest::Variant(url) => response = media(&c, Catalog::SoundCloud, url).await?,
            Manifest::Segments(parts) => {
                let mut parts = parts.into_iter();
                let first = media(&c, Catalog::SoundCloud, parts.next().unwrap()).await?;
                let (tx, rx) = tokio::sync::mpsc::channel(2);
                tokio::spawn(async move {
                    for url in parts {
                        let Ok(slot) = tx.reserve().await else { return };
                        let next = tokio::select! {
                            _=tx.closed()=>return,
                            result=async {
                                match media(&c, Catalog::SoundCloud, url.clone()).await {
                                    Ok(r) => Ok(r),
                                    Err(_) => {
                                        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                                        media(&c, Catalog::SoundCloud, url).await
                                    }
                                }
                            }=>result,
                        };
                        let failed = next.is_err();
                        slot.send(next);
                        if failed {
                            return;
                        }
                    }
                });
                return Media::segmented(first, rx, stop);
            }
        }
    }
    bail!("{}", crate::i18n::tr("Слишком много вложенных плейлистов HLS", "Too many nested HLS playlists"))
}

#[test]
fn finite_segments_stay_on_the_provider_and_encrypted_or_live_streams_are_rejected() {
    let base = Url::parse("https://a.sndcdn.com/s/index.m3u8?temporary=x").unwrap();
    let master=b"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=96000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=160000\nhigh.m3u8\n";
    for (quality, path) in [
        (Quality::High, "/s/high.m3u8"),
        (Quality::Economy, "/s/low.m3u8"),
    ] {
        let Manifest::Variant(url) = parse(&base, master, quality).unwrap() else {
            panic!()
        };
        assert_eq!(url.path(), path);
    }
    let data=b"#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\n0.mp3\n#EXTINF:5,\nhttps://b.sndcdn.com/1.mp3\n#EXT-X-ENDLIST\n";
    let Manifest::Segments(parts) = parse(&base, data, Quality::High).unwrap() else {
        panic!()
    };
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0].as_str(), "https://a.sndcdn.com/s/0.mp3");
    let text = std::str::from_utf8(data).unwrap();
    for invalid in [
        text.replace("#EXT-X-ENDLIST", ""),
        text.replace("0.mp3", "https://other.invalid/file"),
        text.replace("0.mp3", "http://127.0.0.1/test"),
        text.replace("#EXTM3U", "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"test\""),
    ] {
        assert!(parse(&base, invalid.as_bytes(), Quality::High).is_err());
    }
}
