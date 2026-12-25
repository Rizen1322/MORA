//! Background jobs only. The decks prepare on demand regardless of this policy.
use std::time::{Duration, Instant};

const IDLE_MS: u32 = 120_000;

#[derive(Default)]
pub struct Power {
    pub only_idle: bool,
    #[cfg(not(windows))]
    last_input: Option<Instant>,
    checked: Option<(Instant, bool)>,
}
impl Power {
    pub fn allowed(&mut self, input: bool) -> bool {
        if input {
            #[cfg(not(windows))]
            {
                self.last_input = Some(Instant::now());
            }
            self.checked = None;
        }
        if !self.only_idle {
            return true;
        }
        #[cfg(not(windows))]
        if self
            .last_input
            .get_or_insert_with(Instant::now)
            .elapsed()
            .as_millis()
            < IDLE_MS as u128
        {
            return false;
        }
        if let Some((at, ok)) = self.checked {
            if at.elapsed() < Duration::from_secs(5) {
                return ok;
            }
        }
        let ok = background_allowed();
        self.checked = Some((Instant::now(), ok));
        ok
    }
}
#[cfg(any(windows, test))]
fn idle(now: u32, last: u32) -> bool {
    now.wrapping_sub(last) >= IDLE_MS
}
#[cfg(windows)]
fn background_allowed() -> bool {
    use windows_sys::Win32::{
        System::{
            Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
            SystemInformation::GetTickCount64,
        },
        UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
    };
    let mut last = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    let mut power = SYSTEM_POWER_STATUS::default();
    // Both output buffers live for the duration of these synchronous calls.
    unsafe {
        GetLastInputInfo(&mut last) != 0
            && idle(GetTickCount64() as u32, last.dwTime)
            && GetSystemPowerStatus(&mut power) != 0
            && power.ACLineStatus == 1
    }
}
#[cfg(target_os = "linux")]
fn background_allowed() -> bool {
    use std::fs;
    !fs::read_dir("/sys/class/power_supply")
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| {
            fs::read_to_string(entry.path().join("status")).is_ok_and(|s| s.trim() == "Discharging")
        })
}
#[cfg(not(any(windows, target_os = "linux")))]
fn background_allowed() -> bool {
    true
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn idle_boundary_and_tick_wrap() {
        assert!(!idle(IDLE_MS, 1));
        assert!(idle(IDLE_MS, 0));
        assert!(idle(IDLE_MS, u32::MAX - 6));
    }
}
