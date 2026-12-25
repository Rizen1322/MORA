use super::*;
use crate::catalog::yandex::tuning::{Group, Tuning};

const HELP: &str = "Подбор Яндекса из вашего аккаунта. Новые настройки применятся к продолжению волны, текущий трек продолжит играть.";

fn options(group: &Group) -> impl Iterator<Item = (&str, &str)> {
    std::iter::once(("", "По умолчанию")).chain(
        group
            .choices
            .iter()
            .map(|(key, name)| (key.as_str(), name.as_str())),
    )
}

struct GroupRow {
    index: usize,
    frame: Rect,
    cells: Vec<Rect>,
}

struct Grid {
    help: std::sync::Arc<Galley>,
    groups: Vec<GroupRow>,
    height: f32,
}

fn yandex_grid(ui: &Ui, state: &Tuning, w: f32) -> Grid {
    let c = palette(ui.ctx());
    let mut job =
        text::LayoutJob::simple(HELP.into(), FontId::proportional(12.), c.muted, w.max(1.));
    job.sections[0].format.line_height = Some(19.8);
    let help = ui.painter().layout_job(job);
    let mut y = help.size().y + 20.;
    let columns = (((w + 16.) / 256.).floor() as usize)
        .max(1)
        .min(state.groups.len().max(1));
    let width = ((w + 16.) / columns as f32 - 16.).max(40.);
    let mut order: Vec<_> = state.groups.iter().enumerate().collect();
    order.sort_by_key(|(_, group)| {
        let name = group.name.to_lowercase();
        if name.contains("характер") {
            0
        } else if name.contains("настроен") {
            1
        } else if name.contains("язык") {
            2
        } else {
            3
        }
    });
    let mut groups = Vec::new();
    for row in order.chunks(columns) {
        let mut height = 0f32;
        for (i, &(index, g)) in row.iter().enumerate() {
            let p = pos2(i as f32 * (width + 16.), y + 25.);
            let mut cells = Vec::new();
            let available = width - 8.;
            let labels = options(g)
                .map(|(_, s)| {
                    let size = ui
                        .painter()
                        .layout_no_wrap(s.into(), FontId::proportional(12.), c.text)
                        .size();
                    (size.x + 10.).min(available)
                })
                .collect::<Vec<_>>();
            let mut first = 0;
            let mut dy = 4.;
            while first < labels.len() {
                let mut end = first + 1;
                let mut used = labels[first];
                while end < labels.len() && used + 3. + labels[end] <= available {
                    used += 3. + labels[end];
                    end += 1;
                }
                let extra = (available - used) / (end - first) as f32;
                let mut x = 4.;
                for &width in &labels[first..end] {
                    cells.push(rect(p + vec2(x, dy), width + extra, 38.));
                    x += width + extra + 3.;
                }
                first = end;
                dy += 41.;
            }
            let frame = rect(p, width, dy + 1.);
            height = height.max(frame.height() + 25.);
            groups.push(GroupRow {
                index,
                frame,
                cells,
            });
        }
        y += height + 16.;
    }
    let height = if groups.is_empty() { y + 64. } else { y - 10. };
    Grid {
        help,
        groups,
        height,
    }
}

pub(super) fn yandex_height(ui: &Ui, state: &Tuning, w: f32) -> f32 {
    yandex_grid(ui, state, w).height + 70. + if w < 334. { 56. } else { 35. }
}

impl Mora {
    fn yandex_tuning(&mut self, ui: &Ui, top: Pos2, w: f32) -> bool {
        let c = palette(ui.ctx());
        let layout = yandex_grid(ui, &self.tuning, w);
        let empty = top + vec2(0., layout.help.size().y + 30.);
        ui.painter().galley(top, layout.help, c.muted);
        if layout.groups.is_empty() {
            if let Some(error) = &self.tuning.error {
                label(ui, empty, error, 12., c.text, w);
                let r = rect(empty + vec2(0., 16.), 130., 32.);
                if solid_button(
                    ui,
                    r,
                    "retry-yandex-tuning",
                    icon::ARROW_CLOCKWISE,
                    "Повторить",
                    false,
                    true,
                ) {
                    self.tuning.fetch(&self.store.accounts);
                }
            } else {
                let s = if self.tuning.loading() {
                    "Получаем настройки Яндекса…"
                } else {
                    "Яндекс пока не вернул доступные настройки."
                };
                label(ui, empty, s, 12., c.muted, w);
            }
            return false;
        }
        let seeds = &mut self.wave_settings.yandex_seeds;
        let mut changed = false;
        for row in layout.groups {
            let group = &self.tuning.groups[row.index];
            let frame = row.frame.translate(top.to_vec2());
            medium(
                ui,
                frame.left_top() - vec2(0., 16.),
                &group.name,
                12.,
                c.text,
                frame.width(),
            );
            ui.painter()
                .rect(frame, 9, c.panel, (1., c.line), StrokeKind::Inside);
            let selected = group
                .choices
                .iter()
                .find(|(k, _)| seeds.contains(k))
                .map_or("", |(k, _)| k.as_str());
            for (cell, (key, name)) in row.cells.into_iter().zip(options(group)) {
                let r = cell.translate(top.to_vec2());
                let resp = hit(ui, r, ("yandex-value", row.index, key), name);
                let hover = motion::hover(&resp);
                let on = motion::toggle(ui.ctx(), resp.id.with("selected"), key == selected, 0.18);
                ui.painter()
                    .rect_filled(r, 6, c.tint(11).gamma_multiply(hover));
                ui.painter().rect(
                    r,
                    6,
                    c.control.gamma_multiply(on),
                    (1., c.line.gamma_multiply(on)),
                    StrokeKind::Inside,
                );
                let ink = blend(c.text, c.primary, on.max(hover));
                let mut text = text::LayoutJob::simple(
                    name.into(),
                    FontId::proportional(12.),
                    ink,
                    r.width() - 8.,
                );
                text.halign = Align::Center;
                text.wrap.max_rows = 2;
                let text = ui.painter().layout_job(text);
                ui.painter()
                    .galley(r.center() - vec2(0., text.size().y * 0.5), text, ink);
                if resp.clicked() && key != selected {
                    group.select(seeds, key);
                    changed = true;
                }
            }
        }
        changed
    }
}

impl Mora {
    pub(super) fn wave_tuning(&mut self, ui: &mut Ui, r: Rect) {
        let colors = palette(ui.ctx());
        let w = r.width();
        let narrow = w < 334.;
        let top = r.min + vec2(0., if narrow { 21. } else { 10. });
        glyph(
            ui,
            top + vec2(10., 0.),
            icon::SLIDERS_HORIZONTAL,
            if narrow { 14. } else { 19. },
            colors.text,
        );
        let title = if narrow {
            "Настроить\nзвучание"
        } else {
            "Настроить звучание"
        };
        let detail = if narrow {
            "Для следующих\nтреков"
        } else {
            "Для следующих треков"
        };
        ui.painter().text(
            top + vec2(if narrow { 22. } else { 26. }, 0.),
            Align2::LEFT_CENTER,
            title,
            font("bold", 16.),
            colors.primary,
        );
        ui.painter().text(
            pos2(r.right(), top.y),
            Align2::RIGHT_CENTER,
            detail,
            FontId::proportional(12.),
            colors.text,
        );
        let p = r.min + vec2(0., if narrow { 17. } else { -4. });
        let mut changed = false;
        if self.choice.channel == Channel::Yandex {
            let top = r.min + vec2(0., if narrow { 56. } else { 35. });
            let area = rect(top, w, 38.);
            ui.painter().rect(
                area,
                9,
                colors.tint(12),
                Stroke::new(1_f32, colors.line),
                StrokeKind::Inside,
            );
            medium(
                ui,
                area.left_center() + vec2(12., 0.),
                "Антицензура",
                13.,
                colors.text,
                w - 66.,
            );
            if switch(ui, area, "yandex-uncensored", &mut self.player.uncensored) {
                if self
                    .player
                    .radio
                    .as_ref()
                    .is_some_and(|s| s.choice.channel == Channel::Yandex)
                    && let Some(session) = self.player.local.as_mut()
                    && !session.transitioning
                {
                    session.discard_preload();
                }
                self.save_settings();
            }
            label(
                ui,
                top + vec2(0., 52.),
                "Версии без цензуры из медиатеки",
                12.,
                colors.muted,
                w,
            );
            if self.yandex_tuning(ui, top + vec2(0., 70.), w) {
                changed = true;
            }
        } else {
            let s = &mut self.wave_settings;
            for (name, y) in [
                ("Энергия", 48.),
                ("Характер", 162.),
                ("Подбор для сведения", 276.),
            ] {
                medium(ui, p + vec2(0., y), name, 13., colors.text, w);
            }
            changed |= tune_segment(
                ui,
                rect(p + vec2(0., 66.), w, 46.),
                "mood",
                &mut s.mood,
                &[
                    (Mood::Calm, "Спокойнее"),
                    (Mood::Normal, "В моём ритме"),
                    (Mood::Energetic, "Бодрее"),
                ],
            );
            label(
                ui,
                p + vec2(0., 128.),
                match s.mood {
                    Mood::Calm => "Выдохнуть и замедлиться",
                    Mood::Normal => "Знакомый ритм вашего дня",
                    Mood::Energetic => "Добавить движения",
                },
                12.,
                colors.text,
                w,
            );
            changed |= tune_segment(
                ui,
                rect(p + vec2(0., 180.), w, 46.),
                "diversity",
                &mut s.diversity,
                &[
                    (Diversity::Familiar, "Любимое"),
                    (Diversity::Balanced, "Вперемешку"),
                    (Diversity::Discover, "Открытия"),
                ],
            );
            label(
                ui,
                p + vec2(0., 242.),
                match s.diversity {
                    Diversity::Familiar => "Ближе к тому, что уже нравится",
                    Diversity::Balanced => "Знакомые треки и новые находки",
                    Diversity::Discover => "Больше музыки, которую вы ещё не слышали",
                },
                12.,
                colors.text,
                w,
            );
            let area = rect(p + vec2(0., 295.), w, 43.);
            let mut mix = s.mode == Mode::Mix;
            ui.painter().rect(
                area,
                9,
                colors.tint(12).lerp_to_gamma(
                    colors.accent.gamma_multiply(0.12),
                    motion::toggle(ui.ctx(), ui.id().with("mix-tint"), mix, 0.18),
                ),
                Stroke::new(1_f32, colors.line),
                StrokeKind::Inside,
            );
            glyph(
                ui,
                area.left_center() + vec2(21., 0.),
                icon::LIGHTNING,
                17.,
                if mix { colors.soft } else { colors.text },
            );
            medium(
                ui,
                area.left_center() + vec2(39., 0.),
                "Для микса",
                12.,
                if mix { colors.primary } else { colors.text },
                w - 90.,
            );
            if switch(ui, area, "mix-wave", &mut mix) {
                s.mode = if mix { Mode::Mix } else { Mode::Normal };
                changed = true;
            }
            label(
                ui,
                p + vec2(0., 354.),
                if mix {
                    "Больше совместимых по ритму треков"
                } else {
                    "Подбор прежде всего по вашему вкусу"
                },
                12.,
                colors.text,
                w,
            );
        }
        if changed {
            self.shell.home_stamp = None;
            self.save_settings();
            self.change_wave_filter();
        }
    }
}

fn tune_segment<T: Copy + PartialEq>(
    ui: &Ui,
    r: Rect,
    key: &str,
    value: &mut T,
    options: &[(T, &str); 3],
) -> bool {
    let c = palette(ui.ctx());
    ui.painter().rect(
        r,
        9,
        blend(c.card, c.panel, 0.72),
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
    let r = r.shrink(4.);
    let stride = (r.width() + 3.) / 3.;
    let selected = options
        .iter()
        .position(|(item, _)| item == value)
        .unwrap_or_default();
    let x = motion::slide(ui.ctx(), ui.id().with(key), selected as f32, 0.18);
    ui.painter().rect(
        rect(r.min + vec2(x * stride, 0.), stride - 3., 38.),
        6,
        blend(c.control, c.hover, 0.48),
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
    let mut changed = false;
    for (i, &(item, name)) in options.iter().enumerate() {
        let cell = rect(r.min + vec2(i as f32 * stride, 0.), stride - 3., 38.);
        let resp = hit(ui, cell, (key, i), "");
        let hover = motion::hover(&resp);
        ui.painter()
            .rect_filled(cell, 6, c.tint(11).gamma_multiply(hover));
        let color = blend(
            c.text,
            c.primary,
            hover.max(motion::toggle(
                ui.ctx(),
                resp.id.with("focus"),
                selected == i,
                0.18,
            )),
        );
        let name = if name == "В моём ритме" && cell.width() < 94. {
            "В моём\nритме"
        } else {
            name
        };
        ui.painter().text(
            cell.center(),
            Align2::CENTER_CENTER,
            name,
            FontId::proportional(if cell.width() < 76. { 10. } else { 12. }),
            color,
        );
        if resp.clicked() && *value != item {
            *value = item;
            changed = true;
        }
    }
    changed
}
#[test]
fn yandex_values_wrap_and_use_the_measured_dashboard_height() {
    fn group(name: &str, names: &[&str]) -> Group {
        Group {
            name: name.into(),
            choices: names
                .iter()
                .enumerate()
                .map(|(i, s)| (format!("settingTest:{i}"), s.to_string()))
                .collect(),
        }
    }
    let mut tuning = Tuning::default();
    tuning.groups = vec![
        group(
            "По характеру",
            &["Любимое", "Незнакомое", "Популярное", "Любое"],
        ),
        group("По языку", &["Русский", "Иностранный", "Любой", "Без слов"]),
        group(
            "Под настроение",
            &["Бодрое", "Весёлое", "Спокойное", "Грустное", "Любое"],
        ),
    ];
    let ctx = Context::default();
    install_theme(&ctx);
    let _ = ctx.run(RawInput::default(), |ctx| {
        CentralPanel::default().show(ctx, |ui| {
            for w in [232., 335., 392., 400., 640., 990.] {
                let grid = yandex_grid(ui, &tuning, w);
                assert_eq!(
                    grid.groups.iter().map(|r| r.index).collect::<Vec<_>>(),
                    [0, 2, 1]
                );
                for group in &grid.groups {
                    assert!(group.frame.right() <= w + 0.01);
                    assert!(group.frame.bottom() <= grid.height + 0.01);
                    for cell in &group.cells {
                        assert!(group.frame.contains_rect(*cell));
                    }
                }
                if w == 400. {
                    assert_eq!(grid.help.rows.len(), 2);
                    assert_eq!(
                        grid.groups
                            .iter()
                            .map(|r| r.frame.height())
                            .collect::<Vec<_>>(),
                        [46., 87., 46.]
                    );
                    assert!((yandex_height(ui, &tuning, w) - 456.6).abs() < 2.);
                    assert!((grid.groups[1].cells[5].width() - 392.).abs() < 1.);
                }
            }
        });
    });
}
