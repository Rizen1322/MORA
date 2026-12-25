use super::*;
use crate::store::secrets::Provider;

impl Mora {
    pub(super) fn migration_entry(&mut self, ui: &mut Ui) {
        if self
            .migration
            .offers
            .iter()
            .any(|o| self.can_transfer(o.provider))
        {
            group(ui, "Из MORA 0.5.24", |ui| {
                if action(
                    ui,
                    "Перенести подключения",
                    "Выберите, какие входы сохранить в хранилище учётных данных Windows.",
                    "Выбрать",
                    true,
                ) {
                    self.migration.open = true;
                }
            });
        }
    }

    pub(super) fn migration_dialog(&mut self, ctx: &Context) {
        let c = palette(ctx);
        let busy = self.migration.busy();
        let finished = !self.migration.message.is_empty();
        let mut submit = false;
        let mut close = false;
        let panel = Frame::NONE
            .fill(c.card)
            .corner_radius(c.radius.unwrap_or(20))
            .inner_margin(22)
            .stroke(Stroke::new(1_f32, c.line));
        let dialog = Modal::new(Id::new("migration-0524")).frame(panel).show(ctx, |ui| {
            let width = (ctx.screen_rect().width() - 72.).clamp(240., 476.);
            ui.set_width(width);
            ui.spacing_mut().item_spacing.y = 0.;
            let heading = row(ui, width, 34.);
            bold(
                ui,
                heading.left_center(),
                "Подключения MORA 0.5.24",
                21.,
                c.primary,
                width,
            );
            ui.add_space(8.);
            if finished {
                note(ui, &self.migration.message, c.text);
                ui.add_space(18.);
                close = button(ui, "Готово", true, true);
                return;
            }
            note(
                ui,
                concat!(
                    "Выберите подключения из старого профиля. MORA сохранит их в хранилище ",
                    "учётных данных текущего пользователя Windows. Старый профиль останется без изменений."
                ),
                c.text,
            );
            ui.add_space(10.);
            let mut selected = false;
            ScrollArea::vertical()
                .max_height((ctx.screen_rect().height() - 240.).max(90.))
                .show(ui, |ui| {
                    for i in 0..self.migration.offers.len() {
                        let provider = self.migration.offers[i].provider;
                        if !self.can_transfer(provider) {
                            continue;
                        }
                        let offer = &mut self.migration.offers[i];
                        let detail = match provider {
                            Provider::Yandex => "",
                            Provider::Subsonic => offer.origin.as_str(),
                            Provider::Lastfm | Provider::ListenBrainz => {
                                "Скробблинг останется выключен."
                            }
                            #[cfg(feature = "discord-voice")]
                            Provider::Discord => "Бот запускается только вручную.",
                        };
                        toggle(ui, provider.label(), detail, &mut offer.selected, !busy);
                        selected |= offer.selected;
                    }
                });
            ui.add_space(10.);
            note(ui, "К переносу можно вернуться в Настройках → Источники.", c.muted);
            ui.add_space(16.);
            ui.horizontal_wrapped(|ui| {
                if busy {
                    ui.spinner();
                    ui.label("Сохраняем подключения…");
                    ctx.request_repaint_after(std::time::Duration::from_millis(100));
                } else {
                    submit = button(ui, "Перенести выбранные", true, selected);
                    close = button(ui, "Позже", false, true);
                }
            });
        });
        if submit {
            self.start_transfer();
        } else if close || dialog.should_close() {
            self.postpone_transfer();
        }
    }
}
