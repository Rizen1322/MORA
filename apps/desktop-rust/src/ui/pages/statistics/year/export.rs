use super::*;
use ::image::{ImageFormat, Rgb, RgbImage};
use epaint::text::Fonts;
use std::sync::OnceLock;

pub(super) struct Card {
    pub title: &'static str,
    pub feature: String,
    pub lines: Vec<String>,
}

pub(super) type Save = Arc<OnceLock<Result<bool, String>>>;

impl Card {
    pub fn save(self, ctx: &Context, year: i32, scene: usize) -> Save {
        let fonts = ctx.fonts(|f| f.lock().fonts.definitions().clone());
        let ctx = ctx.clone();
        let state = Save::default();
        let done = state.clone();
        tokio::spawn(async move {
            let file = rfd::AsyncFileDialog::new()
                .set_title(crate::i18n::tr("Сохранить итоги года", "Save year in review"))
                .set_file_name(format!("MORA-{year}-{scene}.png"))
                .add_filter("PNG", &["png"])
                .save_file()
                .await;
            let result = if let Some(file) = file {
                tokio::task::spawn_blocking(move || {
                    self.render(year, scene, fonts)
                        .save_with_format(file.path(), ImageFormat::Png)
                })
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r.map(|_| true).map_err(|e| e.to_string()))
            } else {
                Ok(false)
            };
            let _ = done.set(result);
            ctx.request_repaint();
        });
        state
    }

    fn render(self, year: i32, scene: usize, definitions: FontDefinitions) -> RgbImage {
        let (ink, glow) = colors(scene);
        let mut canvas = background(ink, glow);
        let fonts = Fonts::new(1., 4096, definitions);
        let white = rgb(0xf6fbf8);
        let mut draw = |text: String, size: f32, baseline: f32, color: Color32| {
            let family = if size == 37. { "medium" } else { "bold" };
            let mut job =
                epaint::text::LayoutJob::simple_singleline(text, font(family, size), color);
            job.wrap.max_width = 928.;
            job.wrap.max_rows = 1;
            job.wrap.break_anywhere = true;
            let galley = fonts.layout_job(job);
            let atlas = fonts.texture_atlas();
            let atlas = atlas.lock();
            for glyph in galley.rows.iter().flat_map(|r| &r.glyphs) {
                let uv = glyph.uv_rect;
                let x = (76. + glyph.pos.x + uv.offset.x).round() as u32;
                let y = (baseline + uv.offset.y).round() as u32;
                for v in uv.min[1]..uv.max[1] {
                    for u in uv.min[0]..uv.max[0] {
                        let alpha = atlas.image()[(u as usize, v as usize)];
                        let pixel = &mut canvas
                            [(x + u32::from(u - uv.min[0]), y + u32::from(v - uv.min[1]))];
                        for k in 0..3 {
                            pixel[k] = lerp(pixel[k] as f32..=color[k] as f32, alpha).round() as u8;
                        }
                    }
                }
            }
        };
        draw(format!("MORA / {year}"), 35., 115., ink);
        draw(self.title.into(), 54., 675., white);
        let mut y = 735.;
        if !self.feature.is_empty() {
            draw(self.feature, 90., 785., ink);
            y = 858.;
        }
        for line in self.lines {
            draw(line, 37., y, white);
            y += 65.;
        }
        canvas
    }
}

// Same two-centre radial gradient and tilted record grooves as YearInReview.shareCard.
fn background(ink: Color32, glow: Color32) -> RgbImage {
    let (sin, cos) = (-0.5_f32).sin_cos();
    let outer = rgb(0x080d0c);
    RgbImage::from_fn(1080, 1350, |x, y| {
        let x = x as f32 - 840.;
        let y = y as f32 - 380.;
        let a = 780. * 780. - 100. * 100. - 30. * 30.;
        let b = 780. * 40. - 100. * x + 30. * y;
        let c = 40. * 40. - x * x - y * y;
        let t = (((b * b - a * c).sqrt() - b) / a).clamp(0., 1.);
        let bg = blend(glow, outer, t);
        let x = x + 10.;
        let y = y - 70.;
        let r = (x * cos + y * sin).hypot((y * cos - x * sin) / 0.52);
        let groove = ((r - 70.) / 18.).round().clamp(0., 29.) * 18. + 70.;
        let opacity = 0.19 * (2. - 0.72 * (r - groove).abs()).clamp(0., 1.);
        let [r, g, b, _] = blend(bg, ink, opacity).to_array();
        Rgb([r, g, b])
    })
}

#[test]
fn card_is_an_opaque_portrait_png_with_a_title_and_metadata() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut fonts = None;
    let _ = ctx.run(RawInput::default(), |ctx| {
        fonts = Some(ctx.fonts(|f| f.lock().fonts.definitions().clone()));
    });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("MORA-2025-2.png");
    let card = Card {
        title: "Трек на повторе",
        feature: "Длинное название ".repeat(30),
        lines: vec!["Исполнитель".into()],
    };
    card.render(2025, 2, fonts.unwrap())
        .save_with_format(&path, ImageFormat::Png)
        .unwrap();
    let image = ::image::open(path).unwrap().to_rgb8();
    assert_eq!(image.dimensions(), (1080, 1350));
    for baseline in [115, 675, 785, 858] {
        assert!((baseline - 18..baseline).any(|y| (76..1004).any(|x| image[(x, y)][0] > 230)));
    }
}
