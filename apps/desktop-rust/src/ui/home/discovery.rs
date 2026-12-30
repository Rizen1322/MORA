use super::*;
use crate::{
    catalog::discovery::{self, Shelf},
    i18n::tr,
};
use tokio::sync::oneshot;

const MOODS: [(&str, &str); 11] = [
    ("Для вас", "For you"),
    ("Заряд энергии", "Energize"),
    ("В дороге", "Commute"),
    ("Вечеринка", "Party"),
    ("Релакс", "Relax"),
    ("Романтика", "Romance"),
    ("Тренировка", "Workout"),
    ("Хорошее настроение", "Feel good"),
    ("Грусть", "Sad"),
    ("Концентрация", "Focus"),
    ("Сон", "Sleep"),
];

#[derive(Default)]
pub(super) struct Music {
    mood: usize,
    shelves: Vec<Shelf>,
    pending: Option<oneshot::Receiver<anyhow::Result<Vec<Shelf>>>>,
    failed: bool,
    chip_widths: Option<(crate::i18n::Locale, [f32; MOODS.len()])>,
}

impl Music {
    fn load(&mut self, ctx: &Context, mood: usize) {
        let (mut tx, rx) = oneshot::channel();
        *self = Self {
            mood,
            pending: Some(rx),
            ..Default::default()
        };
        let ctx = ctx.clone();
        let query = (mood != 0).then(|| tr(MOODS[mood].0, MOODS[mood].1));
        tokio::spawn(async move {
            tokio::select! {
                _ = tx.closed() => {},
                result = discovery::load(query) => {
                    let _=tx.send(result);
                    ctx.request_repaint();
                }
            }
        });
    }

    fn header(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        ui.add_space(24.);
        let header = row(ui, w, 32.);
        let center = header.left_center() + vec2(12., 0.);
        ui.painter().circle_filled(center, 11., rgb(0xff1744));
        ui.painter().circle_stroke(center, 7., (1., Color32::WHITE));
        glyph(ui, center, egui_phosphor::fill::PLAY, 9., Color32::WHITE);
        bold(
            ui,
            center + vec2(21., 0.),
            "YouTube Music",
            18.,
            c.primary,
            w - 110.,
        );
        let delta = arrows(ui, header);
        ui.add_space(9.);
        let mut selected = None;
        let locale = crate::i18n::locale();
        let chip_widths = match &self.chip_widths {
            Some((cached, widths)) if *cached == locale => *widths,
            _ => {
                let painter = ui.painter();
                let mut widths = [0.; MOODS.len()];
                for (w, (ru, en)) in widths.iter_mut().zip(MOODS) {
                    *w = painter
                        .layout_no_wrap(tr(ru, en).into(), font("medium", 13.), c.primary)
                        .size()
                        .x;
                }
                self.chip_widths = Some((locale, widths));
                widths
            }
        };
        ScrollArea::horizontal()
            .id_salt("moods")
            .auto_shrink(false)
            .scroll_bar_visibility(scroll_area::ScrollBarVisibility::AlwaysHidden)
            .max_height(36.)
            .show(ui, |ui| {
                if delta != 0. {
                    ui.scroll_with_delta(vec2(delta * w * 0.8, 0.));
                }
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 7.;
                    for (i, (ru, en)) in MOODS.into_iter().enumerate() {
                        let name = tr(ru, en);
                        let size = chip_widths[i];
                        let r = row(ui, size + 26., 33.);
                        if !ui.is_rect_visible(r) {
                            continue;
                        }
                        let response = hit(ui, r, ("mood", i), "");
                        let on = self.mood == i;
                        let fill = if on {
                            c.primary
                        } else {
                            blend(c.control, c.tint(54), motion::hover(&response))
                        };
                        ui.painter().rect_filled(r, 10, fill);
                        medium(
                            ui,
                            r.left_center() + vec2(13., 0.),
                            name,
                            13.,
                            if on { c.bg } else { c.primary },
                            size + 1.,
                        );
                        if response.clicked() && !on {
                            selected = Some(i);
                        }
                    }
                });
            });
        if let Some(i) = selected {
            self.load(ui.ctx(), i);
        }
    }
}

fn arrows(ui: &Ui, r: Rect) -> f32 {
    let edge = r.right_center() - vec2(16., 0.);
    if icon_button(
        ui,
        edge - vec2(36., 0.),
        tr("Назад", "Back"),
        icon::CARET_LEFT,
        17.,
        false,
    )
    .clicked()
    {
        1.
    } else if icon_button(
        ui,
        edge,
        tr("Дальше", "Next"),
        icon::CARET_RIGHT,
        17.,
        false,
    )
    .clicked()
    {
        -1.
    } else {
        0.
    }
}

fn carousel(ui: &mut Ui, shelf: &Shelf) -> Option<String> {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let side = ((w - 64.) / 5.).clamp(128., 214.);
    ui.add_space(17.);
    let title = row(ui, w, 34.);
    bold(
        ui,
        title.left_center(),
        &shelf.title,
        21.,
        c.primary,
        w - 80.,
    );
    let delta = if (side + 16.) * shelf.items.len() as f32 - 16. > w + 1. {
        arrows(ui, title)
    } else {
        0.
    };
    let mut open = None;
    ScrollArea::horizontal()
        .id_salt("playlists")
        .auto_shrink(false)
        .scroll_bar_visibility(scroll_area::ScrollBarVisibility::AlwaysHidden)
        .max_height(side + 68.)
        .show(ui, |ui| {
            if delta != 0. {
                ui.scroll_with_delta(vec2(
                    delta * (side + 16.) * (w / (side + 16.)).floor().max(1.),
                    0.,
                ));
            }
            let bounds = row(
                ui,
                (side + 16.) * shelf.items.len() as f32 - 16.,
                side + 68.,
            );
            for (i, item) in shelf.items.iter().enumerate() {
                let p = bounds.min + vec2((side + 16.) * i as f32, 10.);
                let area = rect(p, side, side + 50.);
                if !ui.is_rect_visible(area) {
                    continue;
                }
                let response = hit(ui, area, &item.id, &item.title);
                let hover = motion::hover(&response);
                let cover = rect(p - vec2(0., 3. * hover), side, side);
                ui.painter().rect_filled(cover, 12, c.card);
                glyph(ui, cover.center(), icon::VINYL_RECORD, side * 0.28, c.soft);
                if let Some(url) = &item.image {
                    artwork(ui, url, cover);
                }
                if hover > 0. {
                    let badge = cover.right_bottom() - vec2(23., 23.);
                    ui.painter().circle_filled(
                        badge,
                        16.,
                        Color32::from_black_alpha((hover * 210.) as u8),
                    );
                    glyph(
                        ui,
                        badge,
                        icon::ARROW_UP_RIGHT,
                        17.,
                        Color32::WHITE.gamma_multiply(hover),
                    );
                }
                medium(
                    ui,
                    p + vec2(0., side + 19.),
                    &item.title,
                    14.,
                    blend(c.primary, c.soft, hover),
                    side,
                );
                label(
                    ui,
                    p + vec2(0., side + 39.),
                    &item.caption,
                    12.,
                    c.text,
                    side,
                );
                if response.clicked() {
                    open = Some(item.id.clone());
                }
            }
        });
    open
}

impl Mora {
    pub(super) fn music_shelves(&mut self, ui: &mut Ui) {
        let music = &mut self.shell.home.youtube;
        ui.push_id("ytm-discovery", |ui| music.header(ui));
        if let Some(rx) = &mut music.pending {
            match rx.try_recv() {
                Err(oneshot::error::TryRecvError::Empty) => {}
                result => {
                    music.pending = None;
                    if let Ok(Ok(shelves)) = result {
                        music.shelves = shelves;
                    } else {
                        music.failed = true;
                    }
                }
            }
        }
        if music.shelves.is_empty() {
            ui.add_space(14.);
            if music.failed {
                ui.horizontal_wrapped(|ui| {
                    ui.weak(tr(
                        "Подборки YouTube Music недоступны",
                        "YouTube Music playlists unavailable",
                    ));
                    if ui.button(tr("Повторить", "Retry")).clicked() {
                        music.load(ui.ctx(), music.mood);
                    }
                });
            } else {
                if music.pending.is_none() {
                    music.load(ui.ctx(), music.mood);
                }
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.weak(tr("Загружаем подборки…", "Loading playlists…"));
                });
            }
            return;
        }
        for (i, shelf) in music.shelves.iter().enumerate() {
            if let Some(id) = ui
                .push_id(("ytm-shelf", music.mood, i), |ui| carousel(ui, shelf))
                .inner
            {
                self.navigate(Page::Online(Catalog::Music));
                self.query = format!("https://music.youtube.com/playlist?list={id}");
                self.request();
                return;
            }
        }
    }
}

#[test]
fn online_shelves_precede_history_and_fit_compact_windows() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    m.select_source(Channel::Online);
    m.switch_page(Page::Home);
    let mut song = Catalog::Music.track("abcdefghijk", "Track").unwrap();
    song.unsaved = false;
    song.last_played = 100;
    m.tracks.push(song);
    m.refresh_home();
    m.shell.home.loaded = true;
    m.shell.home.youtube.shelves.push(Shelf {
        title: "Test shelf".into(),
        items: (0..8)
            .map(|i| discovery::Playlist {
                id: format!("PL{i}"),
                title: format!("List {i}"),
                caption: "Artist".into(),
                image: None,
            })
            .collect(),
    });
    for width in [340., 908.] {
        let out = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, width, 1520.)),
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                    m.home(ui);
                    assert!(
                        ui.min_rect().right() <= width + 1.,
                        "overflow {:?} at {width}",
                        ui.min_rect()
                    );
                });
            },
        );
        let y = |label: &str| {
            out.shapes
                .iter()
                .find_map(|s| match &s.shape {
                    Shape::Text(t) if t.galley.text() == label => Some(t.pos.y),
                    _ => None,
                })
                .unwrap_or_else(|| panic!("Missing {label}"))
        };
        assert!(y("YouTube Music") < y("Test shelf"));
        assert!(y("Test shelf") < y(tr("Недавно слушали", "Recently played")));
    }
}
