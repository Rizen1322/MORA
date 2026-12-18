#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod secrets;
mod profile;
mod power;
mod process;
mod hotkeys;
mod postcard_video;
use process::ManagedChild;
use serde_json::{json, Value};
use std::{env, fs, io::{BufRead, BufReader, Write}, path::{Path, PathBuf}, process::{Child, Command, Stdio}, sync::{atomic::{AtomicBool, AtomicUsize, Ordering}, mpsc, Mutex}, time::{Duration, Instant}};
use std::os::windows::process::CommandExt;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri::{menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder}, tray::{TrayIconBuilder, TrayIconEvent, MouseButton, MouseButtonState}};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const COMPACT_WIDTH: f64 = 420.0;
const COMPACT_HEIGHT: f64 = 176.0;

struct CompactRestore {
    position: tauri::PhysicalPosition<i32>,
    size: tauri::PhysicalSize<u32>,
    maximized: bool,
}

struct Session {
    child: Mutex<ManagedChild>,
    transport: mpsc::SyncSender<&'static str>,
    close_to_tray: Mutex<bool>,
    compact: Mutex<Option<CompactRestore>>,
    compact_snapping: AtomicBool,
    compact_bounds: Mutex<Option<(Instant, i32, i32)>>,
    hotkeys: hotkeys::HotkeyManager,
    profile: PathBuf,
    data_dir: PathBuf,
    resources: PathBuf,
    token: String,
    pcm: String,
    port: u16,
    quitting: AtomicBool,
    exit_ready: AtomicBool,
    maintenance: AtomicBool,
    power: AtomicUsize,
    restart_generation: AtomicUsize,
    webview_visible: Mutex<Option<bool>>,
    prefs: Mutex<Value>,
    window_bounds: Mutex<Option<(Instant, Value)>>,
    tray_state: Mutex<TrayState>,
}

#[derive(Clone)]
struct TrayState {
    playing: bool,
    title: String,
    artist: String,
    liked: bool,
    muted: bool,
    volume: u8,
    room_code: String,
    room_members: u32,
    window_visible: bool,
    compact: bool,
}

impl Default for TrayState {
    fn default() -> Self {
        Self {
            playing: false,
            title: String::new(),
            artist: String::new(),
            liked: false,
            muted: false,
            volume: 100,
            room_code: String::new(),
            room_members: 0,
            window_visible: true,
            compact: false,
        }
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn format_tray_tooltip(t: &TrayState) -> String {
    let room_tag = if !t.room_code.is_empty() {
        format!(" · Комната {} ({})", t.room_code, t.room_members.max(1))
    } else {
        String::new()
    };
    if t.title.is_empty() {
        return format!("MORA{room_tag}\nГотов к воспроизведению");
    }
    let prefix = if t.playing { "▶" } else { "⏸" };
    let title = truncate_chars(&t.title, 44);
    let artist = truncate_chars(&t.artist, 36);
    if artist.is_empty() {
        format!("{prefix} {title}\nMORA{room_tag}")
    } else {
        format!("{prefix} {title}\n{artist}\nMORA{room_tag}")
    }
}

fn build_tray_menu(app: &tauri::AppHandle, t: &TrayState) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let header_text = if t.title.is_empty() {
        "MORA — Ничего не играет".to_string()
    } else {
        let icon = if t.playing { "▶" } else { "⏸" };
        let title = truncate_chars(&t.title, 34);
        let artist = truncate_chars(&t.artist, 24);
        if artist.is_empty() { format!("{icon}  {title}") } else { format!("{icon}  {title} — {artist}") }
    };
    let header = MenuItemBuilder::with_id("now_playing", header_text).enabled(false).build(app)?;
    let mut builder = MenuBuilder::new(app).item(&header);
    if !t.room_code.is_empty() {
        builder = builder.text("open_room", format!("●  Комната {} · {} уч.", t.room_code, t.room_members.max(1)));
    }

    let vol_title = if t.muted || t.volume == 0 {
        "🔇  Без звука".to_string()
    } else {
        format!("🔊  Громкость ({}%)", t.volume)
    };
    let mark = |target: u8| if !t.muted && t.volume.abs_diff(target) <= 8 { "● " } else { "   " };
    let volume_menu = SubmenuBuilder::with_id(app, "volume_menu", vol_title)
        .text("vol-100", format!("{}100%", mark(100)))
        .text("vol-75", format!("{}75%", mark(75)))
        .text("vol-50", format!("{}50%", mark(50)))
        .text("vol-25", format!("{}25%", mark(25)))
        .separator()
        .text("mute", if t.muted || t.volume == 0 { "🔊  Включить звук" } else { "🔇  Выключить звук" })
        .build()?;

    builder
        .separator()
        .text("toggle", if t.playing { "⏸  Пауза" } else { "▶  Продолжить" })
        .text("next", "⏭  Следующий трек")
        .text("prev", "⏮  Предыдущий трек")
        .text("like", if t.liked { "♥  Убрать из любимого" } else { "♡  Нравится" })
        .text("dislike", "✕  Не нравится")
        .separator()
        .item(&volume_menu)
        .separator()
        .text("toggle_window", if t.window_visible { "▣  Свернуть в трей" } else { "▣  Открыть MORA" })
        .text("toggle_compact", if t.compact { "◱  Обычное окно" } else { "◱  Мини-плеер" })
        .text("quit", "⏻  Выйти из MORA")
        .build()
}

fn refresh_tray(app: &tauri::AppHandle) {
    let Some(tray) = app.tray_by_id("mora") else { return; };
    let snapshot = app.state::<Session>().tray_state.lock().unwrap().clone();
    let _ = tray.set_tooltip(Some(format_tray_tooltip(&snapshot)));
    if let Ok(menu) = build_tray_menu(app, &snapshot) {
        let _ = tray.set_menu(Some(menu));
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = &input[i + 1..i + 3];
            if let Ok(val) = u8::from_str_radix(hex, 16) {
                out.push(val);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_mora_join_arg(args: &[String]) -> Option<(String, Option<String>)> {
    for raw in args {
        let trimmed = raw.trim().trim_matches(|c| c == '"' || c == '\'');
        let Some(rest) = trimmed.strip_prefix("mora://").or_else(|| trimmed.strip_prefix("MORA://")) else {
            continue;
        };
        let rest = rest.trim_matches('/');
        let (path_part, query_part) = rest.split_once('?').unwrap_or((rest, ""));
        let segments: Vec<&str> = path_part.split('/').filter(|s| !s.is_empty()).collect();
        let candidate = if segments.len() >= 2 && segments[0].eq_ignore_ascii_case("join") {
            Some(segments[1])
        } else if segments.len() == 1 {
            Some(segments[0])
        } else {
            None
        };
        if let Some(raw_code) = candidate {
            let code = raw_code.trim().to_uppercase();
            if (4..=10).contains(&code.len()) && code.chars().all(|c| c.is_ascii_alphanumeric()) {
                let mut relay = None;
                for pair in query_part.split('&') {
                    if let Some((k, v)) = pair.split_once('=') {
                        if k == "relay" && !v.is_empty() {
                            relay = Some(percent_decode(v));
                        }
                    }
                }
                return Some((code, relay));
            }
        }
    }
    None
}

fn register_mora_protocol() {
    let Ok(exe) = env::current_exe() else { return; };
    let exe_str = exe.to_string_lossy();
    let command = format!("\"{exe_str}\" \"%1\"");
    let _ = Command::new("reg.exe").args(["add", r"HKCU\Software\Classes\mora", "/ve", "/d", "URL:MORA Protocol", "/f"]).creation_flags(0x08000000).output();
    let _ = Command::new("reg.exe").args(["add", r"HKCU\Software\Classes\mora", "/v", "URL Protocol", "/d", "", "/f"]).creation_flags(0x08000000).output();
    let _ = Command::new("reg.exe").args(["add", r"HKCU\Software\Classes\mora\shell\open\command", "/ve", "/d", &command, "/f"]).creation_flags(0x08000000).output();
}

fn dispatch_room_join(app: &tauri::AppHandle, window: &tauri::WebviewWindow, code: &str, relay: Option<&str>) {
    if let Some(state) = app.try_state::<Session>() {
        if let Ok(mut child) = state.child.lock() {
            if let Some(stdin) = child.stdin.as_mut() {
                let _ = writeln!(stdin, "{}", json!({
                    "type": "room-join",
                    "code": code,
                    "relayUrl": relay.unwrap_or(""),
                }));
            }
        }
    }
    let w = window.clone();
    let payload = json!({ "code": code, "relayUrl": relay });
    let _ = app.run_on_main_thread(move || {
        show_window(&w);
        let _ = w.eval(format!("window.__moraDispatchRoomJoin?.({payload});"));
    });
}
struct Maintenance<'a>(&'a AtomicBool);
impl Drop for Maintenance<'_> { fn drop(&mut self) { self.0.store(false, Ordering::Release); } }
fn save_preferences(state: &Session, key: &str, value: Value) -> Result<(), String> {
    let mut prefs = state.prefs.lock().unwrap();
    let mut next = prefs.clone();
    next[key] = value;
    write_preferences(&state.profile, &next)?;
    *prefs = next;
    Ok(())
}
fn write_preferences(profile: &Path, prefs: &Value) -> Result<(), String> {
    let target = profile.join("tauri-window.json");
    let temporary = profile.join("tauri-window.json.tmp");
    fs::write(&temporary, serde_json::to_vec(prefs).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(temporary, target).map_err(|e| e.to_string())
}
fn stage_window_bounds(window: &tauri::WebviewWindow) {
    let state = window.state::<Session>();
    if state.compact.lock().unwrap().is_some() || window.is_minimized().unwrap_or(true) { return; }
    let maximized = window.is_maximized().unwrap_or(false);
    let bounds = if maximized {
        let pending = state.window_bounds.lock().unwrap().as_ref().map(|(_, bounds)| bounds.clone());
        pending.unwrap_or_else(|| state.prefs.lock().unwrap()["window"].clone())
    } else {
        match (window.outer_position(), window.outer_size()) {
            (Ok(p), Ok(s)) => json!({"x":p.x,"y":p.y,"width":s.width,"height":s.height}), _ => return,
        }
    };
    if bounds.is_object() {
        let mut bounds = bounds;
        bounds["maximized"] = json!(maximized);
        *state.window_bounds.lock().unwrap() = Some((Instant::now() + Duration::from_millis(250), bounds));
    }
}
struct SnapGuard<'a>(&'a AtomicBool);
impl Drop for SnapGuard<'_> { fn drop(&mut self) { self.0.store(false, Ordering::Release); } }
fn snap_compact_position(
    pos_x: i32, pos_y: i32, win_w: u32, win_h: u32,
    work_x: i32, work_y: i32, work_w: u32, work_h: u32, threshold: i32,
) -> Option<(i32, i32)> {
    let right = work_x + work_w as i32;
    let bottom = work_y + work_h as i32;
    let w = win_w as i32;
    let h = win_h as i32;
    let nx = if (pos_x - work_x).abs() <= threshold { work_x }
        else if ((pos_x + w) - right).abs() <= threshold { right - w }
        else { pos_x };
    let ny = if (pos_y - work_y).abs() <= threshold { work_y }
        else if ((pos_y + h) - bottom).abs() <= threshold { bottom - h }
        else { pos_y };
    (nx != pos_x || ny != pos_y).then_some((nx, ny))
}
fn handle_compact_moved(window: &tauri::WebviewWindow) {
    let state = window.state::<Session>();
    if state.compact.lock().unwrap().is_none() || window.is_minimized().unwrap_or(true) { return; }
    if state.compact_snapping.swap(true, Ordering::AcqRel) { return; }
    let _guard = SnapGuard(&state.compact_snapping);
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else { return; };
    let mut final_pos = (pos.x, pos.y);
    if let Ok(Some(monitor)) = window.current_monitor() {
        let area = monitor.work_area();
        let threshold = ((24.0 * monitor.scale_factor()).round() as i32).max(24);
        if let Some((nx, ny)) = snap_compact_position(
            pos.x, pos.y, size.width, size.height,
            area.position.x, area.position.y, area.size.width, area.size.height, threshold,
        ) {
            if window.set_position(tauri::PhysicalPosition::new(nx, ny)).is_ok() {
                final_pos = (nx, ny);
            }
        }
    }
    *state.compact_bounds.lock().unwrap() = Some((Instant::now() + Duration::from_millis(250), final_pos.0, final_pos.1));
}
fn flush_window_bounds(state: &Session, force: bool) {
    let mut prefs = state.prefs.lock().unwrap();
    let now = Instant::now();
    let mut next = prefs.clone();
    let mut changed = false;
    {
        let mut pending = state.window_bounds.lock().unwrap();
        if pending.as_ref().is_some_and(|(due, _)| force || *due <= now) {
            let (_, bounds) = pending.take().unwrap();
            if prefs["window"] != bounds {
                next["window"] = bounds;
                changed = true;
            }
        }
    }
    {
        let mut pending_compact = state.compact_bounds.lock().unwrap();
        if pending_compact.as_ref().is_some_and(|(due, _, _)| force || *due <= now) {
            let (_, cx, cy) = pending_compact.take().unwrap();
            let jx = json!(cx);
            let jy = json!(cy);
            if prefs["compactX"] != jx || prefs["compactY"] != jy {
                next["compactX"] = jx;
                next["compactY"] = jy;
                changed = true;
            }
        }
    }
    if changed {
        match write_preferences(&state.profile, &next) {
            Ok(()) => *prefs = next,
            Err(error) => eprintln!("window preferences: {error}"),
        }
    }
}
fn random_hex() -> Result<String, String> {
    let mut bytes = [0u8; 32]; getrandom::fill(&mut bytes).map_err(|_| "random generator failed")?;
    Ok(bytes.iter().map(|v| format!("{v:02x}")).collect())
}
fn recover_data_dir(data: &Path) -> Result<(), String> {
    let mut name = data.as_os_str().to_os_string(); name.push(".importing"); let staging = PathBuf::from(name);
    if staging.exists() && !data.exists() {
        if !staging.join(".import-complete").is_file() { return Err("Найдена незавершённая копия медиатеки; файлы сохранены для восстановления".into()); }
        fs::rename(&staging, data).map_err(|e| format!("Не удалось восстановить медиатеку: {e}"))?;
        let _ = fs::remove_file(data.join(".import-complete"));
    }
    Ok(())
}
fn future_path(path: &Path) -> Result<PathBuf, String> {
    let mut current = if path.is_absolute() { path.to_path_buf() } else { env::current_dir().map_err(|e| e.to_string())?.join(path) };
    let mut tail = Vec::new();
    while !current.exists() {
        tail.push(current.file_name().ok_or("Некорректная папка")?.to_os_string());
        if !current.pop() { return Err("Некорректная папка".into()); }
    }
    let mut result = fs::canonicalize(current).map_err(|e| e.to_string())?;
    for component in tail.iter().rev() { result.push(component); }
    Ok(PathBuf::from(result.to_string_lossy().to_lowercase()))
}
fn import_paths_overlap(source: &Path, data: &Path) -> Result<bool, String> {
    let mut name = data.as_os_str().to_os_string(); name.push(".importing");
    let source = future_path(source)?; let data = future_path(data)?; let staging = future_path(&PathBuf::from(name))?;
    Ok(source.starts_with(&data) || data.starts_with(&source) || source.starts_with(&staging) || staging.starts_with(&source))
}
fn spawn_backend(profile: &Path, resources: &Path, token: &str, pcm: &str, port: u16) -> Result<(ManagedChild, u16, bool), String> {
    let node = env::var_os("AUTOMIX_NODE_PATH").map(PathBuf::from).unwrap_or_else(|| resources.join("node/node.exe"));
    let entry = env::var_os("AUTOMIX_BACKEND_ENTRY").map(PathBuf::from).unwrap_or_else(|| resources.join("backend/tauri-backend.mjs"));
    let network = env::var_os("AUTOMIX_NETWORK_RUST").map(PathBuf::from).unwrap_or_else(|| resources.join("network/mora-network.exe"));
    let old = profile::read_settings(profile)?;
    let data = old["dataDir"].as_str().filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| profile.join("data"));
    recover_data_dir(&data)?;
    let key = secrets::secret_key(profile)?;
    let mut command = Command::new(node);
    command.arg(entry).env_remove("HOST").env_remove("PORT").env_remove("ACCESS_TOKEN").env_remove("ELECTRON_RUN_AS_NODE")
        .env("AUTOMIX_PROFILE_DIR", profile).env("AUTOMIX_DATA_DIR", &data).env("AUTOMIX_ROOT", resources)
        .env("AUTOMIX_DESKTOP", "1").env("AUTOMIX_WEB_DIST", resources.join("web"))
        .env("AUTOMIX_ANALYSIS_WORKER", resources.join("backend/analysisWorker.mjs"))
        .env("AUTOMIX_RUST_CORE", resources.join("audio/mora-audio.exe")).env("AUTOMIX_NETWORK_RUST", network)
        .env("AUTOMIX_VERSION", env!("CARGO_PKG_VERSION"))
        .env("AUTOMIX_DECODER_RUST", resources.join("decoder/mora-decode.exe"))
        .env("FFMPEG_PATH", resources.join("ffmpeg/ffmpeg.exe")).env("FFPROBE_PATH", resources.join("ffmpeg/ffprobe.exe"))
        .env("YTDLP_PATH", resources.join("yt-dlp/yt-dlp.exe")).env("STEMS_PYTHON", "")
        .env("AUTOMIX_LAUNCH_TOKEN", token).env("AUTOMIX_DESKTOP_PCM_TOKEN", pcm).env("AUTOMIX_SECRET_KEY", key)
        .env("AUTOMIX_SHELL_HANDSHAKE", "1")
        .env("AUTOMIX_PORT", port.to_string()).env("AUTOMIX_KEEP_PORT", if port == 0 { "0" } else { "1" })
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).creation_flags(0x08000000);
    let mut child = ManagedChild::spawn(&mut command).map_err(|e| format!("backend launch: {e}"))?;
    child.stdin.as_mut().ok_or("backend input unavailable")?
        .write_all(b"{\"type\":\"launch\"}\n").map_err(|e| format!("backend launch: {e}"))?;
    let stdout = child.stdout.take().ok_or("backend output unavailable")?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        if let Some(value) = line.strip_prefix("MORA_BACKEND ") {
            if let Ok(message) = serde_json::from_str::<Value>(value) { let _ = tx.send(message); }
        }
    });
    let mut deadline = Instant::now() + Duration::from_secs(90);
    let message = loop {
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(message) if message["type"] == "backup" => {
                deadline = Instant::now() + Duration::from_secs(600);
            }
            Ok(message) if message["type"] == "starting" => {
                deadline = Instant::now() + Duration::from_secs(90);
            }
            Ok(message) => break message,
            Err(error) => {
                child.close_job();
                let _ = child.wait();
                return Err(match error {
                    mpsc::RecvTimeoutError::Timeout => "Локальный сервис превысил время запуска",
                    mpsc::RecvTimeoutError::Disconnected => "Локальный сервис завершился при запуске",
                }.into());
            }
        }
    };
    let port = message["port"].as_u64().and_then(|n| u16::try_from(n).ok()).filter(|n| *n != 0);
    if message["type"] != "ready" || port.is_none() {
        child.close_job();
        let _ = child.wait();
        return Err(message["message"].as_str().unwrap_or("Локальный сервис вернул неверный ответ").to_owned());
    }
    Ok((child, port.unwrap(), message["recovery"].as_bool().unwrap_or(false)))
}
fn stop_child(child: &mut ManagedChild, preserve: bool) {
    if let Some(stdin) = child.stdin.as_mut() { let _ = stdin.write_all(if preserve { b"{\"type\":\"restart\"}\n" } else { b"{\"type\":\"shutdown\"}\n" }); }
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) { break; }
        std::thread::sleep(Duration::from_millis(50));
    }
    child.close_job();
    let _ = child.wait();
}
fn launch_update(child: &mut ManagedChild, installer: &Path, recover: impl FnOnce(&mut ManagedChild) -> Result<(), String>) -> Result<(), String> {
    stop_child(child, true);
    if let Err(error) = Command::new(installer).args(["--updated", "/S", "--force-run"]).spawn() {
        let message = format!("Не удалось запустить установщик: {error}");
        recover(child).map_err(|error| format!("{message}. Не удалось восстановить сервис: {error}"))?;
        return Err(message);
    }
    Ok(())
}
fn restart_child(state: &Session, stop: bool) -> Result<(), String> {
    let mut child = state.child.lock().unwrap();
    if state.maintenance.load(Ordering::Acquire) { return Err("Дождитесь окончания переноса медиатеки".into()); }
    if stop { stop_child(&mut child, true); }
    else if !matches!(child.try_wait(), Ok(Some(_))) { return Ok(()); }
    else { child.close_job(); }
    let (mut replacement, _, recovery) = spawn_backend(&state.profile, &state.resources, &state.token, &state.pcm, state.port)?;
    if stop && recovery {
        if let Some(stdin) = replacement.stdin.as_mut() { let _ = writeln!(stdin, "{}", json!({"type":"recovery", "restore":true})); }
    } else { offer_recovery(&mut replacement, recovery); }
    *child = replacement;
    if stop { state.restart_generation.fetch_add(1, Ordering::Release); }
    Ok(())
}
fn offer_recovery(child: &mut Child, recovery: bool) {
    // The queue is checkpointed continuously; restoring it is the normal path, not a question.
    if recovery {
        if let Some(stdin) = child.stdin.as_mut() {
            let _ = writeln!(stdin, "{}", json!({"type":"recovery", "restore":true}));
        }
    }
}
fn validate_export(contents: &str) -> Result<(), String> {
    if contents.len() > 128 * 1024 * 1024 { return Err("Экспорт превышает 128 МБ".into()); }
    serde_json::from_str::<Value>(contents).map(|_| ()).map_err(|_| "Некорректный JSON экспорта".into())
}
fn validate_postcard(contents: &str) -> Result<(), String> {
    if contents.len() > 8 * 1024 * 1024 { return Err("Открытка превышает 8 МБ".into()); }
    let head = contents.strip_prefix("<!doctype html><html lang=\"ru\">")
        .or_else(|| contents.strip_prefix("<!doctype html><html lang=\"en\">"));
    if !head.is_some_and(|s| s.starts_with(concat!(
        "<head><meta charset=\"utf-8\">\n",
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; base-uri 'none'\">"
    ))) || !contents.contains("src=\"data:audio/wav;base64,UklGR") || !contents.ends_with("</main></body></html>") {
        return Err("Некорректный формат открытки".into());
    }
    Ok(())
}
fn postcard_filename(title: &str) -> String {
    let safe: String = title.chars().take(80).map(|c| {
        if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c }
    }).collect();
    format!("MORA - {safe}.html")
}
fn write_postcard(path: &Path, contents: &str) -> Result<(), String> {
    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("html")) {
        return Err("Выберите файл с расширением .html".into());
    }
    fs::write(path, contents).map_err(|e| format!("Не удалось сохранить открытку: {e}"))
}
#[tauri::command]
async fn desktop_action(window: tauri::WebviewWindow, action: String, value: Option<Value>) -> Result<Value, String> {
    if matches!(action.as_str(), "save-export" | "save-postcard" | "pick-folder" | "close-to-tray" | "install-update" | "restart-backend" | "import-library") {
        return tauri::async_runtime::spawn_blocking(move || run_desktop_action(&window, &action, value))
            .await.map_err(|error| error.to_string())?;
    }
    run_desktop_action(&window, &action, value)
}
fn run_desktop_action(window: &tauri::WebviewWindow, action: &str, value: Option<Value>) -> Result<Value, String> {
    let state = window.state::<Session>();
    match action {
        "save-postcard" => {
            let data = value.ok_or("Нет данных открытки")?;
            let contents = data["contents"].as_str().ok_or("Нет содержимого открытки")?;
            let frame = data["frame"].as_str();
            if frame.is_none() { validate_postcard(contents)?; }
            let name = postcard_filename(data["title"].as_str().unwrap_or("Postcard"));
            let dialog = window.app_handle().dialog().file().set_parent(window)
                .set_title("Сохранить музыкальную открытку");
            let selected = if frame.is_some() {
                dialog.set_file_name(format!("{}.mp4", name.trim_end_matches(".html")))
                    .add_filter("MP4", &["mp4"]).blocking_save_file()
            } else {
                dialog.set_file_name(name).add_filter("HTML", &["html"]).blocking_save_file()
            };
            let Some(file) = selected else { return Ok(json!(false)); };
            let path = file.into_path().map_err(|_| "Не удалось выбрать файл")?;
            if let Some(frame) = frame {
                postcard_video::save(&state.resources, &state.profile, &path, frame, contents)?;
            } else {
                write_postcard(&path, contents)?;
            }
            Ok(json!(true))
        }
        "save-export" => {
            let data = value.ok_or("Нет данных экспорта")?;
            let contents = data["contents"].as_str().ok_or("Некорректный экспорт")?;
            validate_export(contents)?;
            let name = match data["name"].as_str() { Some("MORA-playlist.json") => "MORA-playlist.json", _ => "MORA-playlists.json" };
            let selected = window.app_handle().dialog().file().set_title("Сохранить плейлисты").set_file_name(name).add_filter("JSON", &["json"]).blocking_save_file();
            let Some(file) = selected else { return Ok(json!(false)); };
            let path = file.into_path().map_err(|_| "Не удалось выбрать файл")?;
            fs::write(path, contents).map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
            Ok(json!(true))
        }
        "window-drag" => { window.start_dragging().map_err(|e| e.to_string())?; Ok(Value::Null) }
        "window-minimize" => { window.minimize().map_err(|e| e.to_string())?; Ok(Value::Null) }
        "window-maximize" => {
            if state.compact.lock().unwrap().is_some() { return Ok(Value::Null); }
            if window.is_maximized().map_err(|e| e.to_string())? { window.unmaximize() } else { window.maximize() }.map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "window-close" => { window.close().map_err(|e| e.to_string())?; Ok(Value::Null) }
        "window-focus" => {
            show_window(window);
            Ok(Value::Null)
        }
        "close-to-tray" => {
            let enabled = value.and_then(|v| v.as_bool()).ok_or("invalid setting")?;
            save_preferences(&state, "closeToTray", json!(enabled))?;
            *state.close_to_tray.lock().unwrap() = enabled; Ok(json!({"closeToTray":enabled}))
        }
        "window-settings" => {
            let prefs = state.prefs.lock().unwrap();
            Ok(json!({
                "closeToTray": *state.close_to_tray.lock().unwrap(),
                "compact": state.compact.lock().unwrap().is_some(),
                "compactOnTop": prefs["compactOnTop"].as_bool().unwrap_or(true),
                "globalHotkeys": state.hotkeys.is_enabled(),
                "decorated": window.is_decorated().unwrap_or(true),
                "maximized": window.is_maximized().unwrap_or(false),
                "minimized": window.is_minimized().unwrap_or(false),
            }))
        }
        "global-hotkeys" => {
            let enabled = value
                .as_ref()
                .and_then(|v| v.get("enabled").and_then(|e| e.as_bool()).or_else(|| v.as_bool()))
                .ok_or("invalid global-hotkeys setting")?;
            save_preferences(&state, "globalHotkeys", json!(enabled))?;
            state.hotkeys.set_enabled(window.app_handle().clone(), enabled);
            Ok(json!({"enabled": enabled, "globalHotkeys": enabled}))
        }
        "pick-folder" => {
            let selected = window.app_handle().dialog().file().set_title("Папка с музыкой").blocking_pick_folder();
            Ok(selected.and_then(|v| v.into_path().ok()).map(|p| json!(p.to_string_lossy())).unwrap_or(Value::Null))
        }
        "open-data-folder" => {
            Command::new("explorer.exe").arg(&state.data_dir).spawn().map_err(|e| e.to_string())?;
            Ok(json!(""))
        }
        "open-release-notes" | "open-yandex-token" | "open-spotify-url" => {
            use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
            let spotify_url;
            let url = match action {
                "open-yandex-token" => "https://ym-token.marshal.dev/",
                "open-spotify-url" => {
                    let input = value.as_ref().and_then(Value::as_str).ok_or("Некорректная ссылка Spotify")?;
                    spotify_url = tauri::Url::parse(input).map_err(|_| "Некорректная ссылка Spotify")?;
                    let allowed = match (spotify_url.host_str(), spotify_url.path()) {
                        (Some("accounts.spotify.com"), "/authorize") | (Some("developer.spotify.com"), "/dashboard") => true,
                        (Some("open.spotify.com"), path) => path.strip_prefix("/track/").or_else(|| path.strip_prefix("/playlist/"))
                            .is_some_and(|id| id.len() == 22 && id.bytes().all(|c| c.is_ascii_alphanumeric())),
                        _ => false,
                    };
                    if spotify_url.scheme() != "https" || spotify_url.port().is_some() || !spotify_url.username().is_empty()
                        || spotify_url.password().is_some() || !allowed { return Err("Недопустимая ссылка Spotify".into()); }
                    spotify_url.as_str()
                }
                _ => "https://github.com/Rizen1322/MORA/releases",
            };
            let url: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
            let result = unsafe { ShellExecuteW(std::ptr::null_mut(), std::ptr::null(), url.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
            if result as isize <= 32 { return Err("Не удалось открыть браузер".into()); }
            Ok(Value::Null)
        }
        "install-update" => {
            if state.maintenance.load(Ordering::Acquire) { return Err("Дождитесь окончания переноса медиатеки".into()); }
            let directory = state.profile.join("app-updates");
            let pending: Value = serde_json::from_slice(&fs::read(directory.join("pending.json")).map_err(|_| "Обновление не скачано")?).map_err(|_| "Обновление не скачано")?;
            // The backend verified sha512 against the release feed; only a plain installer name inside app-updates is accepted.
            let name = pending["file"].as_str().filter(|n| n.len() > 15 && n.starts_with("MORA-Setup-") && n.ends_with(".exe") && n[11..n.len() - 4].chars().all(|c| c.is_ascii_digit() || c == '.')).ok_or("Некорректное обновление")?;
            let installer = directory.join(name);
            if !installer.is_file() { return Err("Обновление не скачано".into()); }
            if state.maintenance.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() { return Err("Дождитесь окончания переноса медиатеки".into()); }
            let _guard = Maintenance(&state.maintenance);
            flush_window_bounds(&state, true);
            launch_update(&mut state.child.lock().unwrap(), &installer, |child| {
                let (mut replacement, _, recovery) = spawn_backend(&state.profile, &state.resources, &state.token, &state.pcm, state.port)?;
                if recovery { if let Some(stdin) = replacement.stdin.as_mut() { let _ = writeln!(stdin, "{}", json!({"type":"recovery", "restore":true})); } }
                *child = replacement; Ok(())
            })?;
            state.quitting.store(true, Ordering::Release);
            state.exit_ready.store(true, Ordering::Release);
            window.app_handle().exit(0); Ok(Value::Null)
        }
        "restart-backend" => { restart_child(&state, true)?; Ok(Value::Null) }
        "import-library" => {
            let selected = window.app_handle().dialog().file().set_title("Папка медиатеки (с automix.sqlite)").blocking_pick_folder();
            let Some(source) = selected.and_then(|v| v.into_path().ok()) else { return Ok(json!({"status":"cancelled"})) };
            if !source.join("automix.sqlite").is_file() { return Ok(json!({"status":"error", "message":"В папке нет automix.sqlite"})); }
            if import_paths_overlap(&source, &state.data_dir)? { return Ok(json!({"status":"error", "message":"Папки исходной и текущей медиатеки пересекаются"})); }
            use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_YESNO, MB_ICONQUESTION, MB_DEFBUTTON2, IDYES};
            let description = format!("Перенести медиатеку из {}?\n\nИсходная папка не изменится, текущая медиатека будет сохранена резервной копией. На время переноса музыка остановится.\0", source.display());
            let description: Vec<u16> = description.encode_utf16().collect(); let title: Vec<u16> = "Импорт медиатеки\0".encode_utf16().collect();
            if unsafe { MessageBoxW(std::ptr::null_mut(), description.as_ptr(), title.as_ptr(), MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2) } != IDYES { return Ok(json!({"status":"cancelled"})); }
            let source_key = source.parent().and_then(|parent| secrets::read_existing_key(parent).ok().flatten());
            let destination_key = secrets::read_existing_key(&state.profile)?.ok_or("Ключ текущей медиатеки недоступен")?;
            if state.maintenance.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() { return Err("Перенос уже выполняется".into()); }
            let _guard = Maintenance(&state.maintenance);
            let mut child = state.child.lock().unwrap(); stop_child(&mut child, false);
            let node = env::var_os("AUTOMIX_NODE_PATH").map(PathBuf::from).unwrap_or_else(|| state.resources.join("node/node.exe"));
            let mut worker = ManagedChild::spawn(Command::new(node).arg(state.resources.join("backend/import.mjs")).arg(&source).arg(&state.data_dir)
                .env_remove("AUTOMIX_SECRET_KEY").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).creation_flags(0x08000000));
            let mut result = json!({"status":"error", "message":"Не удалось запустить импорт"});
            if let Ok(worker) = worker.as_mut() {
                if let Some(mut stdin) = worker.stdin.take() { let _ = writeln!(stdin, "{}", json!({"source": source_key, "destination": destination_key})); }
                if let Some(stdout) = worker.stdout.take() {
                    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                        if let Ok(message) = serde_json::from_str::<Value>(&line) {
                            match message["type"].as_str() {
                                Some("progress") => if let (Some(done), Some(total)) = (message["done"].as_u64(), message["total"].as_u64()) {
                                    let _ = window.eval(format!("window.__moraImportProgress?.({{done:{done},total:{total}}})"));
                                },
                                Some("done") => result = json!({"status":"done"}),
                                Some("error") => result = json!({"status":"error", "message":message["message"].as_str().unwrap_or("Ошибка импорта")}), _ => {}
                            }
                        }
                    }
                }
                if !matches!(worker.wait(), Ok(status) if status.success()) && result["status"] == "done" { result = json!({"status":"error", "message":"Импорт прерван"}); }
                worker.close_job();
            }
            match spawn_backend(&state.profile, &state.resources, &state.token, &state.pcm, state.port) {
                Ok((replacement, _, _)) => *child = replacement,
                Err(error) => return Err(format!("Импорт завершён, но сервис не запустился: {error}")),
            }
            Ok(result)
        }
        "compact" => {
            let value = value.ok_or("invalid compact setting")?;
            let on = value["on"].as_bool().ok_or("invalid compact setting")?;
            let top = value["onTop"].as_bool()
                .unwrap_or_else(|| state.prefs.lock().unwrap()["compactOnTop"].as_bool().unwrap_or(true));
            if on {
                let enter = state.compact.lock().unwrap().is_none();
                if enter {
                    // Unmaximizing can dispatch window events that also read compact state.
                    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
                    if maximized { window.unmaximize().map_err(|e| e.to_string())?; }
                    let previous = CompactRestore {
                        position: window.outer_position().map_err(|e| e.to_string())?,
                        size: window.inner_size().map_err(|e| e.to_string())?,
                        maximized,
                    };
                    *state.compact.lock().unwrap() = Some(previous);
                    let size = tauri::LogicalSize::new(COMPACT_WIDTH, COMPACT_HEIGHT);
                    window.set_min_size(Some(size)).map_err(|e| e.to_string())?;
                    window.set_max_size(Some(size)).map_err(|e| e.to_string())?;
                    window.set_resizable(false).map_err(|e| e.to_string())?;
                    window.set_size(size).map_err(|e| e.to_string())?;
                    let (saved_x, saved_y) = {
                        let prefs = state.prefs.lock().unwrap();
                        (prefs["compactX"].as_i64(), prefs["compactY"].as_i64())
                    };
                    if let (Some(x), Some(y)) = (saved_x, saved_y) {
                        if (-100000..=100000).contains(&x) && (-100000..=100000).contains(&y) {
                            let size = window.outer_size().unwrap_or(tauri::PhysicalSize::new(COMPACT_WIDTH as u32, COMPACT_HEIGHT as u32));
                            let visible = window.available_monitors().unwrap_or_default().iter().any(|m| {
                                let p = m.position(); let s = m.size();
                                x < i64::from(p.x) + i64::from(s.width) && y < i64::from(p.y) + i64::from(s.height)
                                    && x + i64::from(size.width) > i64::from(p.x) && y + i64::from(size.height) > i64::from(p.y)
                            });
                            if visible {
                                let _ = window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
                            }
                        }
                    }
                }
            } else {
                flush_window_bounds(&state, true);
                let previous = state.compact.lock().unwrap().take();
                if let Some(previous) = previous {
                    window.set_max_size(None::<tauri::LogicalSize<f64>>).map_err(|e| e.to_string())?;
                    window.set_resizable(true).map_err(|e| e.to_string())?;
                    window.set_min_size(Some(tauri::LogicalSize::new(960.0, 680.0))).map_err(|e| e.to_string())?;
                    window.set_size(previous.size).map_err(|e| e.to_string())?;
                    window.set_position(previous.position).map_err(|e| e.to_string())?;
                    if previous.maximized { window.maximize().map_err(|e| e.to_string())?; }
                }
            }
            save_preferences(&state, "compactOnTop", json!(top))?;
            window.set_always_on_top(on && top).map_err(|e| e.to_string())?;
            state.tray_state.lock().unwrap().compact = on;
            refresh_tray(&window.app_handle());
            Ok(json!({"on":on,"onTop":top}))
        }
        "overlay" => Ok(json!({"transparent": value.and_then(|v| v.as_bool()).unwrap_or(false)})),
        "player-state" => {
            if let Some(value) = value {
                let mut tray = state.tray_state.lock().unwrap();
                tray.playing = value["playing"].as_bool().unwrap_or(false);
                tray.title = value["title"].as_str().unwrap_or("").trim().to_string();
                tray.artist = value["artist"].as_str().unwrap_or("").trim().to_string();
                tray.liked = value["liked"].as_bool().unwrap_or(false);
                tray.muted = value["muted"].as_bool().unwrap_or(false);
                if let Some(vol) = value["volume"].as_u64() {
                    tray.volume = vol.min(100) as u8;
                }
                tray.room_code = value["roomCode"].as_str().unwrap_or("").trim().to_uppercase();
                tray.room_members = value["roomMembers"].as_u64().unwrap_or(0).min(99) as u32;
            }
            refresh_tray(&window.app_handle());
            Ok(Value::Null)
        },
        _ => Err("Недоступная команда".into()),
    }
}
#[cfg(test)]
mod tests {
    use std::os::windows::process::CommandExt;
    #[test]
    fn postcard_requires_offline_html_and_writes_only_html_files() {
        assert_eq!(super::postcard_filename("A/B: C?"), "MORA - A_B_ C_.html");
        let body = concat!("<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\">\n",
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; base-uri 'none'\">",
            "</head><body><main><audio src=\"data:audio/wav;base64,UklGRg==\"></audio></main></body></html>");
        assert!(super::validate_postcard(body).is_ok());
        assert!(super::validate_postcard(&body.replace("ru", "en")).is_ok());
        assert!(super::validate_postcard(&body.replace("data:audio", "blob:audio")).is_err());
        assert!(super::validate_postcard(&body.replace("default-src 'none'", "default-src *")).is_err());
        let path = std::env::temp_dir().join(format!("mora-postcard-{}.html", std::process::id()));
        assert!(super::write_postcard(&path.with_extension("exe"), body).is_err());
        super::write_postcard(&path, body).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), body);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn export_allows_more_than_16_mib_and_rejects_more_than_128_mib() {
        let valid = format!("\"{}\"", "x".repeat(16 * 1024 * 1024));
        assert!(super::validate_export(&valid).is_ok());
        assert_eq!(super::validate_export(&" ".repeat(128 * 1024 * 1024 + 1)).unwrap_err(), "Экспорт превышает 128 МБ");
        assert_eq!(super::validate_export("{").unwrap_err(), "Некорректный JSON экспорта");
    }
    #[test]
    fn installer_launch_failure_recovers_backend() {
        let mut child = super::ManagedChild::spawn(std::process::Command::new("cmd.exe").args(["/C", "pause"])
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).creation_flags(0x08000000)).unwrap();
        let missing = std::env::temp_dir().join(format!("mora-missing-installer-{}.exe", super::random_hex().unwrap()));
        let mut recovered = false;
        let error = super::launch_update(&mut child, &missing, |stopped| {
            assert!(stopped.try_wait().unwrap().is_some());
            recovered = true; Ok(())
        }).unwrap_err();
        assert!(error.starts_with("Не удалось запустить установщик:"));
        assert!(recovered);
    }
    #[test]
    fn compact_snap_snaps_within_threshold_and_ignores_already_snapped_or_far() {
        // Work area (0, 0, 1920, 1040), compact window 420x176, threshold 24.
        assert_eq!(super::snap_compact_position(12, 100, 420, 176, 0, 0, 1920, 1040, 24), Some((0, 100)));
        assert_eq!(super::snap_compact_position(1490, 850, 420, 176, 0, 0, 1920, 1040, 24), Some((1500, 864)));
        assert_eq!(super::snap_compact_position(500, 15, 420, 176, 0, 0, 1920, 1040, 24), Some((500, 0)));
        assert_eq!(super::snap_compact_position(500, 500, 420, 176, 0, 0, 1920, 1040, 24), None);
        // Already aligned to edge -> returns None so Moved handler will not loop.
        assert_eq!(super::snap_compact_position(0, 864, 420, 176, 0, 0, 1920, 1040, 24), None);
    }
}
fn set_webview_visible(window: &tauri::WebviewWindow, visible: bool) {
    let state = window.state::<Session>();
    let previous = state.webview_visible.lock().unwrap().replace(visible);
    if previous != Some(visible) {
        let _ = window.with_webview(move |webview| unsafe { let _ = webview.controller().SetIsVisible(visible); });
    }
}
fn show_window(window: &tauri::WebviewWindow) {
    let _ = window.show(); let _ = window.unminimize(); let _ = window.set_focus();
    set_webview_visible(window, true);
    if let Some(state) = window.try_state::<Session>() {
        state.tray_state.lock().unwrap().window_visible = true;
    }
    refresh_tray(&window.app_handle());
}
fn start_session() -> Result<(Session, Value, mpsc::Receiver<&'static str>), String> {
    let profile = match env::var_os("AUTOMIX_PROFILE_DIR") {
        Some(path) => PathBuf::from(path),
        None => profile::choose(&PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("Не найдена папка профиля Windows")?))?,
    };
    fs::create_dir_all(&profile).map_err(|e| format!("Не удалось открыть профиль MORA: {e}"))?;
    let resources = match env::var_os("AUTOMIX_RESOURCES_DIR") {
        Some(path) => PathBuf::from(path),
        None => env::current_exe().map_err(|e| e.to_string())?.parent().ok_or("Не найдена папка MORA")?.join("resources"),
    };
    let initial = profile::read_settings(&profile)?;
    let token = random_hex()?; let pcm = random_hex()?;
    // Keep the loopback origin stable between launches. WebView2 scopes localStorage
    // (player customisation, collapsed panels) by origin, so a new random port each
    // start would silently reset it. Fall back to a free port only if it is occupied.
    let preferred = fs::read_to_string(profile.join("backend-port")).ok()
        .and_then(|text| text.trim().parse::<u16>().ok()).filter(|port| *port != 0);
    let mut started = spawn_backend(&profile, &resources, &token, &pcm, preferred.unwrap_or(0));
    if started.is_err() && preferred.is_some() {
        started = spawn_backend(&profile, &resources, &token, &pcm, 0);
    }
    let (mut child, port, recovery) = started?;
    if preferred != Some(port) { let _ = fs::write(profile.join("backend-port"), port.to_string()); }
    offer_recovery(&mut child, recovery);
    let mut saved: Value = fs::read(profile.join("tauri-window.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(|| json!({}));
    if !saved.is_object() { saved = json!({}); }
    if saved["window"].is_null() && initial["window"].is_object() { saved["window"] = initial["window"].clone(); }
    let close_to_tray = saved["closeToTray"].as_bool().or_else(|| initial["closeToTray"].as_bool()).unwrap_or(true);
    let data_dir = initial["dataDir"].as_str().filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| profile.join("data"));
    let (transport, commands) = mpsc::sync_channel(8);
    Ok((Session { child: Mutex::new(child), transport, close_to_tray: Mutex::new(close_to_tray), compact: Mutex::new(None),
        compact_snapping: AtomicBool::new(false), compact_bounds: Mutex::new(None), hotkeys: hotkeys::HotkeyManager::new(),
        profile, data_dir, resources, token, pcm, port, quitting: AtomicBool::new(false), exit_ready: AtomicBool::new(false),
        maintenance: AtomicBool::new(false), power: AtomicUsize::new(0), restart_generation: AtomicUsize::new(0),
        webview_visible: Mutex::new(None), prefs: Mutex::new(saved.clone()),
        window_bounds: Mutex::new(None), tray_state: Mutex::new(TrayState::default()) }, saved, commands))
}
fn open_main(app: &tauri::AppHandle, session: Session, saved: Value, commands: mpsc::Receiver<&'static str>) -> Result<(), Box<dyn std::error::Error>> {
    let profile = session.profile.clone();
    let token = session.token.clone();
    let port = session.port;
    let global_hotkeys = saved["globalHotkeys"].as_bool().unwrap_or(true);
    app.manage(session);
    let power = power::start(app.clone()); app.state::<Session>().power.store(power, Ordering::Relaxed);
    if global_hotkeys { app.state::<Session>().hotkeys.set_enabled(app.clone(), true); }
    let origin = format!("http://127.0.0.1:{port}");
    let script = include_str!("../../bridge.js").replace("__MORA_ACCESS_TOKEN__", &token).replace("__MORA_PORT__", &port.to_string()).replace("__MORA_VERSION__", env!("CARGO_PKG_VERSION"));
    let trusted = origin.clone();
    let testing = env::var_os("AUTOMIX_TEST").is_some();
    let hidden = testing && env::var_os("AUTOMIX_TEST_VISIBLE").is_none();
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(format!("{origin}/").parse()?))
        .title("MORA").decorations(false).inner_size(1280.0, 820.0).min_inner_size(960.0, 680.0).visible(false)
        .background_color(tauri::window::Color(12, 13, 15, 255))
        .data_directory(profile.join("webview2")).initialization_script(script)
        // Tauri's native file-drop handler swallows HTML5 drag-and-drop in WebView2 (queue, playlists).
        .disable_drag_drop_handler()
        .on_navigation(move |url| url.origin().ascii_serialization() == trusted);
    if testing {
        if let Ok(args) = env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") { builder = builder.additional_browser_args(&args); }
    }
    let window = builder.build()?;
    // WebView2 defaults are browser-like: link preview in the corner, Back/Reload/Print menu and
    // Ctrl+R/Ctrl+P/Alt+Left/F5. Editing keys (Ctrl+C/V) and the page's own menus are unaffected.
    let _ = window.with_webview(|webview| unsafe {
        if let Ok(settings) = webview.controller().CoreWebView2().and_then(|core| core.Settings()) {
            let _ = settings.SetIsStatusBarEnabled(false);
            let _ = settings.SetAreDefaultContextMenusEnabled(false);
            if let Ok(settings) = windows_core::Interface::cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3>(&settings) {
                let _ = settings.SetAreBrowserAcceleratorKeysEnabled(false);
            }
        }
    });
    if hidden { set_webview_visible(&window, false); }
    let bounds = &saved["window"];
    if let (Some(x), Some(y), Some(width), Some(height)) = (bounds["x"].as_i64(), bounds["y"].as_i64(), bounds["width"].as_u64(), bounds["height"].as_u64()) {
        if (-100000..=100000).contains(&x) && (-100000..=100000).contains(&y) && (960..=8192).contains(&width) && (680..=8192).contains(&height) {
            let visible = window.available_monitors().unwrap_or_default().iter().any(|m| {
                let p = m.position(); let s = m.size();
                x < i64::from(p.x) + i64::from(s.width) && y < i64::from(p.y) + i64::from(s.height) && x + width as i64 > i64::from(p.x) && y + height as i64 > i64::from(p.y)
            });
            if visible { let _ = window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32)); let _ = window.set_size(tauri::PhysicalSize::new(width as u32, height as u32)); }
        }
    }
    if bounds["maximized"].as_bool() == Some(true) { let _ = window.maximize(); }
    // The window is built hidden and only then placed: building it visible made
    // Windows show it at the default spot first and jump to the saved bounds later.
    if !hidden { show_window(&window); }
    if !testing {
        register_mora_protocol();
        let initial_state = app.state::<Session>().tray_state.lock().unwrap().clone();
        let menu = build_tray_menu(app, &initial_state)?;
        let initial_tooltip = format_tray_tooltip(&initial_state);
        let mut tray = TrayIconBuilder::with_id("mora").menu(&menu).show_menu_on_left_click(false).tooltip(initial_tooltip)
            .on_menu_event(|app, event| match event.id().as_ref() {
                "show" | "toggle_window" => {
                    if let Some(w) = app.get_webview_window("main") {
                        let visible = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true);
                        if visible && event.id().as_ref() == "toggle_window" {
                            set_webview_visible(&w, false);
                            let _ = w.hide();
                            app.state::<Session>().tray_state.lock().unwrap().window_visible = false;
                            refresh_tray(app);
                        } else {
                            show_window(&w);
                        }
                    }
                },
                "open_room" => {
                    if let Some(w) = app.get_webview_window("main") {
                        show_window(&w);
                        let _ = w.eval("location.hash = '#/room';");
                    }
                },
                "toggle_compact" => {
                    if let Some(w) = app.get_webview_window("main") {
                        show_window(&w);
                        let _ = w.eval("window.automixDesktop?.setCompact?.(!document.documentElement.classList.contains('compact'));");
                    }
                },
                "quit" => app.exit(0),
                action @ ("toggle" | "next" | "prev" | "like" | "dislike" | "mute" | "vol-100" | "vol-75" | "vol-50" | "vol-25") => {
                    let session = app.state::<Session>();
                    if !session.maintenance.load(Ordering::Acquire) {
                        let command: &'static str = match action {
                            "toggle" => "toggle",
                            "next" => "next",
                            "prev" => "prev",
                            "like" => "like",
                            "dislike" => "dislike",
                            "mute" => "mute",
                            "vol-100" => "vol-100",
                            "vol-75" => "vol-75",
                            "vol-50" => "vol-50",
                            _ => "vol-25",
                        };
                        let _ = session.transport.try_send(command);
                    }
                }, _ => {}
            }).on_tray_icon_event(|tray, event| match event {
                TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
                    let app = tray.app_handle();
                    if let Some(w) = app.get_webview_window("main") {
                        let visible = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true);
                        if visible && w.is_focused().unwrap_or(false) {
                            set_webview_visible(&w, false);
                            let _ = w.hide();
                            app.state::<Session>().tray_state.lock().unwrap().window_visible = false;
                            refresh_tray(app);
                        } else {
                            show_window(&w);
                        }
                    }
                },
                TrayIconEvent::Click { button: MouseButton::Middle, button_state: MouseButtonState::Up, .. } => {
                    let session = tray.app_handle().state::<Session>();
                    if !session.maintenance.load(Ordering::Acquire) {
                        let _ = session.transport.try_send("toggle");
                    }
                },
                _ => {}
            });
        if let Some(icon) = app.default_window_icon() { tray = tray.icon(icon.clone()); }
        tray.build(app)?;
        let launch_args: Vec<String> = env::args().collect();
        if let Some((code, relay)) = parse_mora_join_arg(&launch_args) {
            dispatch_room_join(app, &window, &code, relay.as_deref());
        }
    }
    let w = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            stage_window_bounds(&w);
            if *w.state::<Session>().close_to_tray.lock().unwrap() {
                api.prevent_close();
                set_webview_visible(&w, false);
                let _ = w.hide();
                w.state::<Session>().tray_state.lock().unwrap().window_visible = false;
                refresh_tray(&w.app_handle());
            }
        },
        WindowEvent::Resized(_) => {
            let vis = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true);
            set_webview_visible(&w, vis);
            stage_window_bounds(&w);
            if let Some(state) = w.try_state::<Session>() {
                let mut t = state.tray_state.lock().unwrap();
                if t.window_visible != vis {
                    t.window_visible = vis;
                    drop(t);
                    refresh_tray(&w.app_handle());
                }
            }
        },
        WindowEvent::Moved(_) => {
            if w.state::<Session>().compact.lock().unwrap().is_some() { handle_compact_moved(&w); }
            else { stage_window_bounds(&w); }
        }, _ => {}
    });
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut crashes: Vec<Instant> = Vec::new();
        let mut generation = 0;
        let mut scheduled = None;
        let mut next_check = Instant::now();
        loop {
            let command = commands.recv_timeout(next_check.saturating_duration_since(Instant::now()));
            let Some(state) = handle.try_state::<Session>() else { return };
            if state.quitting.load(Ordering::Relaxed) { return; }
            if let Ok(command) = command {
                if let Ok(mut child) = state.child.try_lock() {
                    if let Some(stdin) = child.stdin.as_mut() { let _ = writeln!(stdin, "{}", json!({"type":"transport","command":command})); }
                }
            } else if command == Err(mpsc::RecvTimeoutError::Disconnected) { return; }
            let now = Instant::now();
            if now < next_check { continue; }
            next_check = now + Duration::from_secs(1);
            flush_window_bounds(&state, false);
            let current = state.restart_generation.load(Ordering::Acquire);
            if generation != current { generation = current; crashes.clear(); scheduled = None; }
            if state.maintenance.load(Ordering::Acquire) || crashes.len() > 3 { continue; }
            let exited = state.child.try_lock().is_ok_and(|mut child| matches!(child.try_wait(), Ok(Some(_))));
            if !exited { scheduled = None; continue; }
            if let Some(at) = scheduled {
                if now < at { continue; }
                scheduled = None;
                if let Err(error) = restart_child(&state, false) { eprintln!("backend restart: {error}"); }
            } else {
                crashes.retain(|at| now.duration_since(*at) < Duration::from_secs(300));
                crashes.push(now);
                scheduled = Some(now + Duration::from_secs(crashes.len() as u64));
            }
        }
    });
    println!("MORA_TAURI_READY {port}"); Ok(())
}
fn launch_session(app: tauri::AppHandle) {
    // Nothing is shown while the local service starts: the real window appears as soon as it is ready.
    let (session, saved, commands) = loop {
        match start_session() {
            Ok(ready) => break ready,
            Err(error) => {
                eprintln!("Tauri startup: {error}");
                if !app.dialog().message(error.as_str()).title("Не удалось открыть MORA").kind(MessageDialogKind::Error)
                    .buttons(MessageDialogButtons::OkCancelCustom("Повторить".into(), "Выйти".into())).blocking_show() {
                    app.exit(1); return;
                }
            }
        }
    };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        match open_main(&handle, session, saved, commands) {
            Ok(()) => {}
            Err(error) => {
                eprintln!("MORA window: {error}");
                let exit = handle.clone();
                handle.dialog().message(error.to_string()).title("Не удалось открыть окно MORA").kind(MessageDialogKind::Error)
                    .show(move |_| exit.exit(1));
            }
        }
    });
}
fn main() {
    let mut context = tauri::generate_context!();
    if env::var_os("AUTOMIX_TEST").is_some() {
        use std::hash::{Hash, Hasher};
        let mut key = std::collections::hash_map::DefaultHasher::new();
        env::var_os("AUTOMIX_PROFILE_DIR").hash(&mut key);
        // Disposable smoke profiles must not share the installed application's instance mutex.
        context.config_mut().identifier.push_str(&format!(".test.{:x}", key.finish()));
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if env::var_os("AUTOMIX_TEST").is_none() {
                if let Some(w) = app.get_webview_window("main") {
                    if let Some((code, relay)) = parse_mora_join_arg(&args) {
                        dispatch_room_join(app, &w, &code, relay.as_deref());
                    } else {
                        show_window(&w);
                    }
                }
            }
        }))
        .invoke_handler(tauri::generate_handler![desktop_action])
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || launch_session(handle));
            Ok(())
        }).build(context).expect("Tauri startup failed");
    app.run(|handle, event| if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
        let Some(state) = handle.try_state::<Session>() else { return };
        if state.exit_ready.load(Ordering::Acquire) { return; }
        api.prevent_exit();
        if state.quitting.swap(true, Ordering::AcqRel) { return; }
        let handle = handle.clone();
        std::thread::spawn(move || {
            let state = handle.state::<Session>();
            flush_window_bounds(&state, true);
            stop_child(&mut state.child.lock().unwrap(), false);
            state.exit_ready.store(true, Ordering::Release);
            handle.exit(code.unwrap_or(0));
        });
    } else if let tauri::RunEvent::Exit = event {
        if let Some(state) = handle.try_state::<Session>() {
            state.hotkeys.stop();
            power::stop(state.power.swap(0, Ordering::Relaxed));
        }
    });
}
