use super::*;
use crate::audio::sound::Quality;

const MODES: [(Quality, &str, &str); 3] = [
    (
        Quality::Economy,
        "Экономия трафика",
        "Сниженный битрейт для новых загрузок из всех онлайн-источников.",
    ),
    (
        Quality::High,
        "Хорошее",
        "Максимальный доступный битрейт для всех онлайн-источников.",
    ),
    (
        Quality::Lossless,
        "Lossless",
        "Без потерь, если источник доступен в таком формате. Обработка и AutoMix работают на 44,1 кГц.",
    ),
];

impl Mora {
    pub(super) fn quality_options(&mut self, ui: &mut Ui) -> bool {
        let c = palette(ui.ctx());
        let w = ui.available_width() - 30.;
        let cols = (((w + 6.) / 164.).floor() as usize).clamp(1, MODES.len());
        let width = (w + 6.) / cols as f32 - 6.;
        let cards = MODES.map(|(mode, title, description)| {
            let title = crate::i18n::label(title);
            let description = crate::i18n::label(description);
            let name = wrapped(ui, title, font("medium", 12.), c.primary, width - 41., 16.);
            let desc = wrapped(
                ui,
                description,
                FontId::proportional(11.),
                c.text,
                width - 41.,
                15.,
            );
            (mode, title, name, desc)
        });
        let heights: Vec<_> = cards
            .chunks(cols)
            .map(|row| {
                row.iter()
                    .map(|(_, _, title, desc)| title.size().y + desc.size().y + 24.)
                    .fold(0., f32::max)
            })
            .collect();
        let h = heights.iter().map(|h| h + 6.).sum::<f32>() - 6.;
        let status = self.player.sample_rate().map_or_else(
            || crate::i18n::tr("Частота появится при воспроизведении.", "Sample rate will appear during playback.").to_string(),
            |rate| {
                let khz = (rate as f64 / 1000.).to_string().replace('.', crate::i18n::tr(",", "."));
                let system = if cfg!(windows) { " Windows" } else { "" };
                crate::i18n::format_tr!("Текущий вывод{system} · {khz} кГц", "Current output{system} · {khz} kHz")
            },
        );
        let r = control_rect(ui, crate::i18n::tr("Качество звука", "Audio quality"), &status, vec2(w, h + 4.));
        let before = self.player.sound.quality;
        let mut start = r.min + vec2(0., 4.);
        for (row, h) in cards.chunks(cols).zip(heights) {
            for (i, (mode, label, title, desc)) in row.iter().enumerate() {
                let at = start + vec2(i as f32 * (width + 6.), 0.);
                let card = rect(at, width, h);
                let response = hit(
                    ui,
                    card,
                    ("audio-quality", label),
                    crate::i18n::tr("Для Spotify выбор применяется при следующем запуске трека на этом компьютере.", "For Spotify, changes take effect the next time a track starts on this computer."),
                );
                if response.clicked() {
                    self.player.set_quality(*mode);
                }
                let active = motion::toggle(
                    ui.ctx(),
                    response.id.with("selected"),
                    self.player.sound.quality == *mode,
                    0.15,
                );
                let hover = motion::hover(&response);
                let bg = blend(c.control, c.accent, 0.10 * active);
                let border = blend(c.line, c.accent, (active * 0.7).max(hover * 0.4));
                ui.painter()
                    .rect(card, 11, bg, Stroke::new(1_f32, border), StrokeKind::Inside);
                let center = at + vec2(16.5, 18.5);
                let radio = blend(c.muted, c.accent, active);
                ui.painter()
                    .circle_stroke(center, 6., Stroke::new(1_f32, radio));
                ui.painter().circle_filled(center, active * 4., radio);
                let p = at + vec2(31., 10.);
                ui.painter().galley(p, title.clone(), c.primary);
                ui.painter()
                    .galley(p + vec2(0., title.size().y + 4.), desc.clone(), c.text);
            }
            start.y += h + 6.;
        }
        self.player.sound.quality != before
    }
}
