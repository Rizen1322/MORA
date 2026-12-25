use super::*;
use std::{
    sync::mpsc::{self, Receiver},
    time::{Duration, Instant},
};

pub(in crate::ui) const DEFAULT_DEVICE: &str = if cfg!(target_os = "windows") {
    "Как в Windows"
} else {
    "Как в системе"
};

#[derive(Default)]
pub(in crate::ui) struct Devices {
    pub(super) names: Vec<String>,
    pending: Option<Receiver<Vec<String>>>,
    pub(super) refreshed: Option<Instant>,
    message: Option<(Instant, &'static str)>,
}

impl Devices {
    fn refresh(&mut self, ctx: &Context) {
        const INTERVAL: Duration = Duration::from_secs(5);
        if let Some(rx) = &self.pending {
            match rx.try_recv() {
                Ok(names) => self.names = names,
                Err(mpsc::TryRecvError::Disconnected) => self.names.clear(),
                Err(mpsc::TryRecvError::Empty) => return,
            }
            self.pending = None;
            self.refreshed = Some(Instant::now());
        }
        if let Some(at) = self.refreshed
            && at.elapsed() < INTERVAL
        {
            ctx.request_repaint_after(INTERVAL.saturating_sub(at.elapsed()));
            return;
        }
        let (send, recv) = mpsc::channel();
        self.pending = Some(recv);
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            let _ = send.send(crate::audio::output::devices());
            ctx.request_repaint();
        });
    }

    pub(super) fn show(&mut self, ui: &mut Ui, sound: &mut Sound, fallback: bool) {
        self.refresh(ui.ctx());
        let title = "Устройство вывода";
        let target = sound.output_device.as_str();
        let unavailable = self.refreshed.is_some()
            && !target.is_empty()
            && !self.names.iter().any(|name| name == target);
        if self.names.is_empty() && target.is_empty() {
            let r = control_row(ui, title, 19., 113.);
            ui.painter().text(
                r.right_center(),
                Align2::RIGHT_CENTER,
                DEFAULT_DEVICE.replacen("Как", "как", 1),
                FontId::proportional(13.),
                palette(ui.ctx()).text,
            );
        } else {
            let mut list = vec![("", DEFAULT_DEVICE)];
            list.extend(self.names.iter().map(|name| (name.as_str(), name.as_str())));
            if !target.is_empty() && !list.iter().any(|(id, _)| *id == target) {
                list.push((target, target));
            }
            let r = control_row(ui, title, 38., 154.);
            if let Some(device) =
                preferences::select_at(ui, r, title, target, &list, true).map(str::to_owned)
            {
                sound.select_device(&device);
                self.message = sound
                    .device_profiles
                    .contains_key(&device)
                    .then(|| (Instant::now(), "Применён профиль EQ для устройства."));
            }
        }
        if fallback || unavailable {
            ui.add_space(6.);
            caption(ui, "Устройство недоступно. MORA попробует системный выход.");
        }
        ui.add_space(14.);
        let active = sound.device_profiles.contains_key(&sound.output_device);
        let label = if active {
            "Обновить EQ для устройства"
        } else {
            "Запомнить EQ для устройства"
        };
        let button = row(ui, 225., 34.);
        if ghost(ui, button, label) {
            sound
                .device_profiles
                .insert(sound.output_device.clone(), sound.tone.clone());
            self.message = Some((Instant::now(), "Профиль EQ сохранён для устройства."));
        }
        if active {
            ui.add_space(8.);
            let remove = row(ui, 119., 34.);
            if ghost(ui, remove, "Отвязать EQ") {
                sound.device_profiles.remove(&sound.output_device);
                self.message = Some((Instant::now(), "Привязка EQ к устройству удалена."));
            }
        }
        if let Some((at, text)) = self.message {
            let duration = Duration::from_secs(3);
            if at.elapsed() < duration {
                ui.add_space(8.);
                caption(ui, text);
                ui.ctx()
                    .request_repaint_after(duration.saturating_sub(at.elapsed()));
            } else {
                self.message = None;
            }
        }
    }
}
