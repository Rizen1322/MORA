use super::*;
mod import;
pub(super) use import::PlaylistImport;
mod statistics;

fn heading(ui: &mut Ui, title: &str) {
    let colors = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 45.);
    bold(ui, r.left_center(), title, 32., colors.primary, r.width());
    ui.add_space(16.);
}

impl Mora {
    pub(super) fn source_links(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(8.);
            for (page, logo) in [
                (Page::Spotify, icon::SPOTIFY_LOGO),
                (Page::Online(Catalog::Yandex), icon::VINYL_RECORD),
                (Page::Online(Catalog::Music), icon::PLAY_CIRCLE),
                (Page::Online(Catalog::YouTube), icon::YOUTUBE_LOGO),
                (Page::Online(Catalog::SoundCloud), icon::SOUNDCLOUD_LOGO),
                (Page::Online(Catalog::Subsonic), icon::HARD_DRIVES),
                (Page::Online(Catalog::Jamendo), icon::HEADPHONES),
                (Page::Online(Catalog::Audius), icon::WAVEFORM),
            ] {
                let name = if let Page::Online(k) = page {
                    k.name()
                } else {
                    "Spotify"
                };
                let width = ui
                    .painter()
                    .layout_no_wrap(name.into(), font("bold", 13.), c.primary)
                    .size()
                    .x
                    + 57.;
                let r = row(ui, width, 34.);
                if solid_button(ui, r, name, logo, name, false, true) {
                    if page == Page::Online(Catalog::Yandex) && self.store.accounts.yandex.is_none()
                    {
                        self.connect_yandex()
                    } else {
                        self.navigate(page);
                    }
                    ui.close_menu();
                }
            }
        });
    }

    pub(super) fn import_page(&mut self, ui: &mut Ui) {
        let mut import = std::mem::take(&mut self.shell.playlist_import);
        import.show(self, ui);
        self.shell.playlist_import = import;
    }

    pub(super) fn stats(&mut self, ui: &mut Ui) {
        statistics::render(self, ui);
    }
}
