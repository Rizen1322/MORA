//! Optional compatibility with MORA's standalone resolver. Never load a user
//! config, cookies, Node, or another script runtime. Only public IDs enter URLs.
use super::*;
use std::process::Stdio;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

fn classify_error(kind: Catalog, stderr: &str) -> &'static str {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        if kind == Catalog::SoundCloud {
            crate::i18n::tr(
                "SoundCloud не ответил вовремя. Проверьте сеть.",
                "SoundCloud timed out. Check your connection.",
            )
        } else {
            crate::i18n::tr(
                "YouTube не ответил вовремя. Проверьте сеть, VPN или прокси",
                "YouTube timed out. Check your connection, VPN or proxy.",
            )
        }
    } else if lower.contains("unable to download webpage")
        || lower.contains("connection reset")
        || lower.contains("connection refused")
        || lower.contains("eof occurred")
        || lower.contains("failed to resolve")
        || lower.contains("getaddrinfo")
        || lower.contains("ssl")
        || lower.contains("proxy")
        || lower.contains("network is unreachable")
    {
        if kind == Catalog::SoundCloud {
            crate::i18n::tr(
                "Нет соединения с SoundCloud. Проверьте сеть.",
                "Cannot connect to SoundCloud. Check your connection.",
            )
        } else {
            crate::i18n::tr(
                "Нет соединения с YouTube. Проверьте сеть, VPN или прокси",
                "Cannot connect to YouTube. Check your connection, VPN or proxy.",
            )
        }
    } else if lower.contains("unable to extract client id") {
        crate::i18n::tr(
            "SoundCloud ограничил анонимный доступ. Войдите в SoundCloud в настройках источников",
            "SoundCloud restricted anonymous access. Sign in to SoundCloud in Sources settings",
        )
    } else if lower.contains("429")
        || lower.contains("too many requests")
        || lower.contains("sign in to confirm")
        || lower.contains("bot")
    {
        if kind == Catalog::SoundCloud {
            crate::i18n::tr(
                "SoundCloud временно ограничил запросы. Попробуйте позже.",
                "SoundCloud is rate limiting requests. Try again later.",
            )
        } else {
            crate::i18n::tr(
                "YouTube временно ограничил запросы. Попробуйте позже или смените VPN",
                "YouTube is rate limiting requests. Try again later or switch VPNs.",
            )
        }
    } else {
        crate::i18n::tr(
            "Источник не вернул открытый поток или результаты поиска",
            "Source returned no public stream or search results",
        )
    }
}

async fn resolve(kind: Catalog, args: &[&str], target: &str) -> Result<String> {
    let name = if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    };
    let exe = std::env::var_os("YTDLP_PATH")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            let bin = std::env::current_exe().ok()?;
            let dir = bin.parent()?;
            [
                dir.join("resources/yt-dlp").join(name),
                dir.join("yt-dlp").join(name),
                dir.join(name),
            ]
            .into_iter()
            .find(|p| p.is_file())
        })
        .unwrap_or_else(|| name.into());
    let mut command = Command::new(exe);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    // SoundCloud re-fetches its web assets for *every* search and track
    // when the resolver cannot reuse its public client metadata.
    if kind == Catalog::SoundCloud
        && let Ok(Some(dir)) = crate::library::data_dir()
    {
        command.arg("--cache-dir").arg(dir.join("yt-dlp"));
    } else {
        command.arg("--no-cache-dir");
    }
    let sc_search = kind == Catalog::SoundCloud && target.starts_with("scsearch");
    if sc_search {
        command.arg("--lazy-playlist");
    }
    command
        .args([
            "--ignore-config",
            "--no-js-runtimes",
            "--encoding",
            "utf-8",
            "--extractor-retries",
            "1",
            "--no-warnings",
            "--no-progress",
            "--socket-timeout",
            if sc_search { "3" } else { "8" },
            "--retries",
            "1",
        ])
        .args(args)
        .arg("--")
        .arg(target)
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("MORA_")
        {
            command.env_remove(key);
        }
    }
    // Leave time for the CDN and decoder within the 40-second startup deadline.
    let limit = Duration::from_secs(if sc_search {
        8
    } else if args.contains(&"--no-playlist") {
        16
    } else {
        30
    });
    run(command, kind, sc_search, limit).await
}

async fn run(
    mut command: Command,
    kind: Catalog,
    sc_search: bool,
    limit: Duration,
) -> Result<String> {
    let mut child = command
        .stdout(Stdio::piped())
        .spawn()
        .context(crate::i18n::tr(
            "Для этого запроса нужен актуальный yt-dlp рядом с MORA или в PATH",
            "This request requires an up-to-date yt-dlp next to MORA or in PATH",
        ))?;
    let mut pipe = child.stdout.take().unwrap();
    let mut stdout = Vec::new();
    let read = async {
        if sc_search {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut reader = BufReader::new(pipe);
            let mut rows = 0;
            loop {
                // Once we have a batch, don't wait the full search timeout
                // for a single slow artwork lookup.
                let idle = if rows >= 5 {
                    Duration::from_millis(850)
                } else {
                    limit
                };
                if timeout(idle, reader.read_until(b'\n', &mut stdout)).await?? == 0 {
                    break;
                }
                rows += 1;
            }
        } else {
            pipe.read_to_end(&mut stdout).await?;
        }
        Ok(())
    };
    let outcome = timeout(limit, async {
        tokio::try_join!(child.wait_with_output(), read)
    })
    .await
    .unwrap_or_else(|e| Err(e.into()));
    // Flat SoundCloud search may stall on a later item's artwork. Keep complete
    // JSON lines already printed, dropping a potentially partial UTF-8 suffix.
    if sc_search
        && matches!(&outcome, Err(e) if e.kind() == std::io::ErrorKind::TimedOut)
        && let Some(end) = stdout.iter().rposition(|b| *b == b'\n')
    {
        stdout.truncate(end);
        return Ok(String::from_utf8(stdout)?);
    }
    let (output, _) = outcome.context(crate::i18n::tr(
        "Источник не ответил вовремя",
        "Source timed out",
    ))?;
    ensure!(
        output.status.success(),
        "{}",
        classify_error(kind, &String::from_utf8_lossy(&output.stderr))
    );
    Ok(String::from_utf8(stdout)?)
}

// Music and YouTube share IDs, access rules, and CDN credentials here.
pub(super) fn stream_kind(kind: Catalog) -> Catalog {
    if kind == Catalog::Music {
        Catalog::YouTube
    } else {
        kind
    }
}

type StreamKey = (Catalog, String, u8);
// Include the HLS flag even when the URL has no extension and the
// server returns a generic application/octet-stream content type.
pub(super) struct StreamEntry {
    pub url: Url,
    pub ua: Option<String>,
    pub at: std::time::Instant,
    pub hls: bool,
}

fn stream_cache() -> &'static std::sync::Mutex<std::collections::HashMap<StreamKey, StreamEntry>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<StreamKey, StreamEntry>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

// Only cache streams that actually delivered bytes. Take an entry on lookup,
// then put it back only if the CDN still accepts it, preserving the original TTL.
pub fn cached(kind: Catalog, id: &str, quality: Quality) -> Option<StreamEntry> {
    stream_cache()
        .lock()
        .ok()?
        .remove(&(stream_kind(kind), id.into(), quality as u8))
        .filter(|entry| entry.at.elapsed() < Duration::from_secs(600))
}

pub fn remember(kind: Catalog, id: &str, quality: Quality, entry: StreamEntry) {
    if let Ok(mut map) = stream_cache().lock() {
        if map.len() >= 128 {
            map.retain(|_, entry| entry.at.elapsed() < Duration::from_secs(600));
            if map.len() >= 128 {
                map.clear();
            }
        }
        map.insert((stream_kind(kind), id.into(), quality as u8), entry);
    }
}

pub async fn youtube_stream(kind: Catalog, id: &str, quality: Quality) -> Result<(Url, Option<String>)> {
    ensure!(kind.valid_id(id), "{}", crate::i18n::tr("Некорректный трек", "Invalid track"));
    let page = format!("https://www.youtube.com/watch?v={id}");
    let fmt = if quality == Quality::Economy {
        "bestaudio[ext=webm][protocol=https][abr<=96]/bestaudio[protocol=https][abr<=96]/worstaudio[protocol=https]/best[protocol=https]"
    } else {
        "bestaudio[ext=webm][protocol=https]/bestaudio[protocol=https]/best[protocol=https]"
    };
    // We only request direct HTTPS formats. Fetching manifests here would
    // wait on the media CDN before the player can try its transports.
    let args = [
        "--no-playlist",
        "--extractor-args",
        "youtube:skip=hls,dash",
        "-f",
        fmt,
        "--print",
        "%(.{url,http_headers})j",
    ];
    let result = resolve(kind, &args, &page).await?;
    youtube_link(kind, &serde_json::from_str(&result)?)
}

fn youtube_link(kind: Catalog, entry: &Value) -> Result<(Url, Option<String>)> {
    let url = Url::parse(entry["url"].as_str().unwrap_or_default())?;
    ensure!(
        allowed(&url, kind.hosts()),
        "{}",
        crate::i18n::tr("Нет открытого аудиопотока", "No public audio stream")
    );
    // Match the resolver on the CDN without forwarding cookies or credentials.
    let ua = entry["http_headers"]["User-Agent"]
        .as_str()
        .filter(|s| !s.is_empty() && reqwest::header::HeaderValue::from_str(s).is_ok())
        .map(str::to_owned);
    Ok((url, ua))
}

pub async fn soundcloud_formats(id: &str) -> Result<Value> {
    ensure!(Catalog::SoundCloud.valid_id(id), "{}", crate::i18n::tr("Некорректный трек", "Invalid track"));
    let page = format!("https://api.soundcloud.com/tracks/{id}");
    let args = [
        "--no-playlist", "--simulate", "--no-check-formats",
        "--print", "%(formats.:.{format_id,protocol,url,abr,has_drm})j",
    ];
    let result = resolve(Catalog::SoundCloud, &args, &page).await?;
    Ok(serde_json::from_str(&result)?)
}

pub async fn search(kind: Catalog, q: &str) -> Result<Vec<Track>> {
    let key = if kind == Catalog::SoundCloud {
        "scsearch"
    } else {
        "ytsearch"
    };
    let target = Url::parse(q)
        .ok()
        .filter(|url| kind == Catalog::SoundCloud && allowed(url, &["soundcloud.com"]))
        .map(|mut u| {
            u.set_query(None);
            u.set_fragment(None);
            String::from(u)
        })
        .unwrap_or_else(|| format!("{key}20:{q}"));
    let result = resolve(
        kind,
        &[
            "--flat-playlist",
            "--print-json",
            "--skip-download",
            "--playlist-end",
            "100",
        ],
        &target,
    )
    .await?;
    Ok(result
        .lines()
        .filter_map(|s| serde_json::from_str::<Value>(s).ok())
        .filter_map(|v| {
            let id = id_string(&v["id"])?;
            let mut t = kind.track(&id, v["title"].as_str()?)?;
            t.artist = v["artist"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| v["artists"][0].as_str())
                .or_else(|| v["uploader"].as_str())
                .unwrap_or_default()
                .into();
            t.duration = v["duration"].as_f64().unwrap_or_default() as f32;
            t.cover = v["thumbnail"]
                .as_str()
                .or_else(|| rows(&v["thumbnails"]).last()?["url"].as_str())
                .and_then(|u| cover(u, &["ytimg.com", "sndcdn.com"]));
            Some(t)
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn soundcloud_returns_a_batch_without_waiting_for_a_stalled_tail() {
        let mut command = Command::new("sh");
        command
            .args([
                "-c",
                r#"for n in 1 2 3 4 5; do echo "{}"; done; printf '{"'; exec sleep 5"#,
            ])
            .kill_on_drop(true);
        let search = run(command, Catalog::SoundCloud, true, Duration::from_secs(8));
        let result = timeout(Duration::from_secs(3), search)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, "{}\n{}\n{}\n{}\n{}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_search_keeps_only_complete_results() {
        let mut command = Command::new("sh");
        command
            .args(["-c", r#"printf '{"id":12}\n{"id":'; exec sleep 5"#])
            .kill_on_drop(true);
        let lines = run(
            command,
            Catalog::SoundCloud,
            true,
            Duration::from_millis(300),
        )
        .await
        .unwrap();
        assert_eq!(lines, r#"{"id":12}"#);
    }

    #[test]
    fn resolver_keeps_only_the_cdn_user_agent() {
        let mut v = serde_json::json!({"url":"https://a.googlevideo.com/play", "http_headers":{
            "User-Agent":"test agent", "Cookie":"private", "Authorization":"secret"
        }});
        let (url, ua) = youtube_link(Catalog::Music, &v).unwrap();
        assert_eq!(ua.as_deref(), Some("test agent"));
        remember(
            Catalog::Music,
            "testheaders",
            Quality::High,
            StreamEntry {
                url,
                ua,
                at: std::time::Instant::now(),
                hls: false,
            },
        );
        let cached = cached(Catalog::Music, "testheaders", Quality::High).unwrap();
        assert_eq!(cached.ua.as_deref(), Some("test agent"));
        v["http_headers"]["User-Agent"] = "ua\r\nCookie: secret".into();
        assert!(youtube_link(Catalog::YouTube, &v).unwrap().1.is_none());
        v["url"] = "https://googlevideo.com.evil.invalid/play".into();
        assert!(youtube_link(Catalog::Music, &v).is_err());
    }

    #[test]
    fn failed_cached_streams_are_not_retried_or_shared_between_sources() {
        let kind = Catalog::Music;
        let id = "testcacheid";
        let url = Url::parse("https://cdn.googlevideo.com/track").unwrap();
        let now = std::time::Instant::now();
        remember(
            kind,
            id,
            Quality::High,
            StreamEntry {
                url: url.clone(),
                ua: None,
                at: now,
                hls: false,
            },
        );
        assert!(cached(Catalog::SoundCloud, id, Quality::High).is_none());
        assert!(cached(kind, id, Quality::Economy).is_none());
        assert_eq!(
            cached(Catalog::YouTube, id, Quality::High).unwrap().url,
            url
        );
        assert!(cached(kind, id, Quality::High).is_none());
    }

    #[test]
    fn classifies_ytdlp_stderr_messages() {
        for error in ["Timed out", "Connection reset", "HTTP Error 429"] {
            assert!(classify_error(Catalog::SoundCloud, error).contains("SoundCloud"));
        }
        assert_eq!(
            classify_error(Catalog::YouTube, "ERROR: [youtube] Timed out after 8s"),
            "YouTube не ответил вовремя. Проверьте сеть, VPN или прокси"
        );
        assert_eq!(
            classify_error(
                Catalog::YouTube,
                "ERROR: Unable to download webpage: Connection reset by peer"
            ),
            "Нет соединения с YouTube. Проверьте сеть, VPN или прокси"
        );
        assert_eq!(
            classify_error(
                Catalog::SoundCloud,
                "ERROR: [soundcloud:search] Unable to extract client id"
            ),
            "SoundCloud ограничил анонимный доступ. Войдите в SoundCloud в настройках источников"
        );
        assert_eq!(
            classify_error(Catalog::YouTube, "ERROR: HTTP Error 429: Too Many Requests"),
            "YouTube временно ограничил запросы. Попробуйте позже или смените VPN"
        );
        assert_eq!(
            classify_error(Catalog::YouTube, "ERROR: Unknown extractor failure"),
            "Источник не вернул открытый поток или результаты поиска"
        );
    }
}
