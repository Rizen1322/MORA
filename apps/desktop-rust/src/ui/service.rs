use super::*;
use crate::spotify::{Control, KINDS, Remote, Repeat, View};

mod account;
pub(super) mod search;
mod storefront;
pub(crate) use search::Search;
impl Mora {
    pub(crate) fn spotify_playlist_panel(&mut self, ctx: &Context) {
        let (Some(picker), Some(sp)) = (&mut self.sp.playlist, &self.player.spotify) else {
            self.lists.spotify_picker = None;
            return;
        };
        let (glass, focus) = self
            .lists
            .spotify_picker
            .get_or_insert_with(|| (Default::default(), true));
        let id = Id::new("spotify-playlist-picker");
        if glass.prepare(ctx, id, 10) {
            return;
        }
        picker.poll();
        let mut target = None;
        let mut create = false;
        let mut cancel = false;
        let c = palette(ctx);
        let add = picker.track.is_some();
        let response = lists::dialog::modal(ctx, id).show(ctx, |ui| {
            let w = 408.;
            ui.set_width(w);
            ui.spacing_mut().item_spacing.y = 0.;
            lists::dialog::top_wash(ui, w);
            let heading = row(ui, w, 31.);
            display(
                ui,
                heading.left_center(),
                crate::i18n::tr("Плейлист Spotify", "Spotify playlist"),
                21.,
                c.primary,
                w,
            );
            ui.add_space(16.);
            create = lists::dialog::name_field(
                ui,
                &mut picker.name,
                focus,
                100,
                crate::i18n::tr("Новый приватный плейлист", "New private playlist"),
            );
            if add {
                ui.add_space(18.);
                let title = row(ui, w, 26.);
                medium(
                    ui,
                    title.left_center(),
                    crate::i18n::tr("Добавить в существующий плейлист", "Add to existing playlist"),
                    13.,
                    c.text,
                    w,
                );
                ScrollArea::vertical()
                    .max_height((ctx.screen_rect().height() - 318.).clamp(72., 258.))
                    .auto_shrink([false, true])
                    .show(ui, |ui| {
                        for list in &picker.lists {
                            let r = row(ui, ui.available_width(), 38.);
                            let response = hit(ui, r, &list.uri, &list.name);
                            let hover = motion::hover(&response);
                            ui.painter().rect_filled(r, 10, c.tint((16. * hover) as u8));
                            glyph(
                                ui,
                                r.left_center() + vec2(17., 0.),
                                icon::PLAYLIST,
                                18.,
                                c.soft,
                            );
                            label(
                                ui,
                                r.left_center() + vec2(35., 0.),
                                &list.name,
                                14.,
                                c.primary,
                                r.width() - 47.,
                            );
                            if response.clicked() {
                                target = Some(list.uri.clone());
                            }
                        }
                        if picker.pending.is_some() {
                            ui.spinner();
                        } else if picker.cursor.is_some()
                            && lists::menu::chip(ui, icon::PLUS, crate::i18n::tr("Показать ещё", "Show more"), false).clicked()
                        {
                            picker.fetch(sp.api.clone());
                        }
                        if !picker.error.is_empty() {
                            ui.colored_label(rgb(0xfa887a), &picker.error);
                        }
                    });
            }
            ui.add_space(16.);
            let actions = row(ui, w, 42.);
            let width = if add { 175. } else { 107. };
            let back = rect(actions.right_top() - vec2(width + 108., 0.), 98., 42.);
            cancel = solid_button(ui, back, "cancel", "", crate::i18n::tr("Отмена", "Cancel"), false, true);
            let ok = rect(actions.right_top() - vec2(width, 0.), width, 42.);
            let text = if add {
                crate::i18n::tr("Создать и добавить", "Create and add")
            } else {
                crate::i18n::tr("Создать", "Create")
            };
            create |= solid_button(
                ui,
                ok,
                "create",
                "",
                text,
                true,
                !picker.name.trim().is_empty(),
            );
        });
        if response.should_close() || cancel {
            self.sp.playlist = None;
            self.lists.spotify_picker = None;
        } else if create || target.is_some() {
            self.lists.spotify_picker = None;
            self.update_spotify_playlist(target);
        }
    }

    fn spotify_devices_menu(&mut self, m: &mut lists::menu::Menu<'_>) -> Option<()> {
        let local = self.player.native().is_some_and(|s| s.connected());
        let streaming = self.player.streaming();
        let playing = streaming && !self.player.paused;
        let retry = streaming && (self.player.dormant || self.player.loading());
        if !local
            && self.player.native().is_none()
            && self.player.remote().is_none()
            && !self.player.loading()
            && m.choice(crate::i18n::tr("Встроенный плеер MORA", "Built-in MORA player"), false)
        {
            self.player
                .spotify
                .as_mut()?
                .connect_player(self.player.volume, self.player.sound.quality);
            if retry {
                self.player.toggle();
            }
            return Some(());
        }
        if local && m.choice(crate::i18n::tr("MORA · этот компьютер", "MORA · This computer"), self.player.remote().is_none())
        {
            if let Err(e) = self.player.native().unwrap().take_over() {
                self.status = e.to_string();
            } else {
                self.player.spotify.as_mut().unwrap().remote = None;
            }
            return Some(());
        }
        let sp = self.player.spotify.as_mut()?;
        for d in &self.sp.devices {
            let on = sp.remote.as_ref().is_some_and(|r| r.device.id == d.id);
            if m.choice(&d.name, on) {
                if retry {
                    self.play_on_device(d.clone());
                } else {
                    sp.notice.clear();
                    sp.remote = Some(Remote::select(sp.api.clone(), d.clone(), playing));
                }
                return Some(());
            }
        }
        if streaming && (local || sp.remote.is_some()) {
            m.separator();
            if m.toggle(crate::i18n::tr("Вперемешку", "Shuffle"), &mut sp.shuffle) {
                sp.control(Control::Shuffle(sp.shuffle));
            }
            for (mode, label) in [
                (Repeat::Off, crate::i18n::tr("Без повтора", "Repeat off")),
                (Repeat::All, crate::i18n::tr("Повторять очередь", "Repeat queue")),
                (Repeat::One, crate::i18n::tr("Повторять трек", "Repeat track")),
            ] {
                if m.choice(label, sp.repeat == mode) && sp.repeat != mode {
                    sp.repeat = mode;
                    sp.control(Control::Repeat(mode));
                }
            }
        }
        m.separator();
        if self.sp.fetching.is_some() {
            m.note(crate::i18n::tr("Загрузка…", "Loading…"));
        } else if m.item(icon::ARROW_CLOCKWISE, crate::i18n::tr("Обновить устройства", "Refresh devices")) {
            self.spotify_devices();
        }
        None
    }
}
