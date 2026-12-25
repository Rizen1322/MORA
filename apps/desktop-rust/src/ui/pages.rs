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
        ui.horizontal_wrapped(|ui| {
            for page in [
                Page::Online(Catalog::Yandex),
                Page::Online(Catalog::Music),
                Page::Online(Catalog::YouTube),
                Page::Online(Catalog::SoundCloud),
                Page::Spotify,
                Page::Online(Catalog::Subsonic),
                Page::Online(Catalog::Jamendo),
                Page::Online(Catalog::Audius),
            ] {
                let name = if let Page::Online(k) = page {
                    k.name()
                } else {
                    "Spotify"
                };
                if ui.button(name).clicked() {
                    self.navigate(page);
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
