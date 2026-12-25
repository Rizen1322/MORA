use super::*;
use crate::spotify::{Control, KINDS, Remote, Repeat, View};

mod account;
mod search;
mod storefront;
pub(crate) use search::Search;
impl Mora {
    pub(crate) fn spotify_playlist_panel(&mut self, ctx: &Context) {
        let (Some(picker), Some(sp)) = (&mut self.sp.playlist, &self.player.spotify) else {
            return;
        };
        picker.poll();
        let mut open = true;
        let mut target = None;
        let mut create = false;
        Window::new("Плейлист Spotify")
            .open(&mut open)
            .collapsible(false)
            .resizable(false)
            .anchor(Align2::CENTER_CENTER, Vec2::ZERO)
            .show(ctx, |ui| {
                ui.label("Новый приватный плейлист");
                ui.horizontal(|ui| {
                    ui.add(
                        TextEdit::singleline(&mut picker.name)
                            .hint_text("Название")
                            .char_limit(100),
                    );
                    let text = if picker.track.is_some() {
                        "Создать и добавить"
                    } else {
                        "Создать"
                    };
                    create = ui
                        .add_enabled(!picker.name.trim().is_empty(), Button::new(text))
                        .clicked();
                });
                if picker.track.is_some() {
                    ui.separator();
                    ui.label("Добавить в существующий плейлист");
                    ScrollArea::vertical().max_height(280.).show(ui, |ui| {
                        for c in &picker.lists {
                            if ui.button(&c.name).clicked() {
                                target = Some(c.uri.clone());
                            }
                        }
                        if picker.pending.is_some() {
                            ui.spinner();
                        } else if picker.cursor.is_some() && ui.button("Показать ещё").clicked()
                        {
                            picker.fetch(sp.api.clone());
                        }
                    });
                    if !picker.error.is_empty() {
                        ui.colored_label(Color32::LIGHT_RED, &picker.error);
                    }
                }
            });
        if !open || ctx.input(|i| i.key_pressed(Key::Escape)) {
            self.sp.playlist = None;
        } else if create || target.is_some() {
            self.update_spotify_playlist(target);
        }
    }

    fn spotify_devices_menu(&mut self, ui: &mut Ui) {
        let local = self.player.native().is_some_and(|s| s.connected());
        let streaming = self.player.streaming();
        let playing = streaming && !self.player.paused;
        if local
            && ui
                .selectable_label(self.player.remote().is_none(), "MORA · этот компьютер")
                .clicked()
        {
            if let Err(e) = self.player.native().unwrap().take_over() {
                self.status = e.to_string();
            } else {
                self.player.spotify.as_mut().unwrap().remote = None;
            }
            ui.close_menu();
        }
        let Some(sp) = self.player.spotify.as_mut() else {
            return;
        };
        for d in &self.sp.devices {
            let on = sp.remote.as_ref().is_some_and(|r| r.device.id == d.id);
            if ui.selectable_label(on, &d.name).clicked() {
                sp.remote = Some(Remote::select(sp.api.clone(), d.clone(), playing));
                ui.close_menu();
            }
        }
        if streaming && (local || sp.remote.is_some()) {
            ui.separator();
            if ui.checkbox(&mut sp.shuffle, "Вперемешку").changed() {
                sp.control(Control::Shuffle(sp.shuffle));
            }
            for (mode, label) in [
                (Repeat::Off, "Без повтора"),
                (Repeat::All, "Повторять очередь"),
                (Repeat::One, "Повторять трек"),
            ] {
                if ui.radio_value(&mut sp.repeat, mode, label).changed() {
                    sp.control(Control::Repeat(mode));
                }
            }
        }
        ui.separator();
        if self.sp.fetching.is_some() {
            ui.label("Загрузка…");
        } else if ui.button("Обновить устройства").clicked() {
            self.spotify_devices();
        }
    }
}
