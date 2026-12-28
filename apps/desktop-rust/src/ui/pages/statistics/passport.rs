use super::*;

pub(super) fn show(app: &mut Mora, ui: &mut Ui, stats: &Statistics, choice: &mut Option<i32>) {
    let c = palette(ui.ctx());
    let pad = (ui.ctx().screen_rect().width() * 0.03).clamp(16., 30.) as i8;
    let bg = ui.painter().add(Shape::Noop);
    let response = Frame::NONE.inner_margin(pad + 1).show(ui, |ui| {
        let w = ui.available_width();
        let size = (ui.ctx().screen_rect().width() * 0.03).clamp(20., 30.);
        let caption = wrapped(
            ui,
            crate::i18n::tr("Как менялись ваши прослушивания и какие треки вы открыли.", "How your listening habits changed and which tracks you discovered."),
            FontId::proportional(14.),
            c.text,
            w - 54.,
            22.,
        );
        let r = row(ui, w, size * 1.15 + 6. + caption.size().y);
        glyph(
            ui,
            r.left_center() + vec2(20., 0.),
            icon::DISC,
            40.,
            c.accent,
        );
        bold(
            ui,
            r.min + vec2(54., size * 0.57),
            crate::i18n::tr("Музыкальный паспорт", "Music passport"),
            size,
            c.primary,
            w - 54.,
        );
        ui.painter()
            .galley(r.min + vec2(54., size * 1.15 + 6.), caption, c.text);
        if stats.months.iter().all(|(_, p)| p.ms == 0) && stats.forgotten.is_empty() {
            ui.add_space(16.);
            let text = crate::i18n::tr("Паспорт заполнится, когда появится история прослушиваний от 30 секунд.", "Your passport will fill in once you listen to tracks for at least 30 seconds.");
            let galley = wrapped(ui, text, FontId::proportional(14.), c.text, w, 22.);
            let p = row(ui, w, galley.size().y).min;
            ui.painter().galley(p, galley, c.text);
            return;
        }
        let period = timeline(ui, stats, choice);
        let title = choice.map_or_else(|| crate::i18n::tr("Последние 90 дней", "Last 90 days").to_owned(), month_name);
        let r = row(ui, w, 30.);
        bold(ui, r.left_center(), &title, 19., c.primary, w);
        let description = if period.ms > 0 {
            crate::i18n::format_tr!("{} · Треков {} · Открытий {}", "{} · Tracks {} · Discoveries {}",
                total(period.ms),
                period.unique,
                period.discoveries
            )
        } else {
            crate::i18n::tr("За этот период пока нет прослушиваний.", "No plays in this period yet.").to_owned()
        };
        let r = row(ui, w, 24.);
        label(ui, r.left_center(), &description, 14., c.text, w);
        if period.ms > 0 {
            shares(ui, period);
            let lists = [
                (crate::i18n::tr("Чаще всего звучали", "Most played"), &period.tracks),
                (crate::i18n::tr("Впервые в вашей истории", "First plays"), &period.new_tracks),
            ];
            if w >= 496. && !period.new_tracks.is_empty() {
                ui.spacing_mut().item_spacing.x = 16.;
                ui.columns(2, |cols| {
                    for (col, (title, ids)) in cols.iter_mut().zip(lists) {
                        track_list(app, col, title, ids);
                    }
                });
            } else {
                for (title, ids) in lists {
                    track_list(app, ui, title, ids);
                }
            }
        }
        track_list(app, ui, crate::i18n::tr("Давно не звучали", "Rediscover"), &stats.forgotten);
    });
    let r = response.response.rect;
    let mut path = vec![];
    let radius = c.radius.unwrap_or(20);
    epaint::tessellator::path::rounded_rectangle(&mut path, r, CornerRadius::same(radius).into());
    let mut mesh = Mesh::default();
    mesh.colored_vertex(r.center(), c.card);
    for p in &path {
        let d = (*p - r.min) / r.size();
        mesh.colored_vertex(
            *p,
            blend(c.card, c.accent, 0.14 * (1. - d.length() / 0.55).max(0.)),
        );
    }
    for i in 1..=path.len() as u32 {
        mesh.add_triangle(0, i, i % path.len() as u32 + 1);
    }
    ui.painter().set(bg, Shape::mesh(mesh));
    ui.painter()
        .rect_stroke(r, radius, Stroke::new(1_f32, c.line), StrokeKind::Inside);
    ui.add_space(22.);
}

fn month_name(key: i32) -> String {
    format!("{} {}", crate::i18n::label(MONTHS[(key % 12) as usize]), key / 12)
}

fn timeline<'a>(ui: &mut Ui, s: &'a Statistics, choice: &mut Option<i32>) -> &'a Period {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let max = s
        .months
        .iter()
        .map(|(_, m)| m.ms)
        .max()
        .unwrap_or_default()
        .max(1);
    let cols = if w >= 560. { 12 } else { 6 };
    let width = (w - 84.) / cols as f32;
    ui.add_space(20.);
    let r = row(ui, w, 54. * (12 / cols) as f32 - 4.);
    if !s.months.iter().any(|(m, _)| Some(*m) == *choice) {
        *choice = None;
    }
    let recent = rect(r.min, 80., r.height());
    if button(ui, recent, crate::i18n::tr("90 дней", "90 days"), None, *choice) {
        *choice = None;
    }
    ui.painter().text(
        recent.center(),
        Align2::CENTER_CENTER,
        crate::i18n::tr("90 дней", "90 days"),
        font("medium", 13.),
        c.primary,
    );
    for (i, (key, data)) in s.months.iter().enumerate() {
        let p = r.min + vec2(88. + (i % cols) as f32 * width, (i / cols) as f32 * 54.);
        let tile = rect(p, width - 4., 50.);
        let tip = format!("{} · {}", month_name(*key), total(data.ms));
        if button(ui, tile, &tip, Some(*key), *choice) {
            *choice = Some(*key);
        }
        let base = tile.center() + vec2(0., 2.);
        let h = 23. * (data.ms as f32 / max as f32);
        if h > 0. {
            ui.painter().rect_filled(
                rect(base - vec2(8., h.max(2.)), 16., h.max(2.)),
                3,
                c.accent,
            );
        }
        ui.painter().hline(
            base.x - 9. ..=base.x + 9.,
            base.y,
            Stroke::new(1_f32, c.line),
        );
        ui.painter().text(
            base + vec2(0., 11.),
            Align2::CENTER_CENTER,
            crate::i18n::label(SHORT[(key % 12) as usize]),
            FontId::proportional(11.),
            c.text,
        );
    }
    ui.add_space(16.);
    s.months
        .iter()
        .find(|(k, _)| Some(*k) == *choice)
        .map_or(&s.passport, |(_, p)| p)
}

fn button(ui: &Ui, r: Rect, tip: &str, month: Option<i32>, choice: Option<i32>) -> bool {
    let c = palette(ui.ctx());
    let resp = hit(ui, r, ("passport", month), tip);
    let active = motion::toggle(ui.ctx(), resp.id.with("active"), month == choice, 0.16);
    let bg = blend(c.control, c.hover, motion::hover(&resp));
    ui.painter().rect(
        r,
        9,
        bg,
        Stroke::new(1_f32, c.accent.gamma_multiply(active)),
        StrokeKind::Inside,
    );
    resp.clicked()
}

fn shares(ui: &mut Ui, p: &Period) {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let groups = [
        (crate::i18n::tr("Жанры", "Genres"), &p.genres),
        (crate::i18n::tr("Эпохи записей", "Release eras"), &p.decades),
        (crate::i18n::tr("Исполнители", "Artists"), &p.artists),
    ];
    let cols = if w >= 512. { 3 } else { 1 };
    let width = (w + 16.) / cols as f32 - 16.;
    for line in groups.chunks(cols) {
        ui.add_space(16.);
        let count = line
            .iter()
            .map(|(_, items)| items.len())
            .max()
            .unwrap_or(0)
            .max(1);
        let base = row(ui, w, 40. + 23. * count as f32).min;
        for (i, &(name, values)) in line.iter().enumerate() {
            let p0 = base + vec2((width + 16.) * i as f32, 0.);
            ui.painter()
                .hline(p0.x..=p0.x + width, p0.y, Stroke::new(1_f32, c.line));
            medium(ui, p0 + vec2(0., 21.), name, 14., c.primary, width);
            if values.is_empty() {
                label(ui, p0 + vec2(0., 48.), crate::i18n::tr("Нет данных", "No data"), 12., c.text, width);
            }
            for (j, (title, ms)) in values.iter().enumerate() {
                let pos = p0 + vec2(0., 48. + 23. * j as f32);
                let pct = (ms * 100 + p.ms / 2) / p.ms;
                let amount = if pct == 0 {
                    "<1%".into()
                } else {
                    format!("{pct}%")
                };
                label(ui, pos, title, 13., c.text, width - 50.);
                ui.painter().text(
                    pos + vec2(width, 0.),
                    Align2::RIGHT_CENTER,
                    amount,
                    font("medium", 13.),
                    c.primary,
                );
            }
        }
    }
}

fn track_list(app: &mut Mora, ui: &mut Ui, title: &str, ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let p = row(ui, w, 52. + 52. * ids.len() as f32).min + vec2(0., 16.);
    ui.painter()
        .hline(p.x..=p.x + w, p.y, Stroke::new(1_f32, c.line));
    medium(ui, p + vec2(0., 21.), title, 14., c.primary, w);
    let start = p + vec2(0., 36.);
    for (i, id) in ids.iter().enumerate() {
        track(
            app,
            ui,
            rect(start + vec2(0., 52. * i as f32), w, 52.),
            id,
            None,
            title,
        );
    }
}
