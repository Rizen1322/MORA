use super::*;
use std::sync::mpsc::{self, Receiver};
use tray_icon::{
    Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu},
};

use windows_sys::Win32::{
    Foundation::HWND,
    UI::WindowsAndMessaging::{KillTimer, PostMessageW, SetTimer, WM_PAINT},
};

// Windows can suppress normal redraw requests on a hidden window. Keep
// playback, media keys and second-instance requests serviced while in the tray.
unsafe extern "system" fn tick(hwnd: HWND, _: u32, _: usize, _: u32) {
    unsafe {
        PostMessageW(hwnd, WM_PAINT, 0, 0);
    }
}

pub(crate) struct Tray {
    hwnd: isize,
    pub(crate) hidden: bool,
    timer_ms: u32,
    icon: TrayIcon,
    events: Receiver<String>,
    title: MenuItem,
    play: MenuItem,
    favorite: MenuItem,
    volume: Submenu,
    compact: MenuItem,
    last: Option<(String, bool, bool, u8, bool, crate::i18n::Locale)>,
}

impl Tray {
    const TIMER: usize = 0x4d4f5241;

    pub(crate) fn restore(&mut self) {
        if self.hidden {
            unsafe {
                KillTimer(self.hwnd as HWND, Self::TIMER);
            }
            self.hidden = false;
            self.timer_ms = 0;
        }
    }

    pub(crate) fn new(cc: &eframe::CreationContext<'_>) -> Option<Self> {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        let RawWindowHandle::Win32(handle) = cc.window_handle().ok()?.as_raw() else {
            return None;
        };
        let ctx = &cc.egui_ctx;
        let image = image::load_from_memory(include_bytes!("../../../desktop/assets/icon.png"))
            .ok()?
            .thumbnail(48, 48)
            .into_rgba8();
        let icon = Icon::from_rgba(image.to_vec(), image.width(), image.height()).ok()?;
        let item = |id, label| MenuItem::with_id(id, label, true, None);
        let title = MenuItem::new("MORA", false, None);
        let play = item("play", crate::i18n::tr("Продолжить", "Resume"));
        let favorite = item("like", crate::i18n::tr("Нравится", "Like"));
        let compact = item("mini", crate::i18n::tr("Мини-плеер", "Mini player"));
        let volume = Submenu::new(crate::i18n::tr("Громкость", "Volume"), true);
        for n in [100, 75, 50, 25] {
            volume
                .append(&MenuItem::with_id(
                    n.to_string(),
                    format!("{n}%"),
                    true,
                    None,
                ))
                .ok()?;
        }
        volume
            .append(&item(
                "mute",
                crate::i18n::tr("Включить / выключить звук", "Mute / unmute"),
            ))
            .ok()?;
        let menu = Menu::with_items(&[
            &title,
            &PredefinedMenuItem::separator(),
            &play,
            &item("next", crate::i18n::tr("Следующий трек", "Next track")),
            &item("prev", crate::i18n::tr("Предыдущий трек", "Previous track")),
            &favorite,
            &item("dislike", crate::i18n::tr("Не нравится", "Dislike")),
            &volume,
            &PredefinedMenuItem::separator(),
            &item("show", crate::i18n::tr("Открыть MORA", "Open MORA")),
            &compact,
            &item("quit", crate::i18n::tr("Выйти из MORA", "Quit MORA")),
        ])
        .ok()?;
        let icon = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(false)
            .with_tooltip("MORA")
            .with_icon(icon)
            .build()
            .ok()?;
        let (tx, events) = mpsc::channel();
        let wake = ctx.clone();
        let click = tx.clone();
        TrayIconEvent::set_event_handler(Some(move |event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                let _ = click.send("show".into());
                wake.request_repaint();
            }
        }));
        let wake = ctx.clone();
        MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
            let _ = tx.send(event.id.0);
            wake.request_repaint();
        }));
        Some(Self {
            hwnd: handle.hwnd.get(),
            hidden: false,
            timer_ms: 0,
            icon,
            events,
            title,
            play,
            favorite,
            volume,
            compact,
            last: None,
        })
    }
}

impl Mora {
    pub(crate) fn tray_events(&mut self, ctx: &Context) {
        let Some(tray) = &mut self.tray else { return };
        if self.close_to_tray && ctx.input(|i| i.viewport().close_requested()) {
            ctx.send_viewport_cmd(ViewportCommand::CancelClose);
            let desired = if !self.player.paused
                || self.player.loading()
                || self.shell.room.session.is_some()
            {
                250
            } else {
                1000
            };
            tray.hidden = unsafe { SetTimer(tray.hwnd as HWND, Tray::TIMER, desired, Some(tick)) } != 0;
            if tray.hidden {
                tray.timer_ms = desired;
                ctx.send_viewport_cmd(ViewportCommand::Visible(false));
            } else {
                ctx.send_viewport_cmd(ViewportCommand::Minimized(true));
            }
        } else if tray.hidden {
            let desired = if !self.player.paused
                || self.player.loading()
                || self.shell.room.session.is_some()
            {
                250
            } else {
                1000
            };
            if tray.timer_ms != desired
                && unsafe { SetTimer(tray.hwnd as HWND, Tray::TIMER, desired, Some(tick)) } != 0
            {
                tray.timer_ms = desired;
            }
        }
        let current = self.player.current();
        let paused = self.player.paused;
        let liked = current.is_some_and(|t| t.reaction > 0);
        let volume = (self.player.volume * 100.).round() as u8;
        let mini = self.shell.mini.active();
        let loc = crate::i18n::locale();
        let key = current.map_or("", |t| t.id.as_str());
        if !tray.last.as_ref().is_some_and(|(id, p, l, v, m, lc)| {
            (id.as_str(), *p, *l, *v, *m, *lc) == (key, paused, liked, volume, mini, loc)
        }) {
            let text = current.map_or("MORA".into(), |t| {
                format!("{} — {}", t.title, t.artist)
                    .chars()
                    .take(60)
                    .collect::<String>()
            });
            let _ = tray.icon.set_tooltip(Some(&text));
            tray.title.set_text(text.replace('&', "&&"));
            tray.play.set_text(if paused {
                crate::i18n::tr("Продолжить", "Resume")
            } else {
                crate::i18n::tr("Пауза", "Pause")
            });
            tray.favorite.set_text(if liked {
                crate::i18n::tr("Убрать из любимого", "Remove from favorites")
            } else {
                crate::i18n::tr("Нравится", "Like")
            });
            tray.volume.set_text(format!(
                "{} ({volume}%)",
                crate::i18n::tr("Громкость", "Volume")
            ));
            tray.compact.set_text(if mini {
                crate::i18n::tr("Обычное окно", "Normal window")
            } else {
                crate::i18n::tr("Мини-плеер", "Mini player")
            });
            tray.last = Some((key.into(), paused, liked, volume, mini, loc));
        }
        while let Some(action) = self
            .tray
            .as_ref()
            .and_then(|tray| tray.events.try_recv().ok())
        {
            match action.as_str() {
                "quit" => {
                    self.tray = None;
                    ctx.send_viewport_cmd(ViewportCommand::Close);
                }
                "show" | "mini" => {
                    if let Some(tray) = &mut self.tray {
                        tray.restore();
                    }
                    ctx.send_viewport_cmd(ViewportCommand::Visible(true));
                    ctx.send_viewport_cmd(ViewportCommand::Minimized(false));
                    ctx.send_viewport_cmd(ViewportCommand::Focus);
                    if action == "mini" {
                        if self.shell.mini.active() {
                            self.shell.mini.expand(ctx);
                        } else {
                            self.shell.mini.open(ctx);
                        }
                    }
                }
                "play" => self.play_pause(),
                "next" => self.player.step(1),
                "prev" => self.player.step(-1),
                "mute" => self.toggle_mute(),
                "like" | "dislike" => {
                    if let Some(t) = self.player.current().cloned() {
                        let value = if action == "like" { 1 } else { -1 };
                        let reset = t.reaction == value;
                        self.react(t, if reset { 0 } else { value });
                    }
                }
                _ => {
                    if let Ok(v) = action.parse::<u8>() {
                        self.player.volume = (v.min(100) as f32) / 100.;
                        self.player.set_volume();
                        self.save_settings();
                    }
                }
            }
        }
    }
}
