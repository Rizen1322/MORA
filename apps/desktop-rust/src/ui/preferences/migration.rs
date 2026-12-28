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
            group(ui, crate::i18n::tr("Из MORA 0.5.24", "From MORA 0.5.24"), |ui| {
                if action(
                    ui,
                    crate::i18n::tr("Перенести подключения", "Transfer connections"),
                    crate::i18n::tr("Выберите, какие входы сохранить в хранилище учётных данных Windows.", "Choose which sign-ins to save in Windows Credential Manager."),
                    crate::i18n::tr("Выбрать", "Choose"),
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
                crate::i18n::tr("Подключения MORA 0.5.24", "MORA 0.5.24 connections"),
                21.,
                c.primary,
                width,
            );
            ui.add_space(8.);
            if finished {
                note(ui, &self.migration.message, c.text);
                ui.add_space(18.);
                close = button(ui, crate::i18n::tr("Готово", "Done"), true, true);
                return;
            }
            note(
                ui,
                crate::i18n::tr("Выберите подключения из старого профиля. MORA сохранит их в хранилище учётных данных текущего пользователя Windows. Старый профиль останется без изменений.", "Select connections from the old profile. MORA will save them in Windows Credential Manager for the current user. The old profile will stay unchanged."),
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
                                crate::i18n::tr("Скробблинг останется выключен.", "Scrobbling will stay off.")
                            }
                            #[cfg(feature = "discord-voice")]
                            Provider::Discord => crate::i18n::tr("Бот запускается только вручную.", "Start the bot manually."),
                        };
                        toggle(ui, provider.label(), detail, &mut offer.selected, !busy);
                        selected |= offer.selected;
                    }
                });
            ui.add_space(10.);
            note(ui, crate::i18n::tr("К переносу можно вернуться в Настройках → Источники.", "You can transfer connections later in Settings → Sources."), c.muted);
            ui.add_space(16.);
            ui.horizontal_wrapped(|ui| {
                if busy {
                    ui.spinner();
                    ui.label(crate::i18n::tr("Сохраняем подключения…", "Saving connections…"));
                    ctx.request_repaint_after(std::time::Duration::from_millis(100));
                } else {
                    submit = button(ui, crate::i18n::tr("Перенести выбранные", "Transfer selected"), true, selected);
                    close = button(ui, crate::i18n::tr("Позже", "Later"), false, true);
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
