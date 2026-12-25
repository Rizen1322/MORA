use super::*;
use player::Edit;

fn queue_surface(ui: &Ui, panel: Rect, art: Color32) {
    let c = palette(ui.ctx());
    let radius = c.radius.unwrap_or(26);
    ui.painter().rect_filled(panel, radius, c.panel);
    let id = Id::new("queue-gradient");
    let texture = ui
        .data(|d| d.get_temp::<TextureHandle>(id))
        .unwrap_or_else(|| {
            let pixels = (0..64)
                .map(|row| Color32::from_white_alpha(255 - row * 4))
                .collect();
            let texture = ui.ctx().load_texture(
                "queue-gradient",
                ColorImage {
                    size: [1, 64],
                    pixels,
                },
                TextureOptions::LINEAR,
            );
            ui.data_mut(|d| d.insert_temp(id, texture.clone()));
            texture
        });
    let r = rect(panel.min, panel.width(), panel.height().min(320.));
    let tint = if c.dynamic {
        art
    } else {
        blend(art, rgb(0x1c4a34), 0.3)
    };
    Image::new(&texture)
        .tint(tint.gamma_multiply(0.16 * c.ambient as f32 / 100.))
        .corner_radius(radius)
        .paint_at(ui, r);
    ui.painter().rect_stroke(
        panel,
        radius,
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
}

struct QueueDrag(usize, String);

fn queue_label(ui: &mut Ui, text: &str) {
    let r = row(ui, ui.available_width(), 48.);
    medium(
        ui,
        r.min + vec2(10., 30.),
        text,
        11.,
        palette(ui.ctx()).muted,
        r.width() - 20.,
    );
}

fn key_move(i: usize, current: usize, len: usize, up: bool) -> Option<Edit> {
    let target = if up { i.checked_sub(1)? } else { i + 1 };
    (i > current && i < len && target > current && target < len).then_some(Edit::Move(i, target))
}

impl Mora {
    pub(in crate::ui) fn queue_panel(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let panel = ui.max_rect();
        if self.shell.full {
            // Block pointer events from reaching the player controls behind the overlay.
            ui.interact(panel, ui.id().with("queue-shield"), Sense::click());
            let bg = if c.light {
                c.panel
            } else {
                blend(rgb(0x06120d), self.shell.tint, 0.045)
            };
            ui.painter().add(
                Shadow {
                    offset: [0, 24],
                    blur: 64,
                    spread: 0,
                    color: Color32::from_black_alpha(115),
                }
                .as_shape(panel, 24),
            );
            ui.painter().rect(
                panel,
                24,
                bg.gamma_multiply(0.99),
                Stroke::new(1_f32, c.tint(30)),
                StrokeKind::Inside,
            );
        } else {
            queue_surface(ui, panel, self.shell.tint);
        }
        let current = self.player.index;
        let upcoming = self.player.queue.len().saturating_sub(current + 1);
        let editable = self.player.can_edit();
        ui.spacing_mut().item_spacing.y = 0.;
        let header = row(ui, panel.width(), 96.);
        self.queue_header(ui, header, upcoming, editable);
        let body = rect(
            header.left_bottom() + vec2(12., 0.),
            panel.width() - 34.,
            panel.height() - 100.,
        );
        let mut content = ui.new_child(UiBuilder::new().max_rect(body));
        content.set_clip_rect(body.intersect(ui.clip_rect()));
        ScrollArea::vertical()
            .id_salt("queue-items")
            .auto_shrink(false)
            .show(&mut content, |ui| {
                if self.player.current().is_none() {
                    self.queue_empty(ui);
                    return;
                }
                queue_label(ui, "Сейчас играет");
                let r = row(ui, ui.available_width(), 66.);
                if self.queue_item(ui, current, r, true, editable) {
                    return;
                }
                if let Some(session) = &self.player.local
                    && let Some(plan) = session.next_plan()
                {
                    let r = row(ui, ui.available_width(), 62.);
                    let p = r.min + vec2(34., 24.);
                    symbol(ui, p, icon::SPARKLE, 12., c.soft, true);
                    let prefix = if session.transitioning {
                        "Сейчас: "
                    } else {
                        ""
                    };
                    medium(
                        ui,
                        p + vec2(14., 0.),
                        &format!("{prefix}{}", discord::style(plan)),
                        12.,
                        c.soft,
                        r.width() - 56.,
                    );
                    let start = time(plan["bEntry"].as_f64().unwrap_or_default() as f32);
                    label(
                        ui,
                        p + vec2(14., 18.),
                        &format!("Вход следующего с {start}"),
                        11.,
                        c.text,
                        r.width() - 56.,
                    );
                }
                if upcoming > 0 {
                    queue_label(
                        ui,
                        if self.player.radio.is_some() {
                            "Дальше в «Моей волне»"
                        } else {
                            "Далее · очередь"
                        },
                    );
                    for (i, r) in visible_rows(ui, ui.available_width(), upcoming, 64.) {
                        if self.queue_item(ui, current + i + 1, r, false, editable) {
                            break;
                        }
                    }
                }
                ui.add_space(24.);
            });
    }

    fn queue_header(&mut self, ui: &mut Ui, r: Rect, n: usize, editable: bool) {
        let c = palette(ui.ctx());
        let title = rect(r.min + vec2(18., 18.), 126., 40.);
        let menu = hit(
            ui,
            title,
            "queue-actions",
            "Порядок, AutoMix и сохранение очереди",
        );
        bold(
            ui,
            title.left_center() + vec2(4., 0.),
            "Очередь",
            23.,
            c.primary,
            103.,
        );
        glyph(
            ui,
            title.right_center() - vec2(11., 0.),
            icon::CARET_DOWN,
            13.,
            c.muted,
        );
        let id = menu.id.with("popup");
        if menu.clicked() {
            ui.memory_mut(|m| m.toggle_popup(id));
        }
        popup::popup_above_or_below_widget(
            ui,
            id,
            &menu,
            AboveOrBelow::Below,
            popup::PopupCloseBehavior::CloseOnClickOutside,
            |ui| {
                self.queue_menu(ui);
                self.mix_menu(ui);
                if ui
                    .add_enabled(
                        !self.player.queue.is_empty(),
                        Button::new("Сохранить как плейлист"),
                    )
                    .clicked()
                {
                    self.lists.new_playlist(self.player.queue.clone());
                    ui.close_menu();
                }
                if self.player.index > 0 {
                    let mut selected = None;
                    ui.menu_button("Сыграно", |ui| {
                        ScrollArea::vertical().max_height(280.).show(ui, |ui| {
                            for (i, t) in self
                                .player
                                .queue
                                .iter()
                                .take(self.player.index)
                                .enumerate()
                                .rev()
                            {
                                if ui.button(format!("{} · {}", t.title, t.artist)).clicked() {
                                    selected = Some(i);
                                    ui.close_menu();
                                }
                            }
                        });
                    });
                    if let Some(i) = selected {
                        self.player.jump(i);
                    }
                }
            },
        );
        let subtitle = if n > 0 {
            format!("{} впереди", home::count_text(n))
        } else {
            "Всё, что звучит дальше".into()
        };
        label(
            ui,
            r.min + vec2(22., 68.),
            &subtitle,
            12.,
            c.muted,
            r.width() - 44.,
        );
        if icon_button(
            ui,
            r.right_top() + vec2(-35., 43.),
            "Закрыть очередь",
            icon::X,
            20.,
            false,
        )
        .clicked()
        {
            self.shell.queue = false;
        }
        if editable {
            if n > 0 {
                let area = rect(r.right_top() + vec2(-158., 26.), 100., 34.);
                let clear = hit(ui, area, "clear-queue", "Очистить очередь");
                ui.painter().rect_filled(
                    area,
                    17,
                    c.tint(14 + (motion::hover(&clear) * 14.) as u8),
                );
                glyph(
                    ui,
                    area.left_center() + vec2(16., 0.),
                    icon::TRASH,
                    16.,
                    c.text,
                );
                medium(
                    ui,
                    area.left_center() + vec2(32., 0.),
                    "Очистить",
                    12.,
                    c.text,
                    65.,
                );
                if clear.clicked() {
                    self.player.edit(Edit::Clear);
                }
            }
            if self.player.can_undo()
                && icon_button(
                    ui,
                    r.right_bottom() - vec2(35., 23.),
                    "Отменить последнее изменение",
                    icon::ARROW_COUNTER_CLOCKWISE,
                    17.,
                    false,
                )
                .clicked()
            {
                self.player.edit(Edit::Undo);
            }
        }
        ui.painter()
            .hline(r.x_range(), r.bottom() - 0.5, Stroke::new(1_f32, c.line));
    }

    fn queue_empty(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let r = row(ui, ui.available_width(), 224.);
        let p = r.center_top();
        glyph(ui, p + vec2(0., 64.), icon::SPARKLE, 28., c.muted);
        ui.painter().text(
            p + vec2(0., 107.),
            Align2::CENTER_CENTER,
            "Здесь будет продолжение",
            font("medium", 18.),
            c.primary,
        );
        for (i, line) in ["Включите альбом или добавьте", "треки из поиска."]
            .iter()
            .enumerate()
        {
            ui.painter().text(
                p + vec2(0., 140. + i as f32 * 22.),
                Align2::CENTER_CENTER,
                line,
                FontId::proportional(13.),
                c.text,
            );
        }
        let area = Rect::from_center_size(p + vec2(0., 211.), vec2(142., 34.));
        if ui
            .new_child(UiBuilder::new().max_rect(r))
            .put(area, Button::new("Найти музыку").corner_radius(17))
            .clicked()
        {
            self.shell.queue = false;
            self.navigate(Page::Search);
            self.shell.focus_search = true;
        }
    }

    fn queue_item(&mut self, ui: &mut Ui, i: usize, r: Rect, active: bool, editable: bool) -> bool {
        let Some(t) = self.player.queue.get(i) else {
            return false;
        };
        let c = palette(ui.ctx());
        let draggable = !active && editable;
        let queue_id = ui.id();
        let resp = ui
            .interact(
                r,
                queue_id.with(("queue-row", i, &t.id)),
                if draggable {
                    Sense::click_and_drag()
                } else {
                    Sense::click()
                },
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        let mut edit = None;
        let mut cmd = None;
        let mut row_ui = ui.new_child(UiBuilder::new().id_salt(resp.id).max_rect(r));
        let ui = &mut row_ui;
        let over = motion::toggle(
            ui.ctx(),
            resp.id.with("over"),
            resp.contains_pointer() || resp.has_focus(),
            0.14,
        );
        if draggable {
            if resp.drag_started() {
                resp.dnd_set_drag_payload(QueueDrag(i, t.id.clone()));
            }
            if resp.dragged() {
                ui.multiply_opacity(0.4);
            }
            if let Some(drag) = resp.dnd_hover_payload::<QueueDrag>()
                && drag.0 != i
            {
                ui.painter()
                    .hline(r.x_range(), r.top(), Stroke::new(2_f32, c.soft));
            }
            if let Some(drag) = resp.dnd_release_payload::<QueueDrag>()
                && self
                    .player
                    .queue
                    .get(drag.0)
                    .is_some_and(|song| song.id == drag.1)
            {
                edit = Some(Edit::Move(drag.0, i));
            }
            if resp.has_focus()
                && let Some(up) = self.queue_shortcut(ui.ctx())
            {
                edit = key_move(i, self.player.index, self.player.queue.len(), up);
                if let Some(Edit::Move(_, j)) = edit {
                    ui.memory_mut(|m| m.request_focus(queue_id.with(("queue-row", j, &t.id))));
                }
            }
        }
        let left = r.left_center();
        let marker = left + vec2(16., 0.);
        if active {
            ui.painter().rect(
                r,
                11,
                c.accent.gamma_multiply(0.12),
                Stroke::new(1_f32, c.soft.gamma_multiply(0.18)),
                StrokeKind::Inside,
            );
            equalizer(ui, marker, !self.player.paused);
        } else {
            ui.painter()
                .rect_filled(r, 11, c.tint(15).gamma_multiply(over));
            if draggable {
                glyph(ui, marker, icon::DOTS_SIX_VERTICAL, 16., c.muted);
                if resp.hovered() && ui.rect_contains_pointer(rect(r.min, 31., r.height())) {
                    ui.ctx().set_cursor_icon(CursorIcon::Grab);
                }
            }
        }
        self.cover(
            ui,
            t,
            left + vec2(if active { 33. } else { 32. }, -20.),
            40.,
        );
        let w = r.width() - 89. - if draggable { 36. } else { 0. };
        let p = left + vec2(if active { 81. } else { 80. }, 0.);
        medium(
            ui,
            p - vec2(0., 10.),
            &t.title,
            14.,
            if active { c.soft } else { c.primary },
            w,
        );
        label(ui, p + vec2(0., 11.), &t.artist, 12., c.text, w);
        if draggable && over > 0. {
            ui.scope(|ui| {
                ui.multiply_opacity(over);
                if icon_button(
                    ui,
                    r.right_center() - vec2(22., 0.),
                    "Убрать из очереди",
                    icon::X,
                    16.,
                    false,
                )
                .clicked()
                {
                    edit = Some(Edit::Remove(i));
                }
            });
        }
        resp.context_menu(|ui| cmd = controls::actions(ui, t, &self.player, Some(i)));
        let clicked = resp.clicked();
        if !t.reason.is_empty() {
            resp.on_hover_text(&t.reason);
        }
        if let Some(edit) = edit {
            self.player.edit(edit);
        } else if let Some(cmd) = cmd {
            self.apply_action(t.clone(), cmd);
        } else if clicked {
            self.player.jump(i);
        } else {
            return false;
        }
        true
    }
}

#[test]
fn keyboard_reordering_stays_within_the_upcoming_queue() {
    assert!(matches!(key_move(3, 1, 5, true), Some(Edit::Move(3, 2))));
    assert!(matches!(key_move(2, 1, 5, false), Some(Edit::Move(2, 3))));
    assert!(key_move(2, 1, 5, true).is_none());
    assert!(key_move(1, 1, 5, false).is_none());
    assert!(key_move(4, 1, 5, false).is_none());
}
