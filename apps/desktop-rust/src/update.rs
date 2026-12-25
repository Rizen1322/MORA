//! The installed Windows app follows the same stable feed as MORA 0.5.24.
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};

const LIMIT: u64 = 400 * 1024 * 1024;

#[derive(Debug)]
struct Release {
    version: String,
    file: String,
    bytes: u64,
    hash: [u8; 64],
}

fn version(s: &str) -> Option<[u32; 3]> {
    let mut parts = s.split('.');
    let mut out = [0; 3];
    for n in &mut out {
        let v = parts.next()?;
        *n = v.parse().ok()?;
        if v != n.to_string() {
            return None;
        }
    }
    parts.next().is_none().then_some(out)
}

fn parse(yml: &str, current: &str) -> Result<Option<Release>> {
    let field = |key: &str| {
        yml.lines()
            .find_map(|s| s.strip_prefix(key))
            .unwrap_or("")
            .trim()
            .trim_matches('\'')
    };
    let v = field("version:");
    let file = field("path:");
    let bytes = field("size:").parse().or_else(|_| {
        yml.lines()
            .find_map(|s| s.trim().strip_prefix("size:"))
            .unwrap_or("")
            .trim()
            .parse::<u64>()
    })?;
    let hash: [u8; 64] = STANDARD
        .decode(field("sha512:"))?
        .try_into()
        .map_err(|_| anyhow::anyhow!("SHA-512"))?;
    ensure!(
        version(v).is_some()
            && version(current).is_some()
            && file == format!("MORA-Setup-{v}.exe")
            && (1..=LIMIT).contains(&bytes)
    );
    Ok((version(v) > version(current)).then(|| Release {
        version: v.into(),
        file: file.into(),
        bytes,
        hash,
    }))
}

#[cfg(windows)]
pub use windows::Updates;

#[cfg(windows)]
mod windows {
    use super::*;
    use eframe::egui::{self, Context, ViewportCommand};
    use sha2::{Digest, Sha512};
    use std::{io::Write, path::PathBuf, time::Duration};

    const FEED: &str = "https://github.com/Rizen1322/MORA/releases/latest/download/";
    enum Ready {
        Checked(Option<Release>),
        Downloaded(tempfile::TempPath),
    }

    async fn get(url: String) -> Result<reqwest::Response> {
        let client = reqwest::Client::builder()
            .user_agent("MORA-updater")
            .https_only(true)
            .connect_timeout(Duration::from_secs(12))
            .read_timeout(Duration::from_secs(45))
            .redirect(reqwest::redirect::Policy::custom(|a| {
                if a.previous().len() <= 5
                    && matches!(
                        a.url().host_str(),
                        Some(
                            "github.com"
                                | "release-assets.githubusercontent.com"
                                | "objects.githubusercontent.com"
                        )
                    )
                {
                    a.follow()
                } else {
                    a.stop()
                }
            }))
            .build()?;
        let response = client.get(url).send().await?;
        ensure!(response.status() == reqwest::StatusCode::OK);
        Ok(response)
    }

    async fn check() -> Result<Ready> {
        let mut response = get(format!("{FEED}latest.yml")).await?;
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(data.len() + chunk.len() <= 65536);
            data.extend_from_slice(&chunk);
        }
        Ok(Ready::Checked(parse(
            std::str::from_utf8(&data)?,
            env!("CARGO_PKG_VERSION"),
        )?))
    }

    async fn download(r: Release) -> Result<Ready> {
        let mut response = get(format!(
            "https://github.com/Rizen1322/MORA/releases/download/v{}/{}",
            r.version, r.file
        ))
        .await?;
        let mut tmp = tempfile::Builder::new()
            .prefix("MORA-Setup-")
            .suffix(".exe")
            .tempfile()?;
        let mut digest = Sha512::new();
        let mut size = 0;
        while let Some(chunk) = response.chunk().await? {
            size += chunk.len() as u64;
            ensure!(size <= r.bytes);
            digest.update(&chunk);
            tmp.write_all(&chunk)?;
        }
        ensure!(size == r.bytes && digest.finalize()[..] == r.hash);
        tmp.as_file().sync_all()?;
        Ok(Ready::Downloaded(tmp.into_temp_path()))
    }

    #[derive(Default)]
    pub struct Updates {
        pending: Option<tokio::task::JoinHandle<Result<Ready>>>,
        release: Option<Release>,
        pub message: &'static str,
        show: bool,
    }

    impl Updates {
        pub fn installed() -> bool {
            std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(PathBuf::from))
                .is_some_and(|p| p.join("Uninstall MORA.exe").is_file())
        }

        pub fn check(&mut self) {
            if self.pending.is_some() {
                return;
            }
            self.message = "Проверяем обновления…";
            self.pending = Some(tokio::spawn(check()));
        }

        pub fn poll(&mut self, ctx: &Context) -> bool {
            let failed = "Не удалось обновить MORA. Проверьте подключение и повторите попытку.";
            if let Some(task) = &mut self.pending {
                ctx.request_repaint_after(Duration::from_millis(250));
                if task.is_finished() {
                    let result =
                        tokio::runtime::Handle::current().block_on(self.pending.take().unwrap());
                    self.message = failed;
                    match result {
                        Ok(Ok(Ready::Checked(release))) => {
                            self.show = release.is_some();
                            self.message = if self.show {
                                "Доступна новая версия"
                            } else {
                                "Установлена последняя версия"
                            };
                            self.release = release;
                        }
                        Ok(Ok(Ready::Downloaded(path))) => {
                            if std::process::Command::new(&path)
                                .args(["--updated", "/S", "--force-run"])
                                .spawn()
                                .is_ok()
                            {
                                let _ = path.keep();
                                ctx.send_viewport_cmd(ViewportCommand::Close);
                                return true;
                            }
                            self.show = true;
                        }
                        _ => {}
                    }
                }
            }
            if self.show
                && let Some(r) = &self.release
            {
                let mut install = false;
                egui::Window::new("Обновление MORA")
                    .collapsible(false)
                    .resizable(false)
                    .anchor(egui::Align2::CENTER_CENTER, egui::Vec2::ZERO)
                    .show(ctx, |ui| {
                        ui.label(format!(
                            "Доступна версия {} · {} МБ",
                            r.version,
                            r.bytes.div_ceil(1_000_000)
                        ));
                        ui.label("После загрузки MORA перезапустится.");
                        ui.horizontal(|ui| {
                            install = ui.button("Скачать и установить").clicked();
                            if ui.button("Позже").clicked() {
                                self.show = false;
                            }
                        });
                    });
                if install {
                    self.show = false;
                    self.message = "Загружаем и проверяем установщик…";
                    self.pending = Some(tokio::spawn(download(self.release.take().unwrap())));
                }
            }
            false
        }
    }
}

#[test]
fn accepts_new_stable_mora_only_with_a_bounded_installer_and_full_digest() {
    let data = format!(
        "version: 0.6.1\nfiles:\n  - url: MORA-Setup-0.6.1.exe\n    size: 800\npath: MORA-Setup-0.6.1.exe\nsha512: {}\n",
        STANDARD.encode([1; 64])
    );
    let r = parse(&data, "0.6.0").unwrap().unwrap();
    assert_eq!(
        (r.version.as_str(), r.file.as_str(), r.bytes, r.hash),
        ("0.6.1", "MORA-Setup-0.6.1.exe", 800, [1; 64])
    );
    assert!(parse(&data, "0.6.1").unwrap().is_none());
    assert!(parse(&data, "0.7.0").unwrap().is_none());
    for bad in [
        data.replace("path: ", "path: ../"),
        data.replace("800", "0"),
        data.replace("800", "999999999"),
        data.replace("0.6.1", "0.6.1-beta"),
        data.replace("==", "="),
    ] {
        assert!(parse(&bad, "0.6.0").is_err());
    }
}
