//! Both the side panel and Party display use the recording's own clock.
//! Cache wrapped row heights, then only lay out visible rows on playback ticks.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Default)]
pub(super) enum Variant {
    #[default]
    Original,
    Dual,
    Translation,
    Romanized,
}

impl Variant {
    fn title(self) -> &'static str {
        match self {
            Self::Original => crate::i18n::tr("Оригинал", "Original"),
            Self::Dual => crate::i18n::tr("Оригинал + перевод", "Original + translation"),
            Self::Translation => crate::i18n::tr("Перевод", "Translation"),
            Self::Romanized => crate::i18n::tr("Романизация", "Romanization"),
        }
    }

    pub(super) fn lines(self, data: &Sheet) -> (&[Line], &str) {
        match self {
            Self::Original | Self::Dual => (&data.lines, &data.plain),
            Self::Translation => (
                &data.translated_lines,
                data.translation.as_deref().unwrap_or_default(),
            ),
            Self::Romanized => (
                &data.romanized_lines,
                data.romanized.as_deref().unwrap_or_default(),
            ),
        }
    }
}

impl Lyrics {
    pub(super) fn variants(&mut self, ui: &mut Ui) {
        let Some(data) = &self.data else { return };
        let translated = data
            .translation
            .as_ref()
            .is_some_and(|s| !s.trim().is_empty());
        let romanized = data
            .romanized
            .as_ref()
            .is_some_and(|s| !s.trim().is_empty());
        if !translated && !romanized {
            return;
        }
        let old = self.variant;
        ComboBox::from_id_salt("lyric-variant")
            .width(188.)
            .selected_text(self.variant.title())
            .show_ui(ui, |ui| {
                let mut item = |v: Variant| {
                    ui.selectable_value(&mut self.variant, v, v.title());
                };
                item(Variant::Original);
                if translated {
                    if !data.lines.is_empty() {
                        item(Variant::Dual);
                    }
                    item(Variant::Translation);
                }
                if romanized {
                    item(Variant::Romanized);
                }
            });
        if old != self.variant {
            self.follow = true;
            self.centered = None;
        }
    }

    pub(super) fn stage(
        &mut self,
        ui: &mut Ui,
        pos: f32,
        duration: f32,
        playing: bool,
    ) -> Option<f32> {
        let colors = palette(ui.ctx());
        let party = self.party;
        let width = ui.ctx().screen_rect().width();
        let size = if party {
            (width * 0.03).clamp(26., 42.)
        } else if self.expand {
            28.
        } else {
            21.
        };
        let Some(data) = self.data.as_ref() else {
            let text = if self.pending.is_some() {
                crate::i18n::tr("Загружаем текст…", "Loading lyrics…")
            } else if self.note.is_empty() || self.note == crate::i18n::tr("Текст не найден", "Lyrics not found") {
                crate::i18n::tr("Текст для этого трека не найден.", "No lyrics found for this track.")
            } else {
                &self.note
            };
            ui.add_space(ui.available_height() * 0.32);
            ui.label(
                RichText::new(text)
                    .size(if party { 22. } else { 15. })
                    .color(colors.muted),
            );
            if self.pending.is_none() {
                ui.add_space(12.);
                let area = row(ui, ui.available_width().min(190.), 36.);
                let label = if self.online {
                    crate::i18n::tr("Поискать снова", "Search again")
                } else {
                    crate::i18n::tr("Найти в LRCLIB", "Search LRCLIB")
                };
                if solid_button(
                    ui,
                    area,
                    "lyrics-retry",
                    icon::ARROW_CLOCKWISE,
                    label,
                    false,
                    true,
                ) {
                    self.retry = true;
                    ui.ctx().request_repaint();
                }
            }
            return None;
        };
        let (lines, plain) = self.variant.lines(data);
        let id = Id::new(("lyric-lines", &self.key, self.variant, party, self.expand));
        let scroll = ScrollArea::vertical()
            .id_salt(id)
            .auto_shrink([false; 2])
            .scroll_bar_visibility(scroll_area::ScrollBarVisibility::AlwaysHidden);
        if lines.is_empty() {
            let size = if party {
                (width * 0.022).clamp(20., 30.)
            } else if self.expand {
                22.
            } else {
                15.
            };
            scroll.show(ui, |ui| {
                if party {
                    ui.add_space(ui.available_height() * 0.3);
                }
                ui.label(
                    RichText::new(plain)
                        .size(size)
                        .line_height(Some(size * 1.65))
                        .color(colors.text),
                );
            });
            return None;
        }
        let now = lyric_time(pos, self.offset);
        let animate = playing && !motion::reduced(ui.ctx());
        if animate {
            ui.ctx().request_repaint_after(Duration::from_millis(32));
        }
        let active = match self.variant {
            Variant::Original | Variant::Dual => data.active(now),
            _ => lines.partition_point(|line| line.t <= now).checked_sub(1),
        };
        let secondary = |i: usize| {
            if self.variant == Variant::Dual {
                lines[i]
                    .secondary(i, &data.translated_lines)
                    .filter(|l| !l.text.trim().is_empty())
            } else {
                None
            }
        };
        let gap = if party { 12. } else { 6. };
        let bounds = ui.available_rect_before_wrap();
        if !party
            && ui.rect_contains_pointer(bounds)
            && ui.input(|i| i.raw_scroll_delta.y != 0. || i.pointer.is_decidedly_dragging())
        {
            self.follow = false;
        }
        let mut seek = None;
        scroll.show_viewport(ui, |ui, viewport| {
            let start = ui.max_rect().min;
            let h = viewport.height();
            let w = (viewport.width() - 6.).max(1.);
            let key = id.with((
                w.to_bits(),
                h.to_bits(),
                size.to_bits(),
                ui.ctx().pixels_per_point().to_bits(),
            ));
            if self.rows.as_ref().is_none_or(|(old, _)| *old != key) {
                let mut top = if party { 24. + 0.3 * h } else { 8. };
                let mut y = Vec::with_capacity(lines.len() + 1);
                for (i, line) in lines.iter().enumerate() {
                    y.push(top);
                    let height = |l, sub| {
                        ui.painter()
                            .layout_job(job(l, sub, size, w, None, colors))
                            .size()
                            .y
                    };
                    top += 2. * gap + height(line, false);
                    if let Some(sub) = secondary(i) {
                        top += 4. + height(sub, true);
                    }
                }
                y.push(top);
                self.rows = Some((key, y));
                self.centered = None;
            }
            let (_, rows) = self.rows.as_ref().unwrap();
            ui.set_min_height(rows[lines.len()] + h * 0.62);
            if self.follow && self.centered != active {
                let y = active.map_or(0., |i| (rows[i] - 0.38 * h).max(0.));
                let animation = if motion::reduced(ui.ctx()) {
                    style::ScrollAnimation::none()
                } else {
                    style::ScrollAnimation::duration(0.32)
                };
                ui.scroll_to_rect_animation(
                    Rect::from_pos(start + vec2(0., y)),
                    Some(Align::TOP),
                    animation,
                );
                self.centered = active;
            }
            let first = rows
                .partition_point(|y| *y <= viewport.top())
                .saturating_sub(1);
            let end = rows
                .partition_point(|y| *y < viewport.bottom())
                .min(lines.len());
            for i in first..end {
                let line = &lines[i];
                let r = rect(start + vec2(0., rows[i]), w, rows[i + 1] - rows[i]);
                let response = ui
                    .interact(r, id.with(i), Sense::click())
                    .on_hover_cursor(CursorIcon::PointingHand);
                if response.clicked() {
                    seek = Some(
                        ((line.t - self.offset as f64 / 1000.) as f32).clamp(0., duration.max(0.)),
                    );
                    self.follow = true;
                    self.centered = None;
                }
                let selected = active == Some(i);
                let current = motion::toggle(ui.ctx(), response.id.with("now"), selected, 0.26);
                let past = active.is_some_and(|n| n > i);
                let dim = match (party, past) {
                    (true, true) => 0.28,
                    (true, false) => 0.42,
                    (false, true) => 0.40,
                    (false, false) => 0.55,
                };
                let opacity = lerp(dim..=1., current.max(motion::hover(&response) * 0.75));
                let mut painter = ui.painter().clone();
                if party {
                    let center = rows[i] + r.height() * 0.5;
                    let edge =
                        ((center - viewport.top()) / 32.).min((viewport.bottom() - center) / 48.);
                    painter.multiply_opacity(edge.clamp(0., 1.));
                }
                painter.multiply_opacity(opacity);
                let mut p = r.left_top() + vec2(if party { current * 6. } else { 0. }, gap);
                for (row, sub) in [(Some(line), false), (secondary(i), true)] {
                    let Some(row) = row else { continue };
                    let galley = painter.layout_job(job(
                        row,
                        sub,
                        size,
                        w,
                        selected.then_some((now, animate)),
                        colors,
                    ));
                    if selected && party {
                        painter.galley_with_override_text_color(
                            p + vec2(0., 1.5),
                            galley.clone(),
                            colors.soft.gamma_multiply(0.13),
                        );
                    }
                    let height = galley.size().y;
                    painter.galley(p, galley, colors.primary);
                    p.y += height + 4.;
                }
            }
        });
        seek
    }
}

fn job(
    line: &Line,
    sub: bool,
    size: f32,
    width: f32,
    active_time: Option<(f64, bool)>,
    colors: Palette,
) -> text::LayoutJob {
    let mut job = text::LayoutJob::default();
    job.wrap.max_width = width;
    let size = if sub { size * 0.64 } else { size };
    let family = if sub { "medium" } else { "display" };
    let mut append = |text, color| {
        let mut format = TextFormat::simple(font(family, size), color);
        format.line_height = Some(size * 1.34);
        format.extra_letter_spacing = -0.02 * size;
        job.append(text, 0., format);
    };
    let main = if sub { colors.text } else { colors.primary };
    if let Some((now, animate)) = active_time
        && !line.words.is_empty()
    {
        let fade = |a, b, start: f64| {
            if !animate {
                return b;
            }
            let t = ((now - start) as f32 / 0.12).clamp(0., 1.);
            blend(a, b, 1. - (1. - t).powi(3))
        };
        for word in &line.words {
            let color = if now < word.t {
                colors.muted
            } else if now < word.end {
                fade(colors.muted, colors.soft, word.t)
            } else {
                fade(colors.soft, main, word.end)
            };
            append(&word.text, color);
        }
    } else {
        append(
            if line.text.is_empty() {
                "♪"
            } else {
                &line.text
            },
            main,
        );
    }
    job
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_colours_are_time_based_and_follow_the_current_palette() {
        let c = Mode::Dark.palette(Color32::BLUE);
        let mut sheet = lyrics::parse("[00:00]1 2 3", "file").unwrap();
        sheet.prepare(3.);
        let timed = job(&sheet.lines[0], false, 24., 320., Some((1., true)), c);
        assert_eq!(timed.text, "1 2 3");
        let colours: Vec<_> = timed.sections.iter().map(|s| s.format.color).collect();
        assert_eq!(colours, [c.primary, c.soft, c.muted]);
    }

    #[test]
    fn switching_between_panel_and_party_remeasures_and_recenters_dual_lyrics() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut sheet = lyrics::parse("[00:00]A B\n[00:02]C D\n[00:04]E F", "file").unwrap();
        sheet.translation = Some("1 2\n3 4\n5 6".into());
        sheet.prepare(6.);
        let mut display = Lyrics {
            offset: 250,
            data: Some(sheet),
            follow: true,
            ..Default::default()
        };
        let draw = |display: &mut Lyrics, pos: f32, size: Vec2| {
            let input = RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, size)),
                ..Default::default()
            };
            let output = ctx.run(input, |ctx| {
                motion::configure(ctx, true);
                CentralPanel::default().show(ctx, |ui| {
                    display.variants(ui);
                    assert_eq!(display.stage(ui, pos, 6., false), None);
                });
            });
            assert!(
                !ctx.tessellate(output.shapes, output.pixels_per_point)
                    .is_empty()
            );
            let rows = &display.rows.as_ref().unwrap().1;
            assert_eq!(rows.len(), 4);
            assert!(rows.windows(2).all(|p| p[0] < p[1]));
            rows[1] - rows[0]
        };
        let initial = draw(&mut display, 1.749, vec2(360., 420.));
        assert_eq!(display.centered, Some(0));
        display.open_party();
        display.variant = Variant::Dual;
        assert!(draw(&mut display, 1.75, vec2(720., 500.)) > initial);
        assert_eq!(display.centered, Some(1));
        display.variant = Variant::Translation;
        draw(&mut display, 3.75, vec2(720., 500.));
        assert_eq!(display.centered, Some(2));
    }
}
