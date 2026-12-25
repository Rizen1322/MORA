use super::*;

const MORE: [Catalog; 4] = [
    Catalog::Yandex,
    Catalog::Subsonic,
    Catalog::Jamendo,
    Catalog::Audius,
];

impl Mora {
    pub(super) fn search_header(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let size = (w * 0.075).clamp(34., 54.);
        let title = row(ui, w, size * 1.11);
        display(
            ui,
            title.left_center() + vec2(0., 1.),
            "Поиск",
            size * 0.985,
            c.primary,
            w,
        );
        ui.add_space(24.);
        let more = match self.page {
            Page::Online(k) if MORE.contains(&k) => Some(k),
            _ => None,
        };
        let tabs = [
            ("Все", 51_f32, Page::Search, Scope::All),
            (
                "YouTube Music",
                126.,
                Page::Online(Catalog::Music),
                Scope::All,
            ),
            ("YouTube", 85., Page::Online(Catalog::YouTube), Scope::All),
            (
                "SoundCloud",
                107.,
                Page::Online(Catalog::SoundCloud),
                Scope::All,
            ),
            ("Моя музыка", 112., Page::Search, Scope::Local),
            ("По строке", 98., Page::Search, Scope::Lyrics),
            ("Spotify", 78., Page::Spotify, Scope::All),
            (
                more.map_or("Ещё", Catalog::name),
                match more {
                    Some(Catalog::Subsonic) => 208.,
                    Some(Catalog::Yandex) => 160.,
                    Some(_) => 110.,
                    None => 76.,
                },
                Page::Online(more.unwrap_or(Catalog::Yandex)),
                Scope::All,
            ),
        ];
        let mut next = vec2(9., 77.);
        let cells = tabs.map(|(name, width, page, scope)| {
            let width = width.min(w - 18.);
            if next.x + width > w - 9. {
                next.x = 9.;
                next.y += 48.;
            }
            let cell = (name, width, page, scope, next);
            next.x += width + 4.;
            cell
        });
        let area = row(ui, w, next.y + 53.);
        ui.painter().rect(
            area,
            16,
            c.panel,
            Stroke::new(1_f32, c.line),
            StrokeKind::Inside,
        );
        let field = rect(area.min + vec2(9., 9.), w - 18., 56.);
        ui.painter().rect(
            field,
            8,
            c.card,
            Stroke::new(1_f32, c.tint(41)),
            StrokeKind::Inside,
        );
        let mut input = field.shrink2(vec2(51., 18.));
        input.max.x = input.max.x.max(input.min.x + 8.);
        let hint = if self.shell.search.scope == Scope::Lyrics {
            "Введите строчку песни"
        } else {
            "Исполнитель, трек или ссылка"
        };
        let resp = ui.new_child(UiBuilder::new().max_rect(field)).put(
            input,
            TextEdit::singleline(&mut self.query)
                .id(Id::new("search-input"))
                .frame(false)
                .desired_width(input.width())
                .hint_text(RichText::new(hint).color(c.text))
                .font(FontId::proportional(16.))
                .char_limit(if self.page == Page::Online(Catalog::SoundCloud) {
                    500
                } else {
                    200
                })
                .margin(Margin::ZERO),
        );
        let button = hit(ui, rect(field.min, 49., 56.), "submit-search", "Найти");
        glyph(
            ui,
            field.left_center() + vec2(28., 0.),
            icon::MAGNIFYING_GLASS,
            22.,
            if button.hovered() { c.soft } else { c.text },
        );
        let clear = !self.query.is_empty()
            && icon_button(
                ui,
                field.right_center() - vec2(28., 0.),
                "Очистить запрос",
                icon::X,
                17.,
                false,
            )
            .clicked();
        if clear {
            self.query.clear();
        }
        let mount = !self.shell.search.mounted;
        if clear || mount || self.shell.focus_search {
            resp.request_focus();
            self.shell.focus_search = false;
            self.shell.search.mounted = true;
        }
        let focus = motion::toggle(ui.ctx(), resp.id.with("focus"), resp.has_focus(), 0.14);
        if focus > 0. {
            ui.painter().rect_stroke(
                field.expand(4.),
                12,
                Stroke::new(2_f32, c.soft.gamma_multiply(focus)),
                StrokeKind::Inside,
            );
        }
        let mut choice = None;
        for (i, (name, width, page, scope, offset)) in cells.into_iter().enumerate() {
            let r = rect(area.min + offset, width, 44.);
            let active = self.page == page && self.shell.search.scope == scope;
            let response = hit(ui, r, ("scope", i), "");
            let hover = motion::hover(&response);
            let selected = motion::toggle(ui.ctx(), response.id.with("selected"), active, 0.16);
            ui.painter().rect(
                r,
                8,
                c.card
                    .gamma_multiply(hover)
                    .lerp_to_gamma(c.control, selected),
                Stroke::new(1_f32, c.tint(41).gamma_multiply(selected)),
                StrokeKind::Inside,
            );
            let color = blend(c.text, c.primary, hover.max(selected));
            let menu = i == cells.len() - 1;
            let text_width = width - if menu { 36. } else { 16. };
            let text = ui
                .painter()
                .layout_no_wrap(name.into(), font("medium", 14.), color);
            let p = r.center()
                - vec2(
                    (text.size().x.min(text_width) + if menu { 18. } else { 0. }) * 0.5,
                    text.size().y * 0.5,
                );
            ui.painter().galley(p, text, color);
            if active {
                let x = motion::slide(
                    ui.ctx(),
                    Id::new(("scope-marker", offset.y as i32)),
                    offset.x + width * 0.5,
                    0.23,
                );
                ui.painter().rect_filled(
                    rect(area.min + vec2(x - 12., offset.y + 40.), 24., 2.),
                    2,
                    c.soft,
                );
            }
            if menu {
                glyph(
                    ui,
                    r.right_center() - vec2(17., 0.),
                    icon::CARET_DOWN,
                    14.,
                    color,
                );
                let id = response.id.with("more");
                if response.clicked() {
                    ui.memory_mut(|m| m.toggle_popup(id));
                }
                popup::popup_above_or_below_widget(
                    ui,
                    id,
                    &response,
                    AboveOrBelow::Below,
                    popup::PopupCloseBehavior::CloseOnClick,
                    |ui| {
                        lists::menu::show(ui, id, 218., |m| {
                            for kind in MORE {
                                if m.choice(kind.name(), Some(kind) == more) {
                                    choice = Some((Page::Online(kind), Scope::All));
                                    return Some(());
                                }
                            }
                            None
                        });
                    },
                );
            } else if response.clicked() && !active {
                choice = Some((page, scope));
            }
        }
        if let Some((page, scope)) = choice {
            if page == Page::Online(Catalog::Yandex) && self.store.accounts.yandex.is_none() {
                self.connect_yandex();
            } else {
                self.choose_scope(ui.ctx(), page, scope);
            }
            return;
        }
        let entered = resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
        let search = &mut self.shell.search;
        search.activate = false;
        if self.page == Page::Search
            && !resp.changed()
            && search.deadline.is_none()
            && search.rows > 0
        {
            if entered {
                search.cursor = search.cursor.clamp(1, search.rows);
                search.activate = true;
                resp.request_focus();
                return;
            }
            if !resp.has_focus() {
                search.cursor = 0;
            } else if ui.input(|i| i.key_pressed(Key::ArrowDown)) {
                search.cursor = (search.cursor + 1).min(search.rows);
            } else if ui.input(|i| i.key_pressed(Key::ArrowUp)) {
                search.cursor = search.cursor.saturating_sub(1);
            }
        }
        let submit = button.clicked() || entered;
        let now = ui.input(|i| i.time);
        if resp.changed() || clear {
            self.shell.search.cancel();
            if self.page != Page::Spotify {
                self.pending = None;
                self.sc_next = None;
                self.results.clear();
                self.online_playlists.clear();
                self.status.clear();
                self.yandex_likes = None;
            }
            if !self.query.trim().is_empty()
                && matches!(
                    self.page,
                    Page::Search
                        | Page::Online(Catalog::Music | Catalog::YouTube | Catalog::SoundCloud)
                )
            {
                self.shell.search.deadline = Some(now + 0.22);
            }
        }
        if submit || self.shell.search.deadline.is_some_and(|at| at <= now) {
            self.run_search(ui.ctx());
        } else if let Some(at) = self.shell.search.deadline {
            ui.ctx()
                .request_repaint_after(Duration::from_secs_f64(at - now));
        }
    }
}
