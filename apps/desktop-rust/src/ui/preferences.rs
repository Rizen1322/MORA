use super::*;
use serde_json::{Value, json};
use std::path::PathBuf;

mod commands;
mod diagnostics;
mod general;
mod history;
mod mix;
mod services;
#[cfg(test)]
mod tests;
mod widgets;
pub(super) use widgets::wrapped;
use widgets::*;

#[derive(Default)]
pub(super) struct Preferences {
    section: Section,
    commands: commands::Commands,
    timeline: history::Timeline,
    diagnostics: diagnostics::Log,
    genre_style: Option<&'static str>,
    mix_pending: bool,
    checking: Option<mpsc::Receiver<(usize, Vec<PathBuf>)>>,
    verify: String,
    missing: Vec<PathBuf>,
}

#[derive(Clone, Copy, Debug, Hash, Default, PartialEq, Eq)]
enum Section {
    #[default]
    Playback,
    Appearance,
    Library,
    App,
    System,
    Transitions,
    Styles,
    Techniques,
    Limits,
    Scrobble,
    Discord,
    Downloads,
    Sources,
    History,
    Diagnostics,
}

type Item = (Section, &'static str, &'static str);
use Section::*;
const TABS: &[Item] = &[
    (Playback, "Основные", icon::GEAR_SIX),
    (Transitions, "AutoMix", icon::WAVEFORM),
    (Scrobble, "Интеграции", icon::SHARE_NETWORK),
    (Downloads, "Загрузки", icon::DOWNLOAD_SIMPLE),
    (Sources, "Источники", icon::PLUGS),
    (History, "История", icon::CLOCK_COUNTER_CLOCKWISE),
    (Diagnostics, "Диагностика", icon::CHART_LINE),
];
impl Section {
    fn tab(self) -> Self {
        match self {
            Appearance | Library | App | System => Playback,
            Styles | Techniques | Limits => Transitions,
            Discord => Scrobble,
            _ => self,
        }
    }

    fn categories(self) -> &'static [Item] {
        match self.tab() {
            Playback => &[
                (Playback, "Воспроизведение", icon::SPEAKER_HIGH),
                (Appearance, "Оформление", icon::PALETTE),
                (Library, "Медиатека и офлайн", icon::BOOKS),
                (App, "Приложение", icon::DESKTOP),
                (System, "Клавиши и система", icon::KEYBOARD),
            ],
            Transitions => &[
                (Transitions, "Переходы", icon::WAVEFORM),
                (Styles, "Стили и жанры", icon::SLIDERS_HORIZONTAL),
                (Techniques, "DJ-приёмы", icon::SPARKLE),
                (Limits, "Пределы", icon::GAUGE),
            ],
            Scrobble => &[
                (Scrobble, "Скробблинг", icon::VINYL_RECORD),
                (Discord, "Discord", icon::DISCORD_LOGO),
            ],
            _ => &[],
        }
    }

    fn heading(self) -> (&'static str, &'static str) {
        match self.tab() {
            Playback => (
                "Настройки",
                "Воспроизведение, оформление, медиатека и параметры приложения.",
            ),
            Transitions => (
                "AutoMix",
                "Переходы между треками, DJ-приёмы и обычный кроссфейд.",
            ),
            Scrobble => (
                "Интеграции",
                "Скробблинг в Last.fm и ListenBrainz, статус воспроизведения в Discord.",
            ),
            Sources => (
                "Источники",
                "Подключайте музыкальные сервисы и добавляйте файлы в медиатеку.",
            ),
            Diagnostics => ("Диагностика AutoMix", ""),
            _ => unreachable!(),
        }
    }
}

impl Mora {
    pub(in crate::ui) fn open_sources(&mut self) {
        self.shell.full = false;
        self.shell.prefs.section = Sources;
        self.navigate(Page::Settings);
    }

    fn settings_header(&mut self, ui: &mut Ui, current: Section) -> Option<Rect> {
        ui.spacing_mut().item_spacing.y = 0.;
        let c = palette(ui.ctx());
        let w = ui.available_width();
        ui.add_space(16.);
        let head = row(ui, w, 40.);
        if let Some(tab) = horizontal_nav(ui, head, TABS, current, true)
            && tab != current
        {
            match tab {
                Downloads => {
                    self.select_list(lists::View::Offline);
                    return None;
                }
                History => {
                    self.select_list(lists::View::History);
                    return None;
                }
                _ => {
                    self.shell.prefs.section = tab;
                    if current == History {
                        self.navigate(Page::Settings);
                        return None;
                    }
                }
            }
        }
        let title = if current == History {
            "История"
        } else {
            self.shell.prefs.section.heading().0
        };
        let size = (ui.ctx().screen_rect().width() * 0.037).clamp(32., 52.);
        ui.add_space(44.);
        let size = if current == Diagnostics {
            size.min(w / 14.)
        } else {
            size
        };
        let title_rect = row(ui, w, size * 1.12);
        display(
            ui,
            title_rect.left_center(),
            title,
            size * 1.02,
            c.primary,
            w,
        );
        Some(head)
    }

    pub(super) fn settings_page(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let initial = self.shell.prefs.section;
        let Some(head) = self.settings_header(ui, initial.tab()) else {
            return;
        };
        let tab = self.shell.prefs.section.tab();
        let intro = tab.heading().1;
        if !intro.is_empty() {
            ui.add_space(16.);
            let intro = wrapped(
                ui,
                intro,
                FontId::proportional(14.),
                c.text,
                w.min(590.),
                23.,
            );
            let p = row(ui, w, intro.size().y).min;
            ui.painter().galley(p, intro, c.text);
        }
        ui.add_space(22.);

        let items = tab.categories();
        let rail = !items.is_empty() && w >= 664.;
        let rail_h = if rail {
            12. + 48. * items.len() as f32
        } else {
            0.
        };
        if rail {
            let mut p = ui.next_widget_position();
            p.y = p.y.max(ui.clip_rect().top() + 20.);
            panel(ui, rect(p, 236., rail_h));
            for (i, &item) in items.iter().enumerate() {
                let r = rect(p + vec2(8., 8. + 48. * i as f32), 220., 44.);
                if nav_item(ui, r, item, self.shell.prefs.section, false) {
                    self.shell.prefs.section = item.0;
                }
            }
        } else if !items.is_empty() {
            let r = row(ui, w, 60.);
            panel(ui, r);
            if let Some(section) =
                horizontal_nav(ui, r.shrink(8.), items, self.shell.prefs.section, false)
            {
                self.shell.prefs.section = section;
            }
            ui.add_space(20.);
        }

        let section = self.shell.prefs.section;
        let mix_side = tab == Transitions && w >= 936.;
        let indent = if rail { 264. } else { 0. };
        let room = w - indent - if mix_side { 304. } else { 0. };
        let width = if items.is_empty() {
            room
        } else {
            room.min(760.)
        };
        let start = ui.next_widget_position() + vec2(indent, 0.);
        let builder = UiBuilder::new()
            .id_salt(("settings", section))
            .max_rect(rect(start, width, ui.available_height()));
        let body = ui.scope_builder(builder, |ui| {
            ui.set_width(width);
            let visible = motion::arrive(ui.ctx(), ui.id().with("appear"), 0., 0.22);
            ui.multiply_opacity(visible);
            ui.add_space(6. * (1. - visible));
            let changed = match section {
                Playback => self.playback_options(ui),
                Appearance => self.appearance_options(ui),
                Library => self.library_options(ui),
                App => self.application_options(ui),
                System => {
                    self.system_options(ui);
                    false
                }
                Transitions | Styles | Techniques | Limits => self.mix_options(ui, section),
                Scrobble | Discord => self.integration_options(ui, section),
                Sources => self.source_options(ui),
                Diagnostics => {
                    self.diagnostics(ui);
                    false
                }
                Downloads | History => unreachable!(),
            };
            if tab == Transitions && !mix_side {
                self.mix_explainer(ui);
            }
            ui.set_min_height(rail_h);
            changed
        });
        if mix_side {
            let mut p = start + vec2(width + 24., 0.);
            p.y =
                p.y.max(ui.clip_rect().top() + 20.)
                    .min(body.response.rect.bottom() - 365.)
                    .max(start.y);
            let mut side = ui.new_child(
                UiBuilder::new()
                    .id_salt("mix-info")
                    .max_rect(rect(p, 280., 370.)),
            );
            self.mix_explainer(&mut side);
        }
        if self.shell.prefs.section != initial {
            if head.top() < ui.clip_rect().top() {
                ui.scroll_to_rect(head.expand(16.), Some(Align::TOP));
            }
            ui.ctx().request_repaint();
        }
        // Re-plan the decks once, when a slider is released.
        if self.shell.prefs.mix_pending {
            if ui.input(|i| i.pointer.primary_down()) {
                return;
            }
            self.player.update_mix();
            self.shell.prefs.mix_pending = false;
            self.save_settings();
        } else if body.inner {
            self.save_settings();
        }
    }
}

fn panel(ui: &Ui, r: Rect) {
    let c = palette(ui.ctx());
    ui.painter().rect(
        r,
        c.radius.unwrap_or(20),
        c.card,
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
}

fn horizontal_nav(
    ui: &mut Ui,
    r: Rect,
    items: &[Item],
    current: Section,
    tabs: bool,
) -> Option<Section> {
    let c = palette(ui.ctx());
    let mut bar = ui.new_child(UiBuilder::new().id_salt(("settings-bar", tabs)).max_rect(r));
    let mut selected = None;
    ScrollArea::horizontal()
        .auto_shrink(false)
        .show(&mut bar, |ui| {
            ui.spacing_mut().item_spacing.x = if tabs { 6. } else { 4. };
            ui.horizontal(|ui| {
                for &item in items {
                    if item.0 == Downloads {
                        let gap = row(ui, 9., r.height());
                        ui.painter().vline(
                            gap.center().x,
                            gap.y_range().shrink(9.),
                            Stroke::new(1_f32, c.tint(46)),
                        );
                    }
                    let text =
                        ui.painter()
                            .layout_no_wrap(item.1.into(), font("medium", 14.), c.text);
                    let area = row(ui, text.size().x + 58., r.height());
                    if nav_item(ui, area, item, current, tabs) {
                        selected = Some(item.0);
                    }
                }
            });
        });
    selected
}

fn nav_item(ui: &Ui, r: Rect, (page, name, ico): Item, current: Section, tabs: bool) -> bool {
    let c = palette(ui.ctx());
    let resp = hit(ui, r, ("settings-link", page), "");
    let active = current == page;
    resp.widget_info(|| WidgetInfo::selected(WidgetType::SelectableLabel, true, active, name));
    let hover = motion::hover(&resp);
    let press = motion::press(&resp);
    let v = motion::toggle(ui.ctx(), resp.id.with("active"), active, 0.16);
    let r = Rect::from_center_size(r.center(), r.size() * (1. - 0.02 * press));
    let radius = if tabs { 20 } else { 13 };
    let (base, selected, fg) = if tabs {
        (
            blend(c.panel, c.primary, 0.06 + 0.05 * hover),
            c.accent,
            c.on_accent,
        )
    } else {
        (
            blend(c.card, c.control, hover),
            blend(c.card, c.accent, 0.14),
            c.soft,
        )
    };
    let stroke = if resp.has_focus() && !resp.hovered() {
        Stroke::new(2_f32, c.accent)
    } else if tabs {
        Stroke::new(1_f32, c.line.gamma_multiply(1. - v))
    } else {
        Stroke::NONE
    };
    ui.painter().rect(
        r,
        radius,
        blend(base, selected, v),
        stroke,
        StrokeKind::Inside,
    );
    let color = blend(blend(c.text, c.primary, hover), fg, v);
    glyph(
        ui,
        r.left_center() + vec2(if tabs { 25. } else { 23. }, 0.),
        ico,
        18.,
        color,
    );
    medium(
        ui,
        r.left_center() + vec2(42., 0.),
        name,
        14.,
        color,
        r.width() - 48.,
    );
    resp.clicked()
}
