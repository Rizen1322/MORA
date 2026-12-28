use super::*;

enum Operation {
    Add { tracks: Vec<Track>, import: bool },
    Rename(Playlist),
    Delete(Playlist),
}

pub(super) struct Dialog {
    op: Operation,
    name: String,
    pick: bool,
    focus: bool,
    glass: appearance::glass::Glass,
    error: String,
}

impl Lists {
    pub fn new_playlist(&mut self, tracks: Vec<Track>) {
        self.dialog = Some(Dialog::add(tracks, false));
    }

    pub fn import_spotify(&mut self, tracks: Vec<Track>) {
        self.dialog = Some(Dialog::add(tracks, true));
    }

    pub(in crate::ui) fn copy_playlist(&mut self, name: String, tracks: Vec<Track>) {
        let mut dialog = Dialog::add(tracks, false);
        dialog.name = name;
        dialog.pick = false;
        self.dialog = Some(dialog);
    }

    pub(in crate::ui) fn rename_playlist(&mut self, list: &Playlist) {
        self.dialog = Some(Dialog::new(
            Operation::Rename(list.clone()),
            list.name.clone(),
        ));
    }

    pub(in crate::ui) fn delete_playlist(&mut self, list: &Playlist) {
        self.dialog = Some(Dialog::new(
            Operation::Delete(list.clone()),
            list.name.clone(),
        ));
    }
}

impl Dialog {
    fn new(op: Operation, name: String) -> Self {
        Self {
            op,
            name,
            pick: false,
            focus: true,
            glass: Default::default(),
            error: String::new(),
        }
    }

    fn add(tracks: Vec<Track>, import: bool) -> Self {
        let pick = !tracks.is_empty();
        let mut dialog = Self::new(Operation::Add { tracks, import }, String::new());
        dialog.pick = pick;
        dialog
    }

    fn submit(&self, db: &store::Store, target: Option<&Playlist>) -> anyhow::Result<String> {
        let name = self.name.trim();
        match &self.op {
            Operation::Add {
                tracks,
                import: true,
            } => db.import_spotify(target, name, tracks.clone()),
            Operation::Add {
                tracks,
                import: false,
            } => db.append_playlist(target, name, tracks),
            Operation::Rename(list) => {
                db.change_playlist(list, Change::Rename(name.to_owned()))?;
                Ok(list.id.clone())
            }
            Operation::Delete(list) => {
                db.change_playlist(list, Change::Delete)?;
                Ok(list.id.clone())
            }
        }
    }

    fn picker(&mut self, ui: &mut Ui, lists: &[Playlist]) -> Option<Playlist> {
        let c = palette(ui.ctx());
        let mut target = None;
        let height = (ui.ctx().screen_rect().height() - 194.).clamp(72., 320.);
        ScrollArea::vertical()
            .max_height(height)
            .auto_shrink([false, true])
            .show(ui, |ui| {
                let w = ui.available_width();
                let mut item = |list: Option<&Playlist>| {
                    let r = row(ui, w, 31.);
                    let response = hit(ui, r, list.map(|p| &p.id), list.map_or("", |p| &p.name));
                    let hover = motion::hover(&response);
                    ui.painter().rect_filled(r, 12, c.tint((hover * 16.) as u8));
                    let ink = blend(c.text, c.primary, hover);
                    if let Some(list) = list {
                        label(
                            ui,
                            r.left_center() + vec2(6., 0.),
                            &list.name,
                            14.,
                            ink,
                            w - 58.,
                        );
                        ui.painter().text(
                            r.right_center() - vec2(6., 0.),
                            Align2::RIGHT_CENTER,
                            list.count.to_string(),
                            FontId::proportional(12.),
                            c.muted,
                        );
                    } else {
                        glyph(
                            ui,
                            r.left_center() + vec2(16., 0.),
                            icon::MUSIC_NOTES_PLUS,
                            20.,
                            ink,
                        );
                        label(
                            ui,
                            r.left_center() + vec2(38., 0.),
                            crate::i18n::tr("Новый плейлист", "New playlist"),
                            14.,
                            ink,
                            w - 48.,
                        );
                    }
                    ui.add_space(4.);
                    response.clicked()
                };
                if item(None) {
                    self.pick = false;
                    self.error.clear();
                }
                for list in lists.iter().filter(|l| l.native) {
                    if item(Some(list)) {
                        target = Some(list.clone());
                    }
                }
            });
        target
    }
}

pub(in crate::ui) fn name_field(
    ui: &mut Ui,
    name: &mut String,
    focus: &mut bool,
    limit: usize,
    title: &str,
) -> bool {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let text = row(ui, w, 20.);
    medium(ui, text.left_center(), title, 13., c.text, w);
    ui.add_space(6.);
    let r = row(ui, w, 44.);
    let id = ui.id().with("name");
    if *focus && ui.is_visible() {
        ui.memory_mut(|m| m.request_focus(id));
        *focus = false;
    }
    let enter = ui.memory(|m| m.has_focus(id))
        && ui.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Enter));
    let input = r.shrink2(vec2(14., 7.));
    let edit = ui.new_child(UiBuilder::new().max_rect(input)).put(
        input,
        TextEdit::singleline(name)
            .id(id)
            .frame(false)
            .font(FontId::proportional(14.))
            .text_color(c.primary)
            .char_limit(limit)
            .desired_width(input.width()),
    );
    let focus = motion::toggle(ui.ctx(), id.with("focus"), edit.has_focus(), 0.16);
    ui.painter()
        .rect_stroke(r, 12, Stroke::new(1_f32, c.tint(42)), StrokeKind::Inside);
    if focus > 0. {
        ui.painter().rect_stroke(
            r.expand(6.),
            18,
            Stroke::new(2_f32, c.soft.gamma_multiply(focus)),
            StrokeKind::Inside,
        );
        ui.painter().rect_stroke(
            r,
            12,
            Stroke::new(1_f32, c.soft.gamma_multiply(focus)),
            StrokeKind::Inside,
        );
    }
    enter && !name.trim().is_empty()
}

pub(in crate::ui) fn top_wash(ui: &Ui, width: f32) {
    let c = palette(ui.ctx());
    let radius = c.radius.unwrap_or(24);
    let r = rect(ui.cursor().min - Vec2::splat(25.), width + 50., 139.);
    let corners = CornerRadius {
        nw: radius,
        ne: radius,
        sw: 0,
        se: 0,
    };
    let mut path = vec![];
    epaint::tessellator::path::rounded_rectangle(&mut path, r, corners.into());
    let mut mesh = Mesh::default();
    let color = |y: f32| {
        c.accent
            .gamma_multiply(0.10 * (r.bottom() - y) / r.height())
    };
    mesh.colored_vertex(r.center(), color(r.center().y));
    for point in &path {
        mesh.colored_vertex(*point, color(point.y));
    }
    for i in 1..=path.len() as u32 {
        mesh.add_triangle(0, i, 1 + i % path.len() as u32);
    }
    ui.painter().add(Shape::mesh(mesh));
}

pub(in crate::ui) fn modal(ctx: &Context, id: Id) -> Modal {
    let c = palette(ctx);
    let radius = c.radius.unwrap_or(24);
    let progress = motion::arrive(ctx, id.with("show"), 0., 0.26);
    let area = Modal::default_area(id)
        .fade_in(false)
        .anchor(Align2::CENTER_CENTER, vec2(0., 12. * (1. - progress)));
    let frame = Frame::NONE
        .inner_margin(25)
        .fill(c.card)
        .corner_radius(radius)
        .stroke(Stroke::new(1_f32, c.tint(38)))
        .shadow(epaint::Shadow {
            offset: [0, 24],
            blur: 64,
            spread: 0,
            color: Color32::from_black_alpha(125),
        });
    Modal::new(id)
        .area(area)
        .frame(frame)
        .backdrop_color(if c.light {
            Color32::from_rgba_unmultiplied(16, 32, 24, 97)
        } else {
            Color32::from_rgba_unmultiplied(6, 7, 9, 184)
        })
}

impl Mora {
    pub(crate) fn playlist_dialog(&mut self, ctx: &Context) {
        self.version_picker(ctx);
        self.poll_playlist_backup();
        self.phrase_editor(ctx);
        self.mix_dialog(ctx);
        let Some(dialog) = &mut self.lists.dialog else {
            return;
        };
        let pick = dialog.pick;
        let delete = matches!(&dialog.op, Operation::Delete(_));
        let (title, ok) = match &dialog.op {
            Operation::Delete(_) => (crate::i18n::tr("Удалить плейлист?", "Delete playlist?"), crate::i18n::tr("Удалить", "Delete")),
            Operation::Rename(_) => (crate::i18n::tr("Переименовать плейлист", "Rename playlist"), crate::i18n::tr("Сохранить", "Save")),
            Operation::Add { .. } if pick => (crate::i18n::tr("Добавить в плейлист", "Add to playlist"), ""),
            Operation::Add { .. } => (crate::i18n::tr("Новый плейлист", "New playlist"), crate::i18n::tr("Создать", "Create")),
        };
        let id = Id::new(("playlist-dialog", title));
        // A separate foreground layer would paint the blur over the modal.
        if dialog.glass.prepare(ctx, id, 10) {
            return;
        }
        let c = palette(ctx);
        let mut cancel = false;
        let mut submit = false;
        let mut target = None;
        let response = modal(ctx, id).show(ctx, |ui| {
            let w = (ctx.screen_rect().width() - 84.).clamp(244., 408.);
            ui.set_width(w);
            ui.spacing_mut().item_spacing.y = 0.;
            top_wash(ui, w);
            let heading = row(ui, w, 31.);
            display(ui, heading.left_center(), title, 21., c.primary, w);
            ui.add_space(16.);
            if pick {
                target = dialog.picker(ui, &self.shell.playlists);
                submit = target.is_some();
            } else if delete {
                ui.label(
                    RichText::new(crate::i18n::format_tr!("Плейлист «{}» будет удалён. Треки останутся в медиатеке.", "“{}” will be deleted. Tracks will stay in your library.",
                        dialog.name
                    ))
                    .color(c.text)
                    .line_height(Some(21.)),
                );
            } else {
                submit = name_field(ui, &mut dialog.name, &mut dialog.focus, 120, crate::i18n::tr("Название", "Title"));
            }
            if !dialog.error.is_empty() {
                ui.add_space(8.);
                ui.colored_label(rgb(0xfa887a), &dialog.error);
            }
            ui.add_space(16.);
            let actions = row(ui, w, 42.);
            let offset = if pick {
                0.
            } else if ok == crate::i18n::tr("Сохранить", "Save") {
                134.
            } else {
                110.
            };
            let cancel_w = if pick { 104. } else { 98. };
            let back = rect(
                actions.right_top() - vec2(offset + cancel_w, 0.),
                cancel_w,
                42.,
            );
            cancel = solid_button(
                ui,
                back,
                "cancel-list",
                "",
                if pick {
                    crate::i18n::tr("Закрыть", "Close")
                } else {
                    crate::i18n::tr("Отмена", "Cancel")
                },
                false,
                true,
            );
            if pick {
                return;
            }
            let button = rect(
                actions.right_top() - vec2(offset - 10., 0.),
                offset - 10.,
                42.,
            );
            if delete {
                let resp = hit(ui, button, "delete-list", "");
                let fill = blend(rgb(0xf37f7f), rgb(0xff9a93), motion::hover(&resp));
                ui.painter().rect_filled(button, 21, fill);
                ui.painter().text(
                    button.center(),
                    Align2::CENTER_CENTER,
                    ok,
                    font("bold", 14.),
                    rgb(0x270703),
                );
                submit = resp.clicked();
            } else if dialog.name.trim().is_empty() {
                ui.painter()
                    .rect_filled(button, 21, c.accent.gamma_multiply(0.45));
                ui.painter().text(
                    button.center(),
                    Align2::CENTER_CENTER,
                    ok,
                    font("bold", 14.),
                    c.on_accent,
                );
                if ui.rect_contains_pointer(button) && ui.input(|i| i.pointer.any_released()) {
                    dialog.focus = true;
                    ui.ctx().request_repaint();
                }
            } else {
                submit |= solid_button(ui, button, "submit-list", "", ok, true, true);
            }
        });
        if response.should_close() || cancel {
            self.lists.dialog = None;
        } else if submit {
            match dialog.submit(&self.store, target.as_ref()) {
                Ok(id) => {
                    self.lists.dialog = None;
                    self.open_list(&id);
                }
                Err(e) => dialog.error = e.to_string(),
            }
        }
    }
}
