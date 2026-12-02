use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Mutex,
};
use tauri::Manager;
use windows_sys::Win32::{
    System::Threading::GetCurrentThreadId,
    UI::{
        Input::KeyboardAndMouse::{
            RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
        },
        WindowsAndMessaging::{
            DispatchMessageW, GetMessageW, PeekMessageW, PostThreadMessageW, TranslateMessage, MSG,
            PM_REMOVE, WM_HOTKEY, WM_QUIT,
        },
    },
};

/// Global Win32 hotkey bindings: `(id, virtual_key, backend_transport_command)`.
pub const HOTKEYS: &[(i32, u32, &str)] = &[
    (1, 0x50, "toggle"),  // Ctrl+Alt+P
    (2, 0x27, "next"),    // Ctrl+Alt+Right
    (3, 0x25, "prev"),    // Ctrl+Alt+Left
    (4, 0x4D, "mixnow"),  // Ctrl+Alt+M
    (5, 0x26, "like"),    // Ctrl+Alt+Up
    (6, 0x28, "dislike"), // Ctrl+Alt+Down
];

/// Resolves a registered Win32 hotkey identifier to its backend transport command.
pub fn command_for_id(id: i32) -> Option<&'static str> {
    HOTKEYS
        .iter()
        .find(|&&(entry_id, _, _)| entry_id == id)
        .map(|&(_, _, command)| command)
}

struct RunningWorker {
    thread_id: u32,
    handle: std::thread::JoinHandle<()>,
}

/// Manages a dedicated Win32 message-loop thread for global hotkeys.
pub struct HotkeyManager {
    enabled: AtomicBool,
    worker: Mutex<Option<RunningWorker>>,
}

impl HotkeyManager {
    /// Creates an inactive hotkey manager.
    pub fn new() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            worker: Mutex::new(None),
        }
    }

    /// Returns whether global hotkeys are currently enabled.
    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    /// Starts or stops the global hotkey worker thread cleanly at runtime.
    pub fn set_enabled(&self, app: tauri::AppHandle, enabled: bool) {
        let mut guard = self.worker.lock().unwrap();
        if !enabled {
            self.enabled.store(false, Ordering::Release);
            if let Some(worker) = guard.take() {
                if worker.thread_id != 0 {
                    unsafe { PostThreadMessageW(worker.thread_id, WM_QUIT, 0, 0) };
                }
                let _ = worker.handle.join();
            }
            return;
        }
        if guard.is_some() {
            self.enabled.store(true, Ordering::Release);
            return;
        }
        let (ready_tx, ready_rx) = mpsc::channel::<u32>();
        let handle = std::thread::spawn(move || {
            let mut msg = MSG::default();
            // Force Windows to allocate a message queue before publishing the thread ID.
            unsafe { PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) };

            let mut registered = Vec::with_capacity(HOTKEYS.len());
            for &(id, vk, _) in HOTKEYS {
                let ok = unsafe {
                    RegisterHotKey(
                        std::ptr::null_mut(),
                        id,
                        MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
                        vk,
                    )
                };
                if ok != 0 {
                    registered.push(id);
                }
            }

            let tid = unsafe { GetCurrentThreadId() };
            let _ = ready_tx.send(tid);

            loop {
                let status = unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) };
                if status <= 0 {
                    break;
                }
                if msg.message == WM_HOTKEY {
                    if let Some(cmd) = command_for_id(msg.wParam as i32) {
                        if let Some(state) = app.try_state::<super::Session>() {
                            if !state.quitting.load(Ordering::Relaxed)
                                && !state.maintenance.load(Ordering::Acquire)
                            {
                                let _ = state.transport.try_send(cmd);
                            }
                        }
                    }
                } else {
                    unsafe {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
            }

            for id in registered {
                unsafe { UnregisterHotKey(std::ptr::null_mut(), id) };
            }
        });
        let thread_id = ready_rx.recv().unwrap_or(0);
        *guard = Some(RunningWorker { thread_id, handle });
        self.enabled.store(true, Ordering::Release);
    }

    /// Stops any active global hotkey listener thread and unregisters its hotkeys.
    pub fn stop(&self) {
        let mut guard = self.worker.lock().unwrap();
        self.enabled.store(false, Ordering::Release);
        if let Some(worker) = guard.take() {
            if worker.thread_id != 0 {
                unsafe { PostThreadMessageW(worker.thread_id, WM_QUIT, 0, 0) };
            }
            let _ = worker.handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn hotkey_table_maps_all_six_commands_uniquely() {
        assert_eq!(HOTKEYS.len(), 6);
        assert_eq!(command_for_id(1), Some("toggle"));
        assert_eq!(command_for_id(2), Some("next"));
        assert_eq!(command_for_id(3), Some("prev"));
        assert_eq!(command_for_id(4), Some("mixnow"));
        assert_eq!(command_for_id(5), Some("like"));
        assert_eq!(command_for_id(6), Some("dislike"));
        assert_eq!(command_for_id(0), None);
        assert_eq!(command_for_id(99), None);

        let ids: HashSet<i32> = HOTKEYS.iter().map(|&(id, _, _)| id).collect();
        let vks: HashSet<u32> = HOTKEYS.iter().map(|&(_, vk, _)| vk).collect();
        assert_eq!(ids.len(), 6);
        assert_eq!(vks.len(), 6);
    }
}
