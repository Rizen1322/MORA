use super::*;
use ::image::{
    Rgb, RgbImage,
    imageops::{self, FilterType},
};
use epaint::text::Fonts;

pub(super) fn fonts(ctx: &Context) -> FontDefinitions {
    let mut defs = ctx.fonts(|f| f.lock().fonts.definitions().clone());
    for (name, fallback) in [("serif-bold", "bold"), ("serif", "medium")] {
        let mut keys = defs.families[&FontFamily::Name(fallback.into())].clone();
        if defs.font_data.contains_key(name) {
            keys.insert(0, name.into());
        }
        defs.families.insert(FontFamily::Name(name.into()), keys);
    }
    defs
}

fn pixel(color: Color32) -> Rgb<u8> {
    Rgb([color.r(), color.g(), color.b()])
}

fn text(
    canvas: &mut RgbImage,
    fonts: &Fonts,
    g: &Galley,
    origin: Pos2,
    align: Align,
    ink: Color32,
) {
    let atlas = fonts.texture_atlas();
    let atlas = atlas.lock();
    let italic = g.job.sections.first().is_some_and(|s| s.format.italics);
    for row in &g.rows {
        let x = origin.x - align.to_factor() * row.rect.width();
        for glyph in &row.glyphs {
            let uv = glyph.uv_rect;
            let left = (x + glyph.pos.x + uv.offset.x).round() as i32;
            let top = (origin.y + glyph.pos.y + uv.offset.y).round() as i32;
            for v in uv.min[1]..uv.max[1] {
                let skew = if italic {
                    (-0.15 * (uv.offset.y + f32::from(v - uv.min[1]))).round() as i32
                } else {
                    0
                };
                for u in uv.min[0]..uv.max[0] {
                    let x = left + skew + i32::from(u - uv.min[0]);
                    let y = top + i32::from(v - uv.min[1]);
                    if let Some(px) = canvas.get_pixel_mut_checked(x as u32, y as u32) {
                        let a = atlas.image()[(u as usize, v as usize)];
                        for i in 0..3 {
                            px[i] = lerp(px[i] as f32..=ink[i] as f32, a).round() as u8;
                        }
                    }
                }
            }
        }
    }
}

impl Card {
    // One layout drives both the on-screen paper and the higher resolution PNG.
    pub(super) fn render(&self, defs: FontDefinitions, width: u32, scale: u32) -> RgbImage {
        let fonts = Fonts::new(1., 4096, defs);
        let s = scale as f32;
        let w = width as f32 * s;
        let pad = 22. * s;
        let line_width = w - 2. * pad;
        let (_, background, ink, stamp) = PAPERS[self.paper];
        let (paper, ink, stamp) = (rgb(background), rgb(ink), rgb(stamp));
        let layout = |value: &str, face: &'static str, size: f32, height: f32| {
            let mut job =
                text::LayoutJob::simple(value.to_string(), font(face, size * s), ink, line_width);
            job.wrap.max_rows = 32;
            job.sections[0].format.line_height = Some(height * s);
            job.sections[0].format.italics = face == "serif";
            fonts.layout_job(job)
        };
        // The Linux fallback (DejaVu Serif Bold) is wider than Georgia.
        let title_size = if cfg!(target_os = "linux") { 19.5 } else { 24. };
        let title = layout(&self.track.title, "serif-bold", title_size, 26.4);
        let artist = layout(&self.track.artist, "bold", 15., 20.25);
        let quote = (!self.quote.trim().is_empty())
            .then(|| layout(&format!("«{}»", self.quote.trim()), "serif", 19., 23.75));
        let note = (!self.message.trim().is_empty())
            .then(|| layout(self.message.trim(), "medium", 15., 20.25));
        let side = (line_width * 0.67).round();
        let top = 58. * s;
        let title_y = top + side + pad;
        let artist_y = title_y + title.size().y + 6. * s;
        let mut bottom = artist_y + artist.size().y;
        let quote_y = bottom + 16. * s;
        if let Some(g) = &quote {
            bottom = quote_y + g.size().y;
        }
        let divider = bottom + 18. * s;
        if let Some(g) = &note {
            bottom = divider + 15. * s + g.size().y;
        }
        let mut out = RgbImage::from_pixel(w as u32, (bottom + pad).ceil() as u32, pixel(paper));
        let mut mark =
            text::LayoutJob::simple_singleline("MORA".into(), FontId::monospace(12. * s), stamp);
        mark.sections[0].format.extra_letter_spacing = 2.64 * s;
        text(
            &mut out,
            &fonts,
            &fonts.layout_job(mark),
            pos2(pad, pad),
            Align::Min,
            stamp,
        );
        let range = fonts.layout_no_wrap(self.range(), FontId::monospace(12. * s), stamp);
        text(
            &mut out,
            &fonts,
            &range,
            pos2(w - pad, pad),
            Align::Max,
            stamp,
        );
        let center = pos2(w * 0.5, top + side * 0.5);
        let (sin, cos) = (-3_f32).to_radians().sin_cos();
        let seal = center + vec2(side * 0.55, side * 0.375);
        let art = self
            .art
            .as_deref()
            .filter(|a| a.width() > 0 && a.height() > 0);
        for y in (top - 20. * s) as u32..(top + side + 20. * s) as u32 {
            for x in 0..out.width() {
                let p = pos2(x as f32 + 0.5, y as f32 + 0.5);
                let d = p - center;
                let local = vec2(d.x * cos + d.y * sin, d.y * cos - d.x * sin);
                let border = local.abs().max_elem() - side * 0.5;
                let mut color = if border <= 0. {
                    if let Some(img) = art {
                        let crop = img.width().min(img.height()) as f32;
                        let pos = vec2(img.width() as f32, img.height() as f32) * 0.5
                            + local * (crop / side);
                        let u = (pos.x as usize).min(img.width() - 1);
                        let v = (pos.y as usize).min(img.height() - 1);
                        img[(u, v)]
                    } else {
                        let distance = d.length() / s;
                        if distance < 32. {
                            stamp
                        } else {
                            blend(ink, stamp, (distance % 4. - 3.).max(0.))
                        }
                    }
                } else {
                    let edge = (local - vec2(0., 7. * s)).abs().max_elem() - side * 0.5;
                    blend(
                        paper,
                        rgb(0x160308),
                        0.14 * (0.5 - edge / (24. * s)).clamp(0., 1.),
                    )
                };
                let radius = p.distance(seal) / s;
                if radius < 24. {
                    color = if radius > 23. || (21.0..22.0).contains(&radius) {
                        stamp
                    } else {
                        paper
                    };
                }
                out[(x, y)] = pixel(color);
            }
        }
        if art.is_none() {
            let initial = self.track.artist.chars().next().unwrap_or('♪').to_string();
            let letter = layout(&initial, "serif", 36., 42.);
            text(
                &mut out,
                &fonts,
                &letter,
                center - vec2(0., 21. * s),
                Align::Center,
                paper,
            );
        }
        let music = layout(icon::MUSIC_NOTES, "medium", 18., 22.);
        text(
            &mut out,
            &fonts,
            &music,
            seal - vec2(0., 11. * s),
            Align::Center,
            stamp,
        );
        text(
            &mut out,
            &fonts,
            &title,
            pos2(center.x, title_y),
            Align::Center,
            ink,
        );
        text(
            &mut out,
            &fonts,
            &artist,
            pos2(center.x, artist_y),
            Align::Center,
            stamp,
        );
        if let Some(g) = quote {
            text(
                &mut out,
                &fonts,
                &g,
                pos2(center.x, quote_y),
                Align::Center,
                ink,
            );
        }
        if let Some(g) = note {
            for x in pad as u32..(w - pad) as u32 {
                if (x / scale) % 7 < 4 {
                    for y in 0..scale {
                        out[(x, divider as u32 + y)] = pixel(stamp);
                    }
                }
            }
            text(
                &mut out,
                &fonts,
                &g,
                pos2(center.x, divider + 15. * s),
                Align::Center,
                ink,
            );
        }
        out
    }

    pub(super) fn png(&self, defs: FontDefinitions) -> RgbImage {
        let mut canvas = RgbImage::from_pixel(864, 1080, pixel(rgb(PAPERS[self.paper].2)));
        let paper = self.render(defs, 360, 3);
        let scale = (792. / paper.width() as f32).min(1008. / paper.height() as f32);
        let w = (paper.width() as f32 * scale).round() as u32;
        let h = (paper.height() as f32 * scale).round() as u32;
        let paper = imageops::resize(&paper, w, h, FilterType::Lanczos3);
        imageops::overlay(
            &mut canvas,
            &paper,
            ((864 - w) / 2).into(),
            ((1080 - h) / 2).into(),
        );
        canvas
    }
}
