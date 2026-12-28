use super::*;
use preferences::wrapped;
use std::sync::Arc;
use store::statistics::{BPM_LABELS, Period, Statistics, Style, Totals};
mod passport;
mod year;

const MONTHS: [&str; 12] = [
    "Январь",
    "Февраль",
    "Март",
    "Апрель",
    "Май",
    "Июнь",
    "Июль",
    "Август",
    "Сентябрь",
    "Октябрь",
    "Ноябрь",
    "Декабрь",
];
const SHORT: [&str; 12] = [
    "янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек",
];

#[derive(Clone, Default)]
struct State {
    revision: Option<(u64, usize, i64)>,
    pass: u64,
    data: Option<Result<Arc<Statistics>, String>>,
    month: Option<i32>,
    review: Option<year::Review>,
}

pub(super) fn render(app: &mut Mora, ui: &mut Ui) {
    ui.spacing_mut().item_spacing.y = 0.;
    let c = palette(ui.ctx());
    let id = ui.id().with("listening-stats");
    let mut state = ui
        .data_mut(|d| d.remove_temp::<State>(id))
        .unwrap_or_default();
    let pass = ui.ctx().cumulative_pass_nr();
    let now = store::now();
    let revision = (app.store.changes(), app.tracks.len(), now / 3_600_000);
    if state.revision != Some(revision) || pass > state.pass + 1 {
        state.revision = Some(revision);
        state.data = Some(
            app.store
                .statistics(&app.tracks, now)
                .map(Arc::new)
                .map_err(|e| e.to_string()),
        );
    }
    state.pass = pass;
    let w = ui.available_width();
    let size = (ui.ctx().screen_rect().width() * 0.037).clamp(32., 52.);
    let r = row(ui, w, size * 1.12);
    display(ui, r.left_center(), crate::i18n::tr("Статистика", "Statistics"), size * 1.02, c.primary, w);
    ui.add_space(8.);
    let caption = crate::i18n::tr("Активность за 30 дней, распределение темпа и тональностей вашей медиатеки и рейтинг DJ-переходов.", "Your activity over the last 30 days, tempo and key distribution in your library, and DJ transition ratings.");
    let stacked = w < 660.;
    let hint = wrapped(
        ui,
        caption,
        FontId::proportional(14.),
        c.text,
        if stacked { w } else { (w - 164.).min(580.) },
        23.,
    );
    let sub = row(ui, w, hint.size().y);
    ui.painter().galley(sub.min, hint, c.text);
    ui.add_space(4.);
    let link = if stacked {
        row(ui, 147., 34.)
    } else {
        rect(
            pos2(r.right() - 147., (r.top() + sub.bottom()) / 2. - 17.),
            147.,
            34.,
        )
    };
    let clicked = solid_button(
        ui,
        link,
        "review",
        icon::VINYL_RECORD,
        crate::i18n::tr("Итоги года", "Year in review"),
        false,
        true,
    );
    glyph(
        ui,
        link.right_center() - vec2(19., 0.),
        icon::ARROW_UP_RIGHT,
        14.,
        c.muted,
    );
    ui.add_space(18.);
    match state.data.as_ref().unwrap() {
        Ok(stats) => {
            if clicked {
                state.review = Some(year::Review::start(stats, ui.ctx()));
            }
            passport::show(app, ui, stats, &mut state.month);
            metrics(ui, stats);
            grid(app, ui, stats);
            let r = row(ui, 168., 36.);
            if solid_button(
                ui,
                r,
                "all-history",
                icon::CLOCK_COUNTER_CLOCKWISE,
                crate::i18n::tr("Вся история", "All time"),
                false,
                true,
            ) {
                app.select_list(lists::View::History);
            }
            if let Some(review) = &mut state.review
                && review.show(app, ui.ctx(), stats)
            {
                state.review = None;
            }
        }
        Err(msg) => {
            ui.label(msg);
            if ui.button(crate::i18n::tr("Повторить", "Retry")).clicked() {
                state.revision = None;
            }
        }
    }
    ui.data_mut(|d| d.insert_temp(id, state));
}

fn total(ms: i64) -> String {
    let minutes = ((ms + 30_000) / 60_000).max(i64::from(ms > 0));
    if minutes < 60 {
        crate::i18n::format_tr!("{minutes} мин", "{minutes} min")
    } else {
        crate::i18n::format_tr!("{} ч {} мин", "{} hr {} min", minutes / 60, minutes % 60)
    }
}
fn streak(n: usize) -> String {
    if crate::i18n::locale() == crate::i18n::Locale::En {
        return format!("{n} {}", if n == 1 { "day" } else { "days" });
    }
    let noun = match (n % 100, n % 10) {
        (11..=14, _) => "дней",
        (_, 1) => "день",
        (_, 2..=4) => "дня",
        _ => "дней",
    };
    format!("{n} {noun}")
}

fn fit(ui: &Ui, p: Pos2, s: &str, size: f32, color: Color32, width: f32) {
    let measure = ui
        .painter()
        .layout_no_wrap(s.to_owned(), font("display", size), color)
        .size()
        .x;
    display(
        ui,
        p,
        s,
        size * (width / measure.max(1.)).min(1.),
        color,
        width,
    );
}
fn note(ui: &Ui, p: Pos2, text: &str, width: f32) {
    let c = palette(ui.ctx());
    let galley = wrapped(ui, text, FontId::proportional(13.), c.text, width, 19.);
    ui.painter().galley(p, galley, c.text);
}
fn card(ui: &Ui, r: Rect, radius: u8) {
    let c = palette(ui.ctx());
    ui.painter().rect(
        r,
        c.radius.unwrap_or(radius),
        c.card,
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
}

fn metrics(ui: &mut Ui, stats: &Statistics) {
    let c = palette(ui.ctx());
    let s = &stats.recent;
    let count: usize = stats.styles.iter().map(|t| t.total).sum();
    let good: usize = stats.styles.iter().map(|t| t.good).sum();
    let bad: usize = stats.styles.iter().map(|t| t.bad).sum();
    let rating = if good + bad > 0 {
        format!("{:.0}%", 100. * good as f64 / (good + bad) as f64)
    } else {
        count.to_string()
    };
    let values = [
        (crate::i18n::tr("Прослушиваний", "Plays"), s.plays.to_string()),
        (crate::i18n::tr("Время с музыкой", "Listening time"), total(s.ms)),
        (crate::i18n::tr("Серия дней", "Listening streak"), streak(s.streak)),
        (crate::i18n::tr("Оценка переходов", "Transition rating"), rating),
    ];
    let w = ui.available_width();
    let cols = if w >= 716. { 4 } else { 2 };
    let width = (w + 12.) / cols as f32 - 12.;
    let bounds = row(ui, w, (values.len() / cols) as f32 * 147. - 12.);
    for (i, (title, value)) in values.into_iter().enumerate() {
        let r = rect(
            bounds.min + vec2((i % cols) as f32 * (width + 12.), (i / cols) as f32 * 147.),
            width,
            135.,
        );
        card(ui, r, 18);
        let x = r.left() + 19.;
        label(ui, pos2(x, r.top() + 28.), title, 12., c.muted, width - 38.);
        let mut p = pos2(x, r.center().y);
        if i == 2 {
            symbol(ui, p + vec2(11., 2.), icon::FLAME, 22., c.glow, true);
            p.x += 26.;
        }
        fit(
            ui,
            p,
            &value,
            (ui.ctx().screen_rect().width() * 0.028).clamp(24., 34.),
            c.soft,
            r.right() - p.x - 18.,
        );
        if i == 3 {
            let p = pos2(x, r.bottom() - 28.);
            if good + bad > 0 {
                votes(ui, p, good, bad);
            } else {
                label(ui, p, crate::i18n::tr("Всего переходов", "Total transitions"), 12., c.text, width - 36.);
            }
        }
    }
    ui.add_space(20.);
}

fn votes(ui: &Ui, p: Pos2, good: usize, bad: usize) {
    let c = palette(ui.ctx());
    let mut x = p.x;
    for (ico, n, fg) in [
        (icon::THUMBS_UP, good, c.soft),
        (icon::THUMBS_DOWN, bad, rgb(0xf88a77)),
    ] {
        symbol(ui, pos2(x + 6., p.y), ico, 13., fg, true);
        let text = ui
            .painter()
            .layout_no_wrap(n.to_string(), font("medium", 12.), fg);
        let size = text.size();
        ui.painter()
            .galley(pos2(x + 17., p.y - size.y / 2.), text, fg);
        x += size.x + 29.;
    }
}

fn grid(app: &mut Mora, ui: &mut Ui, s: &Statistics) {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let cols = (((w + 16.) / 356.).floor() as usize).max(1);
    let cw = (w + 16.) / cols as f32 - 16.;
    let keys = ((cw - 42.) / 76.).floor() as usize;
    let cards = [
        (crate::i18n::tr("Активность за 30 дней", "Activity over 30 days"), icon::CHART_BAR, 164.),
        (crate::i18n::tr("Распределение BPM", "BPM distribution"), icon::WAVEFORM, 198.),
        (crate::i18n::tr("Топ треков", "Top tracks"), "", 76. + s.recent.tracks.len() as f32 * 54.),
        (
            crate::i18n::tr("Топ исполнителей", "Top artists"),
            "",
            76. + s.recent.artists.len() as f32 * 35.,
        ),
        (
            crate::i18n::tr("Тональности Camelot", "Camelot keys"),
            "",
            76. + s.keys.len().div_ceil(keys.max(1)) as f32 * 40.,
        ),
        (
            crate::i18n::tr("Лидеры DJ-переходов", "Top DJ transitions"),
            "",
            76. + s.styles.len().min(8) as f32 * 52.,
        ),
    ];
    for (i, group) in cards.chunks(cols).enumerate() {
        let h = group.iter().map(|(_, _, h)| *h).fold(128., f32::max);
        let p = row(ui, w, h).min;
        for (j, &(title, ico, _)) in group.iter().enumerate() {
            let r = rect(p + vec2(j as f32 * (cw + 16.), 0.), cw, h);
            if !ui.is_rect_visible(r) {
                continue;
            }
            card(ui, r, 20);
            let left = r.min + vec2(21., 31.);
            let mut start = left;
            let width = cw - 42.;
            if !ico.is_empty() {
                glyph(ui, left + vec2(9., 0.), ico, 18., c.primary);
                start.x += 24.;
            }
            medium(ui, start, title, 18., c.primary, width - (start.x - left.x));
            let p = left + vec2(0., 26.);
            match i * cols + j {
                0 => activity(ui, p, width, s),
                1 => histogram(ui, p, width, s),
                2 => {
                    if s.recent.tracks.is_empty() {
                        note(
                            ui,
                            p,
                            crate::i18n::tr("Включите любимую музыку — здесь появятся лидеры прослушиваний.", "Play your favorite music to see your most played tracks here."),
                            width,
                        );
                    }
                    for (n, (id, count)) in s.recent.tracks.iter().enumerate() {
                        let row = rect(p + vec2(0., 54. * n as f32), width, 50.);
                        track(app, ui, row, id, Some((n + 1, *count)), "top");
                    }
                }
                3 => {
                    if s.recent.artists.is_empty() {
                        note(ui, p, crate::i18n::tr("Пока нет данных по исполнителям.", "No artist data yet."), width);
                    }
                    for (n, (artist, count)) in s.recent.artists.iter().enumerate() {
                        let line = p + vec2(8., 17. + 35. * n as f32);
                        label(ui, line, &(n + 1).to_string(), 12., c.muted, 20.);
                        let name = if artist.is_empty() {
                            crate::i18n::tr("Неизвестный исполнитель", "Unknown artist")
                        } else {
                            artist
                        };
                        medium(ui, line + vec2(26., 0.), name, 13., c.primary, width - 120.);
                        ui.painter().text(
                            line + vec2(width - 16., 0.),
                            Align2::RIGHT_CENTER,
                            crate::i18n::format_tr!("{count} просл.", "{count} plays"),
                            FontId::proportional(12.),
                            c.text,
                        );
                    }
                }
                4 => {
                    if s.keys.is_empty() {
                        note(
                            ui,
                            p,
                            crate::i18n::tr("Тональности появятся после анализа медиатеки.", "Keys will appear after library analysis."),
                            width,
                        );
                    }
                    for (n, (name, count)) in s.keys.iter().enumerate() {
                        let cols = keys.max(1);
                        let badge = rect(
                            p + vec2((n % cols) as f32 * 76., (n / cols) as f32 * 40.),
                            68.,
                            32.,
                        );
                        ui.painter().rect(
                            badge,
                            10,
                            c.control,
                            Stroke::new(1_f32, c.line),
                            StrokeKind::Inside,
                        );
                        medium(
                            ui,
                            badge.left_center() + vec2(8., 0.),
                            name,
                            12.,
                            c.soft,
                            29.,
                        );
                        ui.painter().text(
                            badge.right_center() - vec2(7., 0.),
                            Align2::RIGHT_CENTER,
                            count.to_string(),
                            FontId::proportional(12.),
                            c.text,
                        );
                    }
                }
                _ => styles(ui, p, width, &s.styles),
            }
        }
        ui.add_space(16.);
    }
}

fn styles(ui: &Ui, p: Pos2, width: f32, styles: &[Style]) {
    let c = palette(ui.ctx());
    if styles.is_empty() {
        note(
            ui,
            p,
            crate::i18n::tr("Оценивайте переходы — здесь появится статистика стилей.", "Rate transitions to see stats by style."),
            width,
        );
    }
    for (i, s) in styles.iter().take(8).enumerate() {
        let p = p + vec2(8., 15. + 52. * i as f32);
        medium(ui, p, crate::i18n::automix::label(&s.name), 13., c.primary, width - 112.);
        label(
            ui,
            p + vec2(0., 18.),
            &crate::i18n::format_tr!("Переходов · {}", "Transitions · {}", s.total),
            12.,
            c.muted,
            width - 112.,
        );
        votes(ui, p + vec2(width - 96., 9.), s.good, s.bad);
    }
}

fn track(app: &mut Mora, ui: &Ui, r: Rect, id: &str, rank: Option<(usize, usize)>, group: &str) {
    if !ui.is_rect_visible(r) {
        return;
    }
    let Some(t) = app.tracks.iter().find(|t| t.id == id) else {
        return;
    };
    let c = palette(ui.ctx());
    let resp = hit(
        ui,
        r,
        (group, id),
        if t.available {
            crate::i18n::tr("Слушать", "Play")
        } else {
            crate::i18n::tr("Нет доступа", "No access")
        },
    );
    let hover = motion::hover(&resp);
    ui.painter()
        .rect_filled(r, 10, c.tint(13).gamma_multiply(hover));
    let mut p = r.left_center() + vec2(8., 0.);
    let mut right = r.right() - 34.;
    if let Some((place, count)) = rank {
        label(ui, p, &place.to_string(), 12., c.muted, 20.);
        p.x += 28.;
        ui.painter().text(
            pos2(right - 8., p.y),
            Align2::RIGHT_CENTER,
            count.to_string(),
            FontId::proportional(12.),
            c.text,
        );
        right -= 40.;
    }
    app.cover(ui, t, p - vec2(0., 18.), 36.);
    p.x += 46.;
    medium(ui, p - vec2(0., 9.), &t.title, 13., c.primary, right - p.x);
    label(ui, p + vec2(0., 10.), &t.artist, 12., c.text, right - p.x);
    if t.available {
        symbol(
            ui,
            r.right_center() - vec2(16., 0.),
            icon::PLAY,
            15.,
            blend(c.text, c.accent, hover),
            true,
        );
        if resp.clicked() {
            app.player.start(vec![t.clone()], 0);
        }
    }
}

fn activity(ui: &Ui, p: Pos2, w: f32, s: &Statistics) {
    let c = palette(ui.ctx());
    let max = s
        .days
        .iter()
        .map(|d| d.ms.max(d.plays as i64))
        .max()
        .unwrap_or_default()
        .max(1) as f32;
    ui.painter().text(
        p + vec2(w, -26.),
        Align2::RIGHT_CENTER,
        crate::i18n::format_tr!("{} дн.", "{} d", s.days.len()),
        FontId::proportional(12.),
        c.muted,
    );
    let width = (w + 4.) / 30.;
    for (i, day) in s.days.iter().enumerate() {
        let v = day.ms.max(day.plays as i64) as f32 / max;
        let area = rect(p + vec2(i as f32 * width, 0.), width, 76.);
        let resp = ui.interact(area, ui.id().with(("day", i)), Sense::hover());
        let hover = motion::hover(&resp);
        let h = 76. * v.max(0.06);
        let opacity = (if v > 0. { 0.45 + 0.55 * v } else { 0.16 } + 0.22 * hover).min(1.);
        ui.painter().rect_filled(
            rect(area.left_bottom() - vec2(0., h), width - 4., h),
            4,
            c.accent.gamma_multiply(opacity),
        );
        resp.on_hover_text(crate::i18n::format_tr!("{} · {} просл. · {}", "{} · {} plays · {}",
                day.date,
                day.plays,
                total(day.ms)
            ));
    }
}

fn histogram(ui: &Ui, p: Pos2, w: f32, s: &Statistics) {
    let c = palette(ui.ctx());
    let max = *s.bpm.iter().max().unwrap();
    if max == 0 {
        note(
            ui,
            p,
            crate::i18n::tr("Запустите анализ треков, чтобы увидеть распределение темпа.", "Analyze your tracks to see the tempo distribution."),
            w,
        );
        return;
    }
    let width = (w + 6.) / 8.;
    let progress = motion::arrive(ui.ctx(), ui.id().with("bpm-bars"), 0., 0.38);
    for (i, (&name, &count)) in BPM_LABELS.iter().zip(s.bpm.iter()).enumerate() {
        let r = rect(p + vec2(i as f32 * width, 0.), width - 6., 120.);
        let h = 4. + (count as f32 / max as f32) * 76. * progress;
        let bar = rect(r.left_bottom() - vec2(0., h + 22.), r.width(), h);
        accent_fill(ui, bar, 5, 0.);
        ui.painter().text(
            bar.center_top() - vec2(0., 13.),
            Align2::CENTER_CENTER,
            count.to_string(),
            FontId::proportional(12.),
            c.text,
        );
        ui.painter().text(
            r.center_bottom() - vec2(0., 7.),
            Align2::CENTER_CENTER,
            name,
            FontId::proportional((width / 4.5).clamp(8., 10.)),
            c.muted,
        );
        ui.interact(r, ui.id().with(("bpm", i)), Sense::hover())
            .on_hover_text(format!("{name} BPM · {}", home::count_text(count)));
    }
}
