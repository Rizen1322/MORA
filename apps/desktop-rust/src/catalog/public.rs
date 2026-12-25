//! Optional compatibility with MORA's standalone resolver. Never load a user
//! config, cookies, Node, or another script runtime. Only public IDs enter URLs.
use super::*;
use std::process::Stdio;
use tokio::{process::Command, time::timeout};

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
        .stderr(Stdio::null())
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
        "Источник не вернул открытый поток или результаты поиска"
    );
    Ok(String::from_utf8(output.stdout)?)
}

pub async fn stream(kind: Catalog, id: &str, quality: Quality) -> Result<Url> {
    ensure!(kind.valid_id(id), "Некорректный трек");
    let page = match kind {
        Catalog::Music | Catalog::YouTube => format!("https://www.youtube.com/watch?v={id}"),
        Catalog::SoundCloud => format!("https://api.soundcloud.com/tracks/{id}"),
        _ => bail!("Недоступный источник"),
    };
    let result = resolve(
        &[
            "--no-playlist",
            "-f",
            if quality == Quality::Economy {
                "bestaudio[protocol=https][abr<=96]/worstaudio[protocol=https]/best[protocol=https]"
            } else {
                "bestaudio[protocol=https]/best[protocol=https]"
            },
            "--get-url",
        ],
        &page,
    )
    .await?;
    let url = Url::parse(result.trim())?;
    ensure!(allowed(&url, kind.hosts()), "Нет открытого аудиопотока");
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
