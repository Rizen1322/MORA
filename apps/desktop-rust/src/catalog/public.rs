//! Optional compatibility with MORA's standalone resolver. Never load a user
//! config, cookies, Node, or another script runtime. Only public IDs enter URLs.
use super::*;
use std::process::Stdio;
use tokio::{process::Command, time::timeout};

fn classify_error(stderr: &str) -> &'static str {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        "YouTube не ответил вовремя. Проверьте сеть, VPN или прокси"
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
        "Нет соединения с YouTube. Проверьте сеть, VPN или прокси"
    } else if lower.contains("429")
        || lower.contains("too many requests")
        || lower.contains("sign in to confirm")
        || lower.contains("bot")
    {
        "YouTube временно ограничил запросы. Попробуйте позже или смените VPN"
    } else {
        "Источник не вернул открытый поток или результаты поиска"
    }
}

async fn resolve(args: &[&str], target: &str) -> Result<String> {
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
    command
        .args([
            "--ignore-config",
            "--no-js-runtimes",
            "--no-cache-dir",
            "--no-warnings",
            "--no-progress",
            "--socket-timeout",
            "8",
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
    let output = timeout(Duration::from_secs(30), command.output())
        .await
        .context("Источник не ответил вовремя")?
        .context("Для этого запроса нужен актуальный yt-dlp рядом с MORA или в PATH")?;
    ensure!(
        output.status.success(),
        "{}",
        classify_error(&String::from_utf8_lossy(&output.stderr))
    );
    Ok(String::from_utf8(output.stdout)?)
}

fn stream_cache() -> &'static std::sync::Mutex<std::collections::HashMap<(u8, String, u8), (Url, std::time::Instant)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<(u8, String, u8), (Url, std::time::Instant)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn stream_cache_key(kind: Catalog, id: &str, quality: Quality) -> (u8, String, u8) {
    let kind_key = match kind {
        Catalog::Music => 1,
        Catalog::YouTube => 2,
        Catalog::SoundCloud => 3,
        _ => 0,
    };
    let q_key = match quality {
        Quality::Economy => 0,
        Quality::High => 1,
        Quality::Lossless => 2,
    };
    (kind_key, id.to_owned(), q_key)
}

pub fn invalidate(kind: Catalog, id: &str, quality: Quality) {
    if let Ok(mut map) = stream_cache().lock() {
        map.remove(&stream_cache_key(kind, id, quality));
    }
}

pub async fn stream(kind: Catalog, id: &str, quality: Quality) -> Result<Url> {
    use std::time::Instant;
    ensure!(kind.valid_id(id), "Некорректный трек");
    let key = stream_cache_key(kind, id, quality);
    let cache = stream_cache();
    if let Ok(mut map) = cache.lock()
        && let Some((url, at)) = map.get(&key)
    {
        if at.elapsed() < Duration::from_secs(600) {
            return Ok(url.clone());
        }
        map.remove(&key);
    }

    let page = match kind {
        Catalog::Music | Catalog::YouTube => format!("https://www.youtube.com/watch?v={id}"),
        Catalog::SoundCloud => format!("https://api.soundcloud.com/tracks/{id}"),
        _ => bail!("Недоступный источник"),
    };
    let result = match kind {
        Catalog::Music | Catalog::YouTube => {
            let fmt = if quality == Quality::Economy {
                "bestaudio[ext=webm][protocol=https][abr<=96]/bestaudio[protocol=https][abr<=96]/worstaudio[protocol=https]/best[protocol=https]"
            } else {
                "bestaudio[ext=webm][protocol=https]/bestaudio[protocol=https]/best[protocol=https]"
            };
            resolve(&["--no-playlist", "-f", fmt, "--get-url"], &page).await?
        }
        Catalog::SoundCloud => {
            let fmt = if quality == Quality::Economy {
                "bestaudio[protocol=https][abr<=96]/bestaudio[protocol=m3u8_native][abr<=96]/bestaudio[abr<=96]/bestaudio/best"
            } else {
                "bestaudio[protocol=https]/bestaudio[protocol=m3u8_native]/bestaudio/best"
            };
            resolve(&["--no-playlist", "-f", fmt, "--get-url"], &page).await?
        }
        _ => bail!("Недоступный источник"),
    };
    let url = Url::parse(result.lines().next().unwrap_or_default().trim())?;
    ensure!(allowed(&url, kind.hosts()), "Нет открытого аудиопотока");
    if let Ok(mut map) = cache.lock() {
        if map.len() >= 128 {
            map.retain(|_, (_, at)| at.elapsed() < Duration::from_secs(600));
            if map.len() >= 128 {
                map.clear();
            }
        }
        map.insert(key, (url.clone(), Instant::now()));
    }
    Ok(url)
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

    #[test]
    fn classifies_ytdlp_stderr_messages() {
        assert_eq!(
            classify_error("ERROR: [youtube] Timed out after 8s"),
            "YouTube не ответил вовремя. Проверьте сеть, VPN или прокси"
        );
        assert_eq!(
            classify_error("ERROR: Unable to download webpage: Connection reset by peer"),
            "Нет соединения с YouTube. Проверьте сеть, VPN или прокси"
        );
        assert_eq!(
            classify_error("ERROR: HTTP Error 429: Too Many Requests"),
            "YouTube временно ограничил запросы. Попробуйте позже или смените VPN"
        );
        assert_eq!(
            classify_error("ERROR: Unknown extractor failure"),
            "Источник не вернул открытый поток или результаты поиска"
        );
    }
}
