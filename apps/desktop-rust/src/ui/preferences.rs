use super::*;
use serde_json::{Value, json};
use std::path::PathBuf;

mod commands;
mod diagnostics;
mod folders;
mod general;
mod history;
mod integrations;
#[cfg(any(windows, test))]
mod migration;
mod mix;
mod services;
#[cfg(test)]
mod tests;
mod transfer;
mod welcome;
mod widgets;
use widgets::*;
pub(super) use widgets::{button, entry, select_at, switch_at, wrapped};

#[derive(Default)]
pub(super) struct Preferences {
    pub(super) section: Section,
    commands: commands::Commands,
    folders: folders::Folders,
    sources: services::State,
    transfer: transfer::Transfer,
    guide: Option<welcome::Guide>,
    media_keys: bool,
    timeline: history::Timeline,
    diagnostics: diagnostics::Log,
    genre_style: Option<&'static str>,
    mix_pending: bool,
    checking: Option<mpsc::Receiver<(usize, Vec<PathBuf>)>>,
    verify: String,
    missing: Vec<PathBuf>,
}

impl Preferences {
    pub(in crate::ui) fn from_settings(settings: &Value) -> Self {
        Self {
            folders: folders::Folders::restore(&settings["watchFolders"]),
            media_keys: settings["globalHotkeys"] != false,
            ..Self::new(&settings["keybindings"])
        }
    }
}

impl Shell {
    pub(crate) fn global_hotkeys(&self) -> bool {
        self.prefs.media_keys
    }
}

#[derive(Clone, Copy, Debug, Hash, Default, PartialEq, Eq)]
pub(super) enum Section {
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
    Together,
    Downloads,
    Sources,
    History,
    Diagnostics,
}

type Item = (Section, &'static str, &'static str);
use Section::*;

fn tabs() -> [Item; 7] {
    [
        (Playback, crate::i18n::tr("Основные", "General"), icon::GEAR_SIX),
        (Transitions, "AutoMix", icon::WAVEFORM),
        (Scrobble, crate::i18n::tr("Интеграции", "Integrations"), icon::SHARE_NETWORK),
        (Downloads, crate::i18n::tr("Загрузки", "Downloads"), icon::DOWNLOAD_SIMPLE),
        (Sources, crate::i18n::tr("Источники", "Sources"), icon::PLUGS),
        (History, crate::i18n::tr("История", "History"), icon::CLOCK_COUNTER_CLOCKWISE),
        (Diagnostics, crate::i18n::tr("Диагностика", "Diagnostics"), icon::CHART_LINE),
    ]
}

impl Section {
    fn tab(self) -> Self {
        match self {
            Appearance | Library | App | System => Playback,
            Styles | Techniques | Limits => Transitions,
            Discord | Together => Scrobble,
            _ => self,
        }
    }

    fn categories(self) -> Vec<Item> {
        match self.tab() {
            Playback => vec![
                (Playback, crate::i18n::tr("Воспроизведение", "Playback"), icon::SPEAKER_HIGH),
                (Appearance, crate::i18n::tr("Оформление", "Appearance"), icon::PALETTE),
                (Library, crate::i18n::tr("Медиатека и офлайн", "Library & offline"), icon::BOOKS),
                (App, crate::i18n::tr("Приложение", "Application"), icon::DESKTOP),
                (System, crate::i18n::tr("Клавиши и система", "Shortcuts & system"), icon::KEYBOARD),
            ],
            Transitions => vec![
                (Transitions, crate::i18n::tr("Переходы", "Transitions"), icon::WAVEFORM),
                (Styles, crate::i18n::tr("Стили и жанры", "Styles & genres"), icon::SLIDERS_HORIZONTAL),
                (Techniques, crate::i18n::tr("DJ-приёмы", "DJ techniques"), icon::SPARKLE),
                (Limits, crate::i18n::tr("Пределы", "Limits"), icon::GAUGE),
            ],
            Scrobble => vec![
                (Scrobble, crate::i18n::tr("Скробблинг", "Scrobbling"), icon::VINYL_RECORD),
                (Discord, "Discord", icon::DISCORD_LOGO),
                (Together, crate::i18n::tr("Комната", "Room"), icon::USERS_THREE),
            ],
            _ => Vec::new(),
        }
    }

    fn heading(self) -> (&'static str, &'static str) {
        match self.tab() {
            Playback => (
                crate::i18n::tr("Настройки", "Settings"),
                crate::i18n::tr(
                    "Воспроизведение, оформление, медиатека и параметры приложения.",
                    "Playback, appearance, library, and application settings.",
                ),
            ),
            Transitions => (
                "AutoMix",
                crate::i18n::tr(
                    "Переходы между треками, DJ-приёмы и обычный кроссфейд.",
                    "Track transitions, DJ techniques, and standard crossfade.",
                ),
            ),
            Scrobble => (
                crate::i18n::tr("Интеграции", "Integrations"),
                crate::i18n::tr(
                    "Скробблинг в Last.fm и ListenBrainz, статус воспроизведения в Discord и совместное прослушивание музыки.",
                    "Last.fm and ListenBrainz scrobbling, Discord rich presence, and listen-together rooms.",
                ),
            ),
            Sources => (
                crate::i18n::tr("Источники", "Sources"),
                crate::i18n::tr(
                    "Подключайте музыкальные сервисы и добавляйте файлы в медиатеку.",
                    "Connect music services and add files to your library.",
                ),
            ),
            Diagnostics => (crate::i18n::tr("Диагностика AutoMix", "AutoMix Diagnostics"), ""),
            _ => unreachable!(),
        }
    }
}

impl Mora {
    pub(in crate::ui) fn open_sources(&mut self) {
        self.open_settings(Sources);
    }

    fn open_settings(&mut self, section: Section) {
        self.shell.full = false;
        match section {
            History => self.select_list(lists::View::History),
            Downloads => {
                self.lists.downloads_only = true;
                self.select_list(lists::View::Offline);
            }
            _ => {
                if self.page == Page::Settings && self.shell.prefs.section.tab() != section.tab() {
                    self.remember_page();
                }
                self.navigate(Page::Settings);
                self.shell.prefs.section = section;
            }
        }
    }

    pub(in crate::ui) fn downloads_header(&mut self, ui: &mut Ui) -> bool {
        if self.settings_header(ui, Downloads).is_none() {
            return false;
        }
        let c = palette(ui.ctx());
        let w = ui.available_width();
        ui.add_space(16.);
        let tabs = row(ui, w.min(364.), 38.);
        if segments(ui, tabs, "offline-content", &mut self.lists.downloads_only, &[
            (true, crate::i18n::tr("Скачанные", "Downloaded")),
            (false, crate::i18n::tr("Все на устройстве", "All on device")),
        ]) {
            self.refresh_downloads();
        }
        let message = if self.lists.downloads_only {
            crate::i18n::tr(
                "Здесь только сохранённые загрузки. В меню трека выберите «Ещё действия → Скачать на устройство».",
                "Only saved downloads appear here. In the track menu, choose More actions → Download to device.",
            )
        } else {
            crate::i18n::tr(
                "Здесь также видны импортированные файлы и треки из кэша прежних версий MORA.",
                "This view also includes imported files and tracks cached by earlier versions of MORA.",
            )
        };
        let hint = wrapped(ui, message, FontId::proportional(14.), c.text, w.min(590.), 23.);
        ui.add_space(12.);
        let p = row(ui, w, hint.size().y).min;
        ui.painter().galley(p, hint, c.text);
        ui.add_space(12.);
        let n = self.player.downloads.len();
        if n > 0 {
            ui.label(crate::i18n::format_tr!("Скачивается · {n}", "Downloading · {n}"));
        }
        if self.results.is_empty() {
            if self.lists.downloads_only {
                ui.label(crate::i18n::tr("Пока нет скачанных треков", "No downloads yet"));
            } else if action(
                ui,
                crate::i18n::tr("Нет музыки на устройстве", "No music on device"),
                crate::i18n::tr("Добавьте файлы или выберите папку с музыкой.", "Add files or choose a music folder."),
                crate::i18n::tr("Импорт", "Import"),
                true,
            ) {
                self.navigate(Page::Import);
            }
            return false;
        }
        true
    }

    fn settings_header(&mut self, ui: &mut Ui, current: Section) -> Option<Rect> {
        ui.spacing_mut().item_spacing.y = 0.;
        let c = palette(ui.ctx());
        let w = ui.available_width();
        ui.add_space(16.);
        let tabs = tabs();
        let (head, selected) = horizontal_nav(ui, &tabs, current, true);
        if let Some(tab) = selected
            && tab != current
        {
            self.open_settings(tab);
            if matches!(current, History | Downloads) || self.page != Page::Settings {
                return None;
            }
        }
        let title = match current {
            History => crate::i18n::tr("История", "History"),
            Downloads => crate::i18n::tr("Загрузки", "Downloads"),
            _ => self.shell.prefs.section.heading().0,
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
        ui.add_space(if tab == Sources { 18. } else { 22. });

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
                if nav_item(ui, r, item, self.shell.prefs.section, false, 16.) {
                    self.shell.prefs.section = item.0;
                }
            }
        } else if !items.is_empty() {
            let (_, selected) = horizontal_nav(ui, &items, self.shell.prefs.section, false);
            if let Some(section) = selected {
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
                Scrobble | Discord | Together => self.integration_options(ui, section),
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
    items: &[Item],
    current: Section,
    tabs: bool,
) -> (Rect, Option<Section>) {
    let c = palette(ui.ctx());
    let (inset, gap, height) = if tabs { (0., 6., 40.) } else { (8., 4., 44.) };
    let width = ui.available_width() - 2. * inset;
    let labels: Vec<f32> = items
        .iter()
        .map(|item| {
            ui.painter()
                .layout_no_wrap(item.1.into(), font("medium", 14.), c.text)
                .size()
                .x
                .ceil()
        })
        .collect();
    let divider = if tabs { 9. + gap } else { 0. };
    let natural = labels.iter().sum::<f32>() + (58. + gap) * items.len() as f32 - gap + divider;
    // Keep 16px side padding at full width. Compress it to 8px before
    // splitting the settings and library routes at the original divider.
    let wrap = natural - 16. * items.len() as f32 > width;
    let shrink = if wrap && tabs {
        let trailing = labels.len() - 3;
        let need = labels[3..].iter().sum::<f32>() + (58. + gap) * trailing as f32 - gap;
        (need - width) / trailing as f32
    } else if wrap {
        0.
    } else {
        (natural - width) / items.len() as f32
    };
    let padding = 16. - (shrink.clamp(0., 16.) / 2.).ceil();
    let mut buttons = Vec::with_capacity(items.len());
    let (mut x, mut y) = (0., 0.);
    let mut separator = None;
    for (&item, text) in items.iter().zip(labels) {
        let w = (text + 26. + padding * 2.).min(width);
        let split = item.0 == Downloads;
        if x > 0. && (split && wrap || x + w + if split { divider } else { 0. } > width) {
            x = 0.;
            y += height + gap;
        } else if split {
            separator = Some(pos2(x + 4.5, y));
            x += divider;
        }
        buttons.push((item, rect(pos2(x, y), w, height)));
        x += w + gap;
    }
    let area = row(ui, ui.available_width(), y + height + 2. * inset);
    if !tabs {
        panel(ui, area);
    }
    let origin = area.min.to_vec2() + Vec2::splat(inset);
    if let Some(p) = separator {
        let p = p + origin;
        ui.painter().vline(
            p.x,
            p.y + 9. ..=p.y + height - 9.,
            Stroke::new(1_f32, c.tint(46)),
        );
    }
    let mut selected = None;
    for (item, button) in buttons {
        if nav_item(ui, button.translate(origin), item, current, tabs, padding) {
            selected = Some(item.0);
        }
    }
    (area, selected)
}

fn nav_item(
    ui: &Ui,
    r: Rect,
    (page, name, ico): Item,
    current: Section,
    tabs: bool,
    padding: f32,
) -> bool {
    let c = palette(ui.ctx());
    let resp = hit(ui, r, ("settings-link", tabs, page), "");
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
        r.left_center() + vec2(padding + if tabs { 9. } else { 7. }, 0.),
        ico,
        18.,
        color,
    );
    medium(
        ui,
        r.left_center() + vec2(padding + 26., 0.),
        name,
        14.,
        color,
        r.width() - padding - 29.,
    );
    resp.clicked()
}
