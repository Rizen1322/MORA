//! The installed Windows app follows the same stable feed as MORA 0.5.24.
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};

const LIMIT: u64 = 400 * 1024 * 1024;

#[derive(Debug, Clone)]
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
            .trim_matches(['\'', '"'])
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
pub use windows::{Updates, cleanup_background};

fn cleanup_temp_installers(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(id) = name
            .strip_prefix("MORA-Setup-")
            .and_then(|s| s.strip_suffix(".exe"))
        else {
            continue;
        };
        // Keep recent installers, including another running profile's download.
        if (version(id).is_some() || id.len() == 6 && id.bytes().all(|c| c.is_ascii_alphanumeric()))
            && let Ok(meta) = entry.metadata()
            && meta.is_file()
            && let Ok(modified) = meta.modified()
            && modified.elapsed().is_ok_and(|age| age.as_secs() >= 86_400)
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn cleanup_profile_data(data: &std::path::Path, local: &std::path::Path) {
    // Both MORA_DATA and desktop.json can point at an arbitrary "data" directory.
    let Some(profile) = data.parent() else { return };
    if !local.is_absolute()
        || data != profile.join("data")
        || (profile != local.join("MORA") && profile != local.join("MORA-Native-Preview"))
        || !(profile.join("tauri-window.json").is_file()
            || profile.join("tauri-secret.bin").is_file())
    {
        return;
    }
    let Ok(meta) = std::fs::symlink_metadata(profile) else {
        return;
    };
    if !meta.is_dir() {
        return;
    }
    #[cfg(windows)]
    if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
        return;
    }
    for dir in ["webview2", "resources", "app-updates", "resolver-updates"] {
        let _ = std::fs::remove_dir_all(profile.join(dir));
    }
    if let Ok(entries) = std::fs::read_dir(profile) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name
                .to_str()
                .is_some_and(|s| s.starts_with("app-updates.download-"))
            {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    for file in [
        "WebView2Loader.dll",
        "uninstall.exe",
        "backend-port",
        "plugin-unsafe-mode.json",
        "playback-recovery.json",
        "playback-recovery-position.json",
        "playback-restart.json",
    ] {
        let _ = std::fs::remove_file(profile.join(file));
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::i18n::tr;
    use crate::ui::{
        glyph,
        palette::palette,
        rect,
        theme::{bold, row, solid_button},
    };
    use eframe::egui::{
        self, Align2, Area, Color32, Context, Frame, Id, Order, Rect, Stroke, ViewportCommand,
        epaint, vec2,
    };
    use egui_phosphor::regular as icon;
    use sha2::{Digest, Sha512};
    use std::{
        io::Write,
        path::PathBuf,
        sync::{
            Arc,
            atomic::{AtomicU64, Ordering},
        },
        time::Duration,
    };

    const FEED: &str = "https://github.com/Rizen1322/MORA/releases/latest/download/";

    enum Ready {
        Checked(Option<Release>),
        Downloaded(String, tempfile::TempPath),
    }

    async fn get(url: String) -> Result<reqwest::Response> {
        static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        let client = if let Some(c) = CLIENT.get() {
            c.clone()
        } else {
            let built = reqwest::Client::builder()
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
            let _ = CLIENT.set(built.clone());
            built
        };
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

    async fn download(r: Release, progress: Arc<AtomicU64>) -> Result<Ready> {
        let mut response = get(format!(
            "https://github.com/Rizen1322/MORA/releases/download/v{}/{}",
            r.version, r.file
        ))
        .await?;
        let mut tmp = tokio::task::spawn_blocking(|| {
            tempfile::Builder::new()
                .prefix("MORA-Setup-")
                .suffix(".exe")
                .tempfile()
        })
        .await??;
        let mut digest = Sha512::new();
        let mut size = 0;
        let mut buf = Vec::with_capacity(262_144);
        while let Some(chunk) = response.chunk().await? {
            size += chunk.len() as u64;
            ensure!(size <= r.bytes);
            digest.update(&chunk);
            buf.extend_from_slice(&chunk);
            if buf.len() >= 262_144 {
                let flush = std::mem::replace(&mut buf, Vec::with_capacity(262_144));
                tmp = tokio::task::spawn_blocking(move || -> Result<tempfile::NamedTempFile> {
                    tmp.write_all(&flush)?;
                    Ok(tmp)
                })
                .await??;
            }
            progress.store(size, Ordering::Relaxed);
        }
        if !buf.is_empty() {
            tmp = tokio::task::spawn_blocking(move || -> Result<tempfile::NamedTempFile> {
                tmp.write_all(&buf)?;
                Ok(tmp)
            })
            .await??;
        }
        ensure!(size == r.bytes && digest.finalize()[..] == r.hash);
        let path = tokio::task::spawn_blocking(move || -> Result<tempfile::TempPath> {
            tmp.as_file().sync_all()?;
            Ok(tmp.into_temp_path())
        })
        .await??;
        Ok(Ready::Downloaded(r.version, path))
    }

    enum State {
        Idle,
        Checking,
        UpToDate,
        Downloading(String, u64),
        ReadyToInstall(String, tempfile::TempPath),
        Available(Release),
        Failed,
    }

    pub struct Updates {
        pub auto_update: bool,
        pending: Option<tokio::task::JoinHandle<Result<Ready>>>,
        progress: Arc<AtomicU64>,
        state: State,
        show: bool,
    }

    impl Default for Updates {
        fn default() -> Self {
            Self {
                auto_update: true,
                pending: None,
                progress: Arc::new(AtomicU64::new(0)),
                state: State::Idle,
                show: false,
            }
        }
    }

    impl Updates {
        pub fn new(auto_update: bool) -> Self {
            Self {
                auto_update,
                ..Default::default()
            }
        }

        pub fn installed() -> bool {
            std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(PathBuf::from))
                .is_some_and(|p| p.join("Uninstall MORA.exe").is_file())
        }

        pub fn is_busy(&self) -> bool {
            matches!(self.state, State::Checking | State::Downloading(_, _))
        }

        pub fn progress_fraction(&self) -> Option<f32> {
            if let State::Downloading(_, total) = self.state
                && total > 0
            {
                let done = self.progress.load(Ordering::Relaxed).min(total);
                Some((done as f64 / total as f64) as f32)
            } else {
                None
            }
        }

        pub fn status_text(&self) -> String {
            match &self.state {
                State::Idle => tr(
                    "Проверка обновлений на GitHub Releases",
                    "Check for updates on GitHub Releases",
                )
                .into(),
                State::Checking => tr("Проверяем обновления…", "Checking for updates…").into(),
                State::UpToDate => {
                    tr("Установлена последняя версия", "You are on the latest version").into()
                }
                State::Downloading(_, total) => {
                    let done = self.progress.load(Ordering::Relaxed).min(*total);
                    let pct = if *total > 0 {
                        (done * 100 / *total).min(100)
                    } else {
                        0
                    };
                    format!(
                        "{} {pct}%",
                        tr("Загружаем обновление…", "Downloading update…")
                    )
                }
                State::ReadyToInstall(v, _) => format!(
                    "{} {v}",
                    tr(
                        "Готово к установке · версия",
                        "Ready to install · version"
                    )
                ),
                State::Available(r) => format!(
                    "{} {} · {} {}",
                    tr("Доступна версия", "Version available"),
                    r.version,
                    r.bytes.div_ceil(1_000_000),
                    tr("МБ", "MB")
                ),
                State::Failed => tr(
                    "Не удалось обновить MORA. Проверьте подключение и повторите попытку.",
                    "Failed to update MORA. Check your connection and try again.",
                )
                .into(),
            }
        }

        pub fn action_label(&self) -> &'static str {
            match &self.state {
                State::ReadyToInstall(_, _) => tr("Установить", "Install"),
                State::Available(_) => tr("Скачать", "Download"),
                State::Checking => tr("Проверка…", "Checking…"),
                State::Downloading(_, _) => tr("Загрузка…", "Downloading…"),
                _ => tr("Проверить", "Check"),
            }
        }

        pub fn check(&mut self) {
            if self.pending.is_some() {
                return;
            }
            self.state = State::Checking;
            self.pending = Some(tokio::spawn(check()));
        }

        fn start_download(&mut self, release: Release) {
            let total = release.bytes;
            let version = release.version.clone();
            self.progress.store(0, Ordering::Relaxed);
            self.state = State::Downloading(version, total);
            self.show = true;
            self.pending = Some(tokio::spawn(download(release, self.progress.clone())));
        }

        pub fn trigger_action(&mut self, ctx: &Context) -> bool {
            let ready = std::mem::replace(&mut self.state, State::Idle);
            match ready {
                State::ReadyToInstall(_v, path) => {
                    if launch_installer(&path) {
                        let _ = path.keep();
                        ctx.send_viewport_cmd(ViewportCommand::Close);
                        return true;
                    }
                    self.state = State::Failed;
                }
                State::Available(r) => {
                    self.start_download(r);
                }
                other => {
                    self.state = other;
                    self.check();
                }
            }
            false
        }

        pub fn poll(&mut self, ctx: &Context) -> bool {
            if let Some(task) = &mut self.pending {
                ctx.request_repaint_after(Duration::from_millis(120));
                if task.is_finished() {
                    let result =
                        tokio::runtime::Handle::current().block_on(self.pending.take().unwrap());
                    match result {
                        Ok(Ok(Ready::Checked(Some(release)))) => {
                            if self.auto_update {
                                self.start_download(release);
                            } else {
                                self.state = State::Available(release);
                                self.show = true;
                            }
                        }
                        Ok(Ok(Ready::Checked(None))) => {
                            self.state = State::UpToDate;
                        }
                        Ok(Ok(Ready::Downloaded(version, path))) => {
                            self.state = State::ReadyToInstall(version, path);
                            self.show = true;
                        }
                        _ => {
                            self.state = State::Failed;
                        }
                    }
                }
            }
            if !self.show {
                return false;
            }
            let (title, subtitle, progress, primary_label, can_install) = match &self.state {
                State::Downloading(v, total) => {
                    let done = self.progress.load(Ordering::Relaxed).min(*total);
                    let frac = if *total > 0 {
                        (done as f64 / *total as f64).clamp(0., 1.) as f32
                    } else {
                        0.
                    };
                    let pct = (frac * 100.).round() as u32;
                    (
                        tr("Обновление MORA", "MORA Update"),
                        format!("{} {v} · {pct}%", tr("Загружаем", "Downloading")),
                        Some(frac),
                        None,
                        false,
                    )
                }
                State::ReadyToInstall(v, _) => (
                    tr("Обновление готово", "Update ready"),
                    format!(
                        "{} {v}. {}",
                        tr("Загружена MORA", "Downloaded MORA"),
                        tr(
                            "MORA перезапустится и сохранит медиатеку.",
                            "MORA will restart and keep your library."
                        )
                    ),
                    None,
                    Some(tr("Установить", "Install")),
                    true,
                ),
                State::Available(r) => (
                    tr("Доступно обновление", "Update available"),
                    format!(
                        "{} {} · {} {}",
                        tr("Версия", "Version"),
                        r.version,
                        r.bytes.div_ceil(1_000_000),
                        tr("МБ", "MB")
                    ),
                    None,
                    Some(tr("Скачать", "Download")),
                    false,
                ),
                _ => {
                    self.show = false;
                    return false;
                }
            };

            let c = palette(ctx);
            let width = (ctx.screen_rect().width() - 36.).clamp(260., 332.);
            let frame = Frame::NONE
                .fill(c.bg)
                .corner_radius(16)
                .shadow(epaint::Shadow {
                    offset: [0, 12],
                    blur: 32,
                    spread: 0,
                    color: Color32::from_black_alpha(128),
                })
                .stroke(Stroke::new(1_f32, c.accent.gamma_multiply(0.35)))
                .inner_margin(14);

            let mut do_primary = false;
            let mut dismiss = false;
            Area::new(Id::new("mora-update-toast"))
                .order(Order::Foreground)
                .interactable(true)
                .anchor(Align2::RIGHT_BOTTOM, vec2(-18., -102.))
                .show(ctx, |ui| {
                    frame.show(ui, |ui| {
                        ui.set_width(width - 28.);
                        ui.spacing_mut().item_spacing.y = 8.;
                        let head = row(ui, ui.available_width(), 26.);
                        let badge =
                            Rect::from_center_size(head.left_center() + vec2(13., 0.), vec2(26., 26.));
                        ui.painter()
                            .rect_filled(badge, 8, c.accent.gamma_multiply(0.16));
                        glyph(ui, badge.center(), icon::ARROW_CIRCLE_UP, 15., c.accent);
                        bold(
                            ui,
                            head.left_center() + vec2(34., 0.),
                            title,
                            13.5,
                            c.primary,
                            (head.width() - 62.).max(60.),
                        );
                        let close_rect = rect(head.right_top() - vec2(24., 0.), 24., 26.);
                        let close_resp = ui
                            .interact(close_rect, Id::new("update-toast-close"), egui::Sense::click())
                            .on_hover_text(tr("Скрыть", "Dismiss"))
                            .on_hover_cursor(egui::CursorIcon::PointingHand);
                        glyph(
                            ui,
                            close_rect.center(),
                            icon::X,
                            14.,
                            if close_resp.hovered() {
                                c.primary
                            } else {
                                c.muted
                            },
                        );
                        if close_resp.clicked() {
                            dismiss = true;
                        }

                        ui.label(egui::RichText::new(&subtitle).size(12.5).color(c.text));

                        if let Some(frac) = progress {
                            let bar = row(ui, ui.available_width(), 6.);
                            ui.painter().rect_filled(bar, 3, c.line);
                            let fill_w = (bar.width() * frac).max(if frac > 0. { 6. } else { 0. });
                            if fill_w > 0. {
                                ui.painter().rect_filled(
                                    rect(bar.min, fill_w, bar.height()),
                                    3,
                                    c.accent,
                                );
                            }
                        } else if let Some(primary) = primary_label {
                            ui.add_space(2.);
                            let inner_w = ui.available_width();
                            let later_w = 84_f32;
                            let primary_w = (inner_w - later_w - 8.).max(110.);
                            let bar = row(ui, inner_w, 32.);
                            if solid_button(
                                ui,
                                rect(bar.min, primary_w, 32.),
                                "update-install",
                                if can_install {
                                    icon::ARROW_CLOCKWISE
                                } else {
                                    icon::DOWNLOAD_SIMPLE
                                },
                                primary,
                                true,
                                true,
                            ) {
                                do_primary = true;
                            }
                            if solid_button(
                                ui,
                                rect(bar.right_top() - vec2(later_w, 0.), later_w, 32.),
                                "update-later",
                                "",
                                tr("Позже", "Later"),
                                false,
                                true,
                            ) {
                                dismiss = true;
                            }
                        }
                    });
                });

            if dismiss {
                self.show = false;
            }
            if do_primary {
                if can_install {
                    self.show = false;
                }
                if self.trigger_action(ctx) {
                    return true;
                }
            }
            false
        }
    }

    pub fn cleanup_background(data_dir: Option<PathBuf>) {
        tokio::task::spawn_blocking(move || {
            cleanup_temp_installers(&std::env::temp_dir());
            if let Some(data) = data_dir
                && let Some(local) = std::env::var_os("LOCALAPPDATA")
            {
                cleanup_profile_data(&data, std::path::Path::new(&local));
            }
        });
    }

    fn launch_installer(path: &std::path::Path) -> bool {
        std::process::Command::new(path)
            .args(["--updated", "/S", "--force-run"])
            .spawn()
            .is_ok()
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

#[test]
fn cleanup_never_treats_the_parent_of_a_custom_data_folder_as_a_profile() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = temp.path().join("Local");
    let project = temp.path().join("project");
    let data = project.join("data");
    let resources = project.join("resources");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::create_dir(&resources).unwrap();
    std::fs::write(resources.join("song.wav"), b"mine").unwrap();
    std::fs::write(project.join("uninstall.exe"), b"other app").unwrap();
    std::fs::write(project.join("tauri-window.json"), b"{}").unwrap();
    cleanup_profile_data(&data, &app_data);
    assert!(resources.join("song.wav").exists());
    assert!(project.join("uninstall.exe").exists());
}

#[test]
fn cleanup_needs_a_legacy_marker_and_never_follows_a_profile_link() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("MORA");
    let resources = profile.join("resources");
    std::fs::create_dir_all(&resources).unwrap();
    std::fs::create_dir(profile.join("data")).unwrap();
    cleanup_profile_data(&profile.join("data"), temp.path());
    assert!(resources.is_dir());
    #[cfg(unix)]
    {
        let link = temp.path().join("MORA-Native-Preview");
        std::fs::write(profile.join("tauri-window.json"), b"{}").unwrap();
        std::os::unix::fs::symlink(&profile, &link).unwrap();
        cleanup_profile_data(&link.join("data"), temp.path());
        assert!(resources.is_dir());
    }
}

#[test]
fn cleanup_leaves_existing_library_snapshots_intact() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("MORA");
    let snapshot = profile.join("upgrade-backups/0.5.24/automix.sqlite");
    std::fs::create_dir_all(snapshot.parent().unwrap()).unwrap();
    std::fs::create_dir(profile.join("data")).unwrap();
    std::fs::write(profile.join("tauri-window.json"), b"{}").unwrap();
    std::fs::write(&snapshot, b"saved library").unwrap();
    cleanup_profile_data(&profile.join("data"), temp.path());
    assert!(snapshot.exists());
}

#[test]
fn cleanup_does_not_remove_active_or_unrelated_installers() {
    let temp = tempfile::tempdir().unwrap();
    let active = temp.path().join("MORA-Setup-8tQs43.exe");
    let other = temp.path().join("MORA-Setup-user-copy.exe");
    std::fs::write(&active, b"new").unwrap();
    std::fs::File::create(&other)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH)
        .unwrap();
    cleanup_temp_installers(temp.path());
    assert!(active.exists());
    assert!(other.exists());
}

#[test]
fn cleanup_removes_legacy_tauri_leftovers_and_temp_installers_only() {
    let temp = tempfile::tempdir().unwrap();
    let stale_exe = temp.path().join("MORA-Setup-0.6.3.exe");
    let keep_tmp = temp.path().join("other.tmp");
    std::fs::File::create(&stale_exe)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH)
        .unwrap();
    std::fs::write(&keep_tmp, b"keep").unwrap();
    cleanup_temp_installers(temp.path());
    assert!(!stale_exe.exists());
    assert!(keep_tmp.exists());

    let local = tempfile::tempdir().unwrap();
    let profile = local.path().join("MORA");
    std::fs::create_dir(&profile).unwrap();
    let data = profile.join("data");
    std::fs::create_dir(&data).unwrap();
    std::fs::write(data.join("native.sqlite"), b"db").unwrap();
    std::fs::write(profile.join("desktop.json"), b"{}").unwrap();
    std::fs::write(profile.join("desktop.json.bak"), b"{}").unwrap();
    std::fs::write(profile.join("tauri-window.json"), b"{}").unwrap();
    std::fs::write(profile.join("tauri-secret.bin"), b"sec").unwrap();

    for dir in [
        "webview2",
        "resources",
        "app-updates",
        "resolver-updates",
        "app-updates.download-rq1DBK",
    ] {
        let p = profile.join(dir);
        std::fs::create_dir(&p).unwrap();
        std::fs::write(p.join("junk.bin"), b"junk").unwrap();
    }
    for file in [
        "WebView2Loader.dll",
        "uninstall.exe",
        "backend-port",
        "plugin-unsafe-mode.json",
        "playback-recovery.json",
        "playback-recovery-position.json",
        "playback-restart.json",
    ] {
        std::fs::write(profile.join(file), b"junk").unwrap();
    }

    cleanup_profile_data(&data, local.path());

    assert!(data.join("native.sqlite").exists());
    assert!(profile.join("desktop.json").exists());
    assert!(profile.join("desktop.json.bak").exists());
    assert!(profile.join("tauri-window.json").exists());
    assert!(profile.join("tauri-secret.bin").exists());
    for dir in [
        "webview2",
        "resources",
        "app-updates",
        "resolver-updates",
        "app-updates.download-rq1DBK",
    ] {
        assert!(!profile.join(dir).exists(), "{dir} should be deleted");
    }
    for file in [
        "WebView2Loader.dll",
        "uninstall.exe",
        "backend-port",
        "plugin-unsafe-mode.json",
        "playback-recovery.json",
        "playback-recovery-position.json",
        "playback-restart.json",
    ] {
        assert!(!profile.join(file).exists(), "{file} should be deleted");
    }
}
