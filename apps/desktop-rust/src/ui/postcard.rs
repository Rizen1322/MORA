mod preview;
mod render;
use super::*;
use crate::library::Source;
use std::sync::Arc;

const CLIP: f32 = 15.;
const PAPERS: [(&str, u32, u32, u32); 3] = [
    ("Бумага", 0xf9edd4, 0x412925, 0xaf3b20),
    ("Ночь", 0x222641, 0xf5f2ff, 0xb6baff),
    ("Роза", 0xffc0ca, 0x441833, 0x9c1746),
];

#[derive(Clone)]
struct Card {
    track: Track,
    art: Option<Arc<ColorImage>>,
    paper: usize,
    start: f32,
    quote: String,
    message: String,
}

impl Card {
    fn new(track: Track, position: f32) -> Self {
        let start = position.floor().clamp(0., (track.duration - CLIP).max(0.));
        Self {
            track,
            start,
            art: None,
            paper: 0,
            quote: String::new(),
            message: String::new(),
        }
    }
    fn range(&self) -> String {
        let end = if self.track.duration > 0. {
            self.track.duration.min(self.start + CLIP)
        } else {
            CLIP
        };
        format!("{} – {}", time(self.start), time(end))
    }
}

type Lines = Vec<(String, Option<f32>)>;

pub(super) struct Postcard {
    card: Card,
    preview: Option<preview::Preview>,
    texture: Option<(Id, TextureHandle)>,
    lines: Option<Lines>,
    loading: Option<mpsc::Receiver<Lines>>,
    saving: Option<mpsc::Receiver<Result<bool, String>>>,
    notice: String,
}

impl Mora {
    pub(in crate::ui) fn open_postcard(&mut self) {
        if let Some(track) = self.player.current().cloned() {
            self.open_track_postcard(&track);
        }
    }
    pub(in crate::ui) fn open_track_postcard(&mut self, track: &Track) {
        let position = if self.player.current().is_some_and(|t| t.id == track.id) {
            self.player.pos
        } else {
            0.
        };
        self.shell.postcard = Some(Postcard {
            card: Card::new(track.clone(), position),
            preview: None,
            texture: None,
            lines: None,
            loading: None,
            saving: None,
            notice: String::new(),
        });
    }
    pub(crate) fn postcard_panel(&mut self, ctx: &Context) {
        let Some(mut editor) = self.shell.postcard.take() else {
            return;
        };
        editor.poll_preview(&mut self.player);
        editor.poll();
        let c = palette(ctx);
        let mut close = false;
        let response = lists::dialog::modal(ctx, Id::new("music-postcard")).show(ctx, |ui| {
            let width = (ctx.screen_rect().width() - 84.).clamp(258., 684.);
            ui.set_width(width);
            ui.spacing_mut().item_spacing.y = 0.;
            lists::dialog::top_wash(ui, width);
            let heading = row(ui, width, 31.);
            display(
                ui,
                heading.left_center(),
                crate::i18n::tr("Музыкальная открытка", "Music postcard"),
                21_f32.min(width / 15.),
                c.primary,
                width,
            );
            ui.add_space(16.);
            let stacked = ctx.screen_rect().width() <= 680.;
            let col = if stacked { width } else { (width - 26.) * 0.5 };
            let pending = editor.artwork(ctx);
            ScrollArea::vertical()
                .id_salt("postcard-editor")
                .max_height((ctx.screen_rect().height() - 190.).max(95.))
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    let p = ui.cursor().min;
                    let image = editor.paper(ctx, col.min(340.));
                    let x = if stacked { (width - image.x) * 0.5 } else { 0. };
                    let texture = &editor.texture.as_ref().unwrap().1;
                    Image::new(texture)
                        .corner_radius(6)
                        .paint_at(ui, Rect::from_min_size(p + vec2(x, 0.), image));
                    let fields = if stacked {
                        vec2(0., image.y + 16.)
                    } else {
                        vec2(col + 26., 0.)
                    };
                    let mut form = ui.new_child(UiBuilder::new().max_rect(rect(
                        p + fields,
                        col,
                        f32::INFINITY,
                    )));
                    editor.fields(&mut form, &self.store, &mut self.player);
                    row(ui, width, image.y.max(fields.y + form.min_rect().height()));
                });
            ui.add_space(16.);
            let actions = row(ui, width, 42.);
            let saving = editor.saving.is_some();
            close = solid_button(
                ui,
                rect(actions.right_top() - vec2(257., 0.), 104., 42.),
                "close-postcard",
                "",
                crate::i18n::tr("Закрыть", "Close"),
                false,
                !saving,
            );
            let save = rect(actions.right_top() - vec2(143., 0.), 143., 42.);
            if solid_button(
                ui,
                save,
                "save-postcard",
                icon::DOWNLOAD_SIMPLE,
                if saving {
                    crate::i18n::tr("Сохраняю…", "Saving…")
                } else if pending {
                    crate::i18n::tr("Загрузка…", "Loading…")
                } else {
                    crate::i18n::tr("Сохранить", "Save")
                },
                true,
                !saving && !pending,
            ) {
                editor.stop(&mut self.player);
                editor.save(ctx);
            }
        });
        if (close || response.should_close()) && editor.saving.is_none() {
            editor.stop(&mut self.player);
        } else {
            self.shell.postcard = Some(editor);
        }
    }
}

impl Postcard {
    fn artwork(&mut self, ctx: &Context) -> bool {
        if self.card.art.is_some() {
            return false;
        }
        let Some(uri) = self.card.track.cover.as_deref() else {
            return false;
        };
        if let Some((id, image)) =
            ctx.data(|d| d.get_temp::<(Id, Arc<ColorImage>)>(Id::new("postcard-cover")))
            && id == Id::new(uri)
        {
            self.card.art = Some(image);
            return false;
        }
        // The editor never hands a remote URL to an image loader.
        let local = if let Some(path) = uri.strip_prefix("file://")
            && !path.starts_with("\\\\")
            && !path.starts_with("//")
        {
            uri.to_owned()
        } else if uri.starts_with("subsonic:")
            && ctx.data(|d| d.get_temp::<bool>(Id::new(uri))) == Some(true)
        {
            format!("bytes://subsonic-{:x}", Id::new(uri).value())
        } else {
            return false;
        };
        match ctx.try_load_image(&local, Default::default()) {
            Ok(load::ImagePoll::Ready { image }) => self.card.art = Some(image),
            Ok(load::ImagePoll::Pending { .. }) => return true,
            _ => {}
        }
        false
    }

    fn paper(&mut self, ctx: &Context, width: f32) -> Vec2 {
        let card = &self.card;
        let id = Id::new((
            card.paper,
            card.range(),
            &card.quote,
            &card.message,
            card.art.is_some(),
        ));
        if self.texture.as_ref().is_none_or(|(key, _)| *key != id) {
            let bitmap = card.render(render::fonts(ctx), 329, 1);
            let size = [bitmap.width() as usize, bitmap.height() as usize];
            let texture = ctx.load_texture(
                "music-postcard",
                ColorImage::from_rgb(size, bitmap.as_raw()),
                TextureOptions::LINEAR,
            );
            self.texture = Some((id, texture));
        }
        let size = self.texture.as_ref().unwrap().1.size_vec2();
        size * (width / size.x)
    }

    fn fields(&mut self, ui: &mut Ui, store: &store::Store, player: &mut Playback) {
        let w = ui.available_width();
        let c = palette(ui.ctx());
        let styles = row(ui, w, 32.);
        label(
            ui,
            styles.left_center(),
            crate::i18n::tr("Оформление", "Appearance"),
            14.,
            c.primary,
            w - 120.,
        );
        for (i, &(name, background, ink, _)) in PAPERS.iter().enumerate() {
            let p = styles.right_center() - vec2(16. + 40. * (2 - i) as f32, 0.);
            let resp = hit(
                ui,
                Rect::from_center_size(p, Vec2::splat(34.)),
                ("paper", i),
                crate::i18n::label(name),
            );
            if resp.clicked() {
                self.card.paper = i;
            }
            let radius = 16. + motion::hover(&resp) - motion::press(&resp);
            ui.painter()
                .circle(p, radius, rgb(background), Stroke::new(1_f32, c.tint(42)));
            if i == self.card.paper {
                ui.painter()
                    .circle_stroke(p, 19., Stroke::new(2_f32, c.accent));
                glyph(ui, p, icon::CHECK, 18., rgb(ink));
            }
        }
        ui.add_space(16.);
        let playback = row(ui, w, 42.);
        let playing = self.preview.is_some();
        let local = matches!(self.card.track.source, Source::File(_));
        let available = local && (player.paused || player.local.is_some());
        if solid_button(
            ui,
            rect(playback.min, 144., 42.),
            "postcard-preview",
            if playing { icon::STOP } else { icon::PLAY },
            if playing {
                crate::i18n::tr("Стоп", "Stop")
            } else {
                crate::i18n::tr("Послушать", "Listen")
            },
            false,
            available,
        ) {
            self.listen(ui.ctx(), player);
        }
        ui.painter().text(
            playback.right_center(),
            Align2::RIGHT_CENTER,
            self.card.range(),
            FontId::proportional(14.),
            c.primary,
        );
        let slider = row(ui, w, 32.);
        let max = (self.card.track.duration - CLIP).max(0.);
        let response = ui.interact(slider, ui.id().with("clip"), Sense::click_and_drag());
        let span = slider.x_range().shrink(8.);
        if max > 0.
            && let Some(p) = response.interact_pointer_pos()
        {
            let start = (remap_clamp(p.x, span.min..=span.max, 0.0..=max) * 10.).round() * 0.1;
            if start != self.card.start {
                self.stop(player);
                self.card.start = start.min(max);
            }
        }
        let pos = lerp(span.min..=span.max, self.card.start / max.max(0.001));
        let y = slider.center().y;
        let line = rect(pos2(slider.left(), y - 4.), w, 8.);
        ui.painter().rect(
            line,
            4,
            c.tint(37),
            Stroke::new(1_f32, c.tint(96)),
            StrokeKind::Inside,
        );
        ui.painter()
            .rect_filled(rect(line.min, pos - slider.left(), 8.), 4, c.accent);
        ui.painter().circle_filled(pos2(pos, y), 7.5, c.accent);
        ui.add_space(9.);
        let caption = row(ui, w, 22.);
        label(
            ui,
            caption.left_center(),
            crate::i18n::tr("Строка", "Line"),
            14.,
            c.primary,
            w - 135.,
        );
        if self.lines.is_none() {
            let action = hit(
                ui,
                rect(caption.right_top() - vec2(132., 0.), 132., 22.),
                "choose-line",
                crate::i18n::tr("Локальный текст песни", "Local lyrics"),
            );
            ui.painter().text(
                caption.right_center(),
                Align2::RIGHT_CENTER,
                if self.loading.is_some() {
                    "…"
                } else {
                    crate::i18n::tr("Выбрать из текста", "Choose from lyrics")
                },
                FontId::proportional(13.),
                blend(c.accent, c.soft, motion::hover(&action)),
            );
            if action.clicked() && self.loading.is_none() {
                self.read_lines(ui.ctx(), store);
            }
        }
        if let Some(lines) = &self.lines {
            if lines.is_empty() {
                ui.small(crate::i18n::tr("Текст недоступен. Впишите строку сами.", "Lyrics unavailable. Type a line yourself."));
            } else {
                let mut selected = None;
                ComboBox::from_id_salt("postcard-line")
                    .width(w)
                    .selected_text(crate::i18n::tr("Выбрать строку", "Choose a line"))
                    .show_ui(ui, |ui| {
                        for (i, (text, at)) in lines.iter().enumerate() {
                            let title = at
                                .map_or_else(|| text.clone(), |t| format!("{} · {text}", time(t)));
                            if ui.selectable_label(false, title).clicked() {
                                selected = Some(i);
                            }
                        }
                    });
                if let Some(i) = selected {
                    self.card.quote = lines[i].0.chars().take(120).collect();
                    if let Some(start) = lines[i].1 {
                        self.stop(player);
                        self.card.start = start.clamp(0., max);
                    }
                }
            }
        }
        ui.add_space(8.);
        field(ui, &mut self.card.quote, false);
        ui.add_space(16.);
        let caption = row(ui, w, 21.);
        label(ui, caption.left_center(), crate::i18n::tr("Послание", "Message"), 14., c.primary, w);
        ui.add_space(8.);
        field(ui, &mut self.card.message, true);
        ui.add_space(15.);
        let footer = row(ui, w, 20.);
        label(
            ui,
            footer.left_center(),
            if local {
                crate::i18n::tr("PNG без звука. Фрагмент можно послушать здесь.", "PNG has no audio. You can listen to the clip here.")
            } else {
                crate::i18n::tr("PNG без звука. Прослушивание доступно для файлов.", "PNG has no audio. Previews are available for local files.")
            },
            11.5,
            c.text,
            w,
        );
        if !self.notice.is_empty() {
            ui.label(&self.notice);
        }
    }

    fn read_lines(&mut self, ctx: &Context, store: &store::Store) {
        let t = self.card.track.clone();
        let key = crate::lyrics::key(&t);
        let edit = store.lyric_edit(&key).ok().flatten();
        let cache = store.lyric_cache(&key).ok().flatten();
        let offset = store.lyric_offset(&key).unwrap_or_default() as f32 / 1000.;
        let dir = store.dir.clone();
        let (tx, rx) = mpsc::channel();
        self.loading = Some(rx);
        let ctx = ctx.clone();
        tokio::task::spawn_blocking(move || {
            let mut lines = Vec::new();
            if let Some(sheet) = crate::lyrics::local(&t, dir.as_deref(), edit, cache) {
                if sheet.lines.is_empty() {
                    lines.extend(sheet.plain.lines().map(|s| (s.to_owned(), None)));
                } else {
                    lines.extend(
                        sheet
                            .lines
                            .into_iter()
                            .map(|l| (l.text, Some(l.t as f32 - offset))),
                    );
                }
                lines.retain(|(text, _)| !text.trim().is_empty());
            }
            let _ = tx.send(lines);
            ctx.request_repaint();
        });
    }

    fn poll(&mut self) {
        if let Some(rx) = &self.loading {
            match rx.try_recv() {
                Err(mpsc::TryRecvError::Empty) => {}
                result => {
                    self.lines = Some(result.unwrap_or_default());
                    self.loading = None;
                }
            }
        }
        if let Some(rx) = &self.saving {
            match rx.try_recv() {
                Err(mpsc::TryRecvError::Empty) => {}
                result => {
                    self.notice = match result {
                        Ok(Ok(true)) => crate::i18n::tr("Открытка сохранена.", "Postcard saved.").into(),
                        Ok(Ok(false)) => String::new(),
                        Ok(Err(message)) => message,
                        _ => crate::i18n::tr("Не удалось сохранить открытку.", "Could not save postcard.").into(),
                    };
                    self.saving = None;
                }
            }
        }
    }

    fn save(&mut self, ctx: &Context) {
        let (tx, rx) = mpsc::channel();
        self.saving = Some(rx);
        self.notice.clear();
        let card = self.card.clone();
        let defs = render::fonts(ctx);
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let title = card
                .track
                .title
                .replace(['<', '>', ':', '"', '/', '\\', '|', '?', '*'], "_")
                .chars()
                .take(80)
                .collect::<String>();
            let path = rfd::AsyncFileDialog::new()
                .set_title(crate::i18n::tr("Сохранить открытку", "Save postcard"))
                .set_file_name(format!("MORA - {title}.png"))
                .add_filter("PNG", &["png"])
                .save_file()
                .await;
            let result = if let Some(file) = path {
                tokio::task::spawn_blocking(move || {
                    card.png(defs)
                        .save_with_format(file.path(), ::image::ImageFormat::Png)
                })
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r.map(|_| true).map_err(|e| e.to_string()))
            } else {
                Ok(false)
            };
            let _ = tx.send(result);
            ctx.request_repaint();
        });
    }
}

fn field(ui: &mut Ui, text: &mut String, note: bool) {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), if note { 85. } else { 43. });
    let edit = if note {
        TextEdit::multiline(text)
            .desired_rows(3)
            .char_limit(220)
            .hint_text(crate::i18n::tr("Слушаю и думаю о тебе…", "Listening and thinking of you…"))
    } else {
        TextEdit::singleline(text)
            .char_limit(120)
            .hint_text(crate::i18n::tr("Любимая строчка", "Favorite line"))
    };
    let mut child = ui.new_child(UiBuilder::new().max_rect(r));
    child.shrink_clip_rect(r.shrink(1.));
    let edit = edit
        .frame(false)
        .font(FontId::proportional(14.))
        .margin(Margin::same(10))
        .desired_width(r.width() - 20.);
    let resp = if note {
        ScrollArea::vertical()
            .id_salt("message-text")
            .max_height(r.height())
            .auto_shrink(false)
            .show(&mut child, |ui| ui.add(edit))
            .inner
    } else {
        child.put(r, edit)
    };
    if resp.changed() {
        ui.ctx().request_repaint();
    }
    ui.painter().rect_stroke(
        r,
        10,
        Stroke::new(
            1_f32,
            if resp.has_focus() {
                c.accent
            } else {
                c.tint(43)
            },
        ),
        StrokeKind::Inside,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    fn track() -> Track {
        let mut track = Track::new(
            "fixture".into(),
            Source::File("fixture.wav".into()),
            "Тестовый трек".into(),
        );
        track.artist = "Исполнитель".into();
        track.duration = 93.;
        track
    }

    fn definitions() -> FontDefinitions {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut result = None;
        let _ = ctx.run(RawInput::default(), |ctx| result = Some(render::fonts(ctx)));
        result.unwrap()
    }

    #[test]
    fn png_is_opaque_and_contains_the_cover_artist_quote_and_message() {
        let mut card = Card::new(track(), 90.);
        assert_eq!(card.range(), "1:18 – 1:33");
        card.quote = "Синтетическая строка".into();
        card.message = "Тестовая подпись".into();
        let cover = rgb(0x20b2b4);
        card.art = Some(Arc::new(ColorImage::new([2, 4], cover)));
        let canvas = card.png(definitions());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("card.png");
        canvas
            .save_with_format(&path, ::image::ImageFormat::Png)
            .unwrap();
        let png = ::image::open(&path).unwrap();
        assert_eq!(png.color(), ::image::ColorType::Rgb8);
        let image = png.to_rgb8();
        assert_eq!(image.dimensions(), (864, 1080));
        assert_eq!(image[(0, 0)].0, [65, 41, 37]);
        assert_eq!(image[(432, 380)].0, [32, 178, 180]);
        // Text bands follow the sleeve in print order.
        for (start, end) in [(686, 754), (755, 815), (832, 894), (905, 985)] {
            assert!(
                (start..end).any(|y| (180..684).any(|x| image[(x, y)][0] < 190)),
                "Missing text near {start}"
            );
        }
    }

    #[test]
    fn all_papers_support_missing_artwork_and_long_multiline_text() {
        let mut t = track();
        t.duration = 7.;
        t.title = "Я".repeat(160);
        let mut card = Card::new(t, 9.);
        assert_eq!(card.range(), "0:00 – 0:07");
        card.message = "Длинная подпись\n".repeat(10);
        let defs = definitions();
        for (i, &(_, paper, _, _)) in PAPERS.iter().enumerate() {
            card.paper = i;
            let image = card.render(defs.clone(), 329, 1);
            let [r, g, b, _] = rgb(paper).to_array();
            assert_eq!(image[(0, 0)].0, [r, g, b]);
            assert!(image.height() > 500);
            assert_ne!(image[(150, 140)], image[(0, 0)]);
        }
    }

    #[test]
    fn opening_the_editor_does_not_change_position_or_fetch_remote_covers() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        let mut t = track();
        t.cover = Some("https://example.invalid/art.jpg".into());
        t.source = Source::Spotify("spotify:track:aaaaaaaaaaaaaaaaaaaaaa".into());
        app.player.queue.push(t);
        app.player.pos = 24.9;
        app.open_postcard();
        for width in [1440., 600.] {
            let _ = ctx.run(
                RawInput {
                    screen_rect: Some(rect(Pos2::ZERO, width, 1024.)),
                    ..Default::default()
                },
                |ctx| {
                    app.postcard_panel(ctx);
                },
            );
        }
        let editor = app.shell.postcard.as_ref().unwrap();
        assert!(editor.card.art.is_none() && editor.preview.is_none() && editor.loading.is_none());
        assert_eq!(editor.card.range(), "0:24 – 0:39");
        assert!(app.player.paused);
        assert_eq!(app.player.queue.len(), 1);
        assert_eq!(app.player.pos, 24.9);
    }
}
