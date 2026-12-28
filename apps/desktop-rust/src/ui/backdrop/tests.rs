use super::*;

fn cover(colour: Color32) -> Arc<Art> {
    let img = ColorImage::new([2, 2], colour);
    Arc::new(Art::new(Id::new(colour), Some(&img), Color32::BLACK, false))
}

#[test]
fn pulse_responds_to_an_onset_then_releases_on_pause() {
    let mut m = Motion::default();
    let burst = Levels {
        energy: 0.6,
        low_db: -30.,
        bass: 0.35,
        mid: 0.2,
        bands: [0.8; 16],
    };
    m.update(Some(burst), 1. / 30.);
    let first = m.pulse(1., 1.);
    assert_eq!(m.pulse(1., 0.), 0.);
    assert_eq!(m.pulse(1., 0.25), first * 0.25);
    assert!(first > 0.75 && first < 1.);
    assert_eq!(m.pulse(0., 1.), 0.);
    assert!((m.bands[3] - 0.491).abs() < 0.003);
    for _ in 0..45 {
        m.update(None, 1. / 30.);
    }
    assert!(m.pulse(1., 1.) < 0.001);
    assert!(m.bands.iter().all(|&b| b < 0.001));
}

#[test]
fn automix_follows_both_decks_without_restarting_at_the_queue_swap() {
    let (a, b) = (cover(Color32::BLUE), cover(Color32::RED));
    let mut blend = Blend::default();
    blend.advance(a.clone(), Some((b.clone(), 0.32)), 0.05);
    assert_eq!(blend.fade, 0.32);
    blend.advance(a.clone(), Some((b.clone(), 0.87)), 0.05);
    blend.advance(b.clone(), None, 0.05);
    assert!(blend.fade > 0.87);
    blend.advance(b.clone(), None, 0.25);
    assert_eq!(blend.from.as_ref().unwrap().id, b.id);
    assert!(blend.to.is_none());
    blend.advance(b.clone(), Some((a, 0.12)), 0.05);
    blend.advance(b, None, 0.25);
    assert!(blend.to.is_none());
}

#[test]
fn dynamic_uses_raw_colour_and_keeps_the_capped_dark_companion() {
    let img = ColorImage::new([32, 32], Color32::WHITE);
    let art = Art::new(Id::new("bright"), Some(&img), Color32::BLACK, true);
    assert_eq!(color(art.pair[0]), Color32::WHITE);
    assert_eq!(artwork_color(&img), Color32::from_gray(110));
    assert!((art.pair[1][0] * 255. - 38.5).abs() < 0.01);
}

#[test]
fn monochrome_cover_and_bass_reaction_never_inject_green() {
    let mut image = ColorImage::new([32, 32], Color32::BLACK);
    for (i, p) in image.pixels.iter_mut().enumerate().skip(512) {
        *p = Color32::from_gray(if (i / 4) % 2 == 0 { 239 } else { 6 });
    }
    for dynamic in [true, false] {
        let art = Art::new(Id::new("bw"), Some(&image), Color32::GRAY, dynamic);
        for tint in art.pair {
            assert!((tint[0] - tint[1]).abs() < 0.001 && (tint[1] - tint[2]).abs() < 0.001);
        }
        let field = Field {
            from: &art,
            to: &art,
            fade: 0.,
            phase: 1.1,
            aspect: 1.6,
            pulse: 1.,
            bass: 1.,
            mid: 1.,
            kick: 1.,
            reduced: false,
            style: Background::Shader,
        };
        assert!(
            field
                .render([48, 30])
                .pixels
                .iter()
                .all(|p| p.r() == p.g() && p.g() == p.b())
        );
    }
}

#[test]
fn shader_and_aurora_move_with_time_and_stop_with_reduced_motion() {
    let img = ColorImage {
        size: [2, 2],
        pixels: vec![Color32::RED, Color32::BLUE, Color32::GRAY, Color32::GREEN],
    };
    let a = Art::new(Id::new("mixed"), Some(&img), Color32::BLACK, false);
    let b = cover(Color32::BLUE);
    let mut f = Field {
        from: &a,
        to: &b,
        fade: 0.,
        phase: 0.,
        aspect: 1.5,
        pulse: 0.,
        bass: 0.,
        mid: 0.,
        kick: 0.,
        reduced: false,
        style: Background::Shader,
    };
    for style in [Background::Shader, Background::Aurora] {
        f.style = style;
        for reduced in [false, true] {
            f.reduced = reduced;
            f.phase = 0.;
            f.fade = 0.;
            let first = f.render([36, 24]);
            if style == Background::Shader && !reduced {
                assert!(
                    first
                        .pixels
                        .iter()
                        .all(|p| p.r().max(p.b()).max(p.g()) <= 79)
                );
            }
            f.phase = 3.;
            assert_eq!(
                first.pixels == f.render([36, 24]).pixels,
                reduced,
                "{style:?}"
            );
            f.fade = 1.;
            assert_ne!(first.pixels, f.render([36, 24]).pixels);
        }
    }
    f.style = Background::Amoled;
    f.reduced = false;
    let quiet = f.render([36, 24]);
    f.pulse = 1.;
    let loud = f.render([36, 24]);
    assert_eq!(loud[(9, 1)], Color32::BLACK);
    assert!(loud[(9, 23)].b() > quiet[(9, 23)].b());

    f.style = Background::GradientAscii;
    let wash = f.render([100, 100]);
    // The four pattern modes share a static cover-dependent light and
    // #080a0f at the far edge. Only the foreground moves with time.
    assert_eq!(wash[(99, 99)], rgb(0x080a0f));
    assert!(wash[(29, 56)].b() > wash[(99, 99)].b() + 10);
    f.style = Background::NeonGlyphs;
    f.phase += 5.;
    assert_eq!(wash.pixels, f.render([100, 100]).pixels);
    f.fade = 0.;
    assert_ne!(wash[(29, 56)], f.render([100, 100])[(29, 56)]);
    assert_eq!(field::pattern_mask(0.32, 0.56), 1.);
    assert!((field::pattern_mask(0.32 + 0.68 * 0.48, 0.56 - 0.56 * 0.48) - 0.58).abs() < 0.001);
    assert_eq!(field::pattern_mask(1., 0.), 0.);
}

#[test]
fn every_preset_paints_and_paused_views_stop_requesting_frames() {
    let ctx = Context::default();
    let mut player = Playback::new(&serde_json::Value::Null);
    player.queue.push(Track::new(
        "test".into(),
        crate::library::Source::File("fixture.wav".into()),
        "test".into(),
    ));
    let render = |style, time: f64, reduced| {
        let layout = PlayerLayout {
            backdrop_style: style,
            ..PlayerLayout::default()
        };
        let input = RawInput {
            screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(640., 360.))),
            time: Some(time),
            ..RawInput::default()
        };
        let out = ctx.run(input, |ctx| {
            CentralPanel::default().show(ctx, |ui| {
                assert_eq!(
                    paint(
                        ui,
                        ui.max_rect(),
                        &player,
                        Color32::BLUE,
                        &layout,
                        reduced,
                        100
                    ),
                    0.
                );
            });
        });
        assert!(out.shapes.len() >= 3, "{style:?}");
        assert!(!ctx.tessellate(out.shapes, out.pixels_per_point).is_empty());
        ctx.data(|d| d.get_temp::<Stage>(Id::new("full-player-backdrop")))
            .unwrap()
    };
    for (i, (style, _, _)) in Background::ALL.iter().enumerate() {
        let time = (i * 10) as f64;
        render(*style, time, false);
        let settled = render(*style, time + 2., false);
        let idle = render(*style, time + 4., false);
        assert_eq!(settled.last, idle.last);
        let still = render(*style, time + 5., true);
        assert_eq!(still.phase, render(*style, time + 6., true).phase);
    }
}

#[test]
fn reopening_after_a_hidden_track_change_starts_on_the_current_cover() {
    let ctx = Context::default();
    let mut player = Playback::new(&serde_json::Value::Null);
    for id in ["first", "second"] {
        let mut track = Track::new(
            id.into(),
            crate::library::Source::File(id.into()),
            id.into(),
        );
        track.cover = Some(format!("bytes://{id}.png"));
        player.queue.push(track);
    }
    let render = |player: &Playback| {
        let _ = ctx.run(RawInput::default(), |ctx| {
            CentralPanel::default().show(ctx, |ui| {
                paint(
                    ui,
                    ui.max_rect(),
                    player,
                    Color32::BLUE,
                    &PlayerLayout::default(),
                    false,
                    100,
                );
            });
        });
        ctx.data(|d| d.get_temp::<Stage>(Id::new("full-player-backdrop")))
            .unwrap()
    };
    egui_extras::install_image_loaders(&ctx);
    for (name, color) in [("first", [255, 0, 0]), ("second", [0, 0, 255])] {
        let img = image::RgbImage::from_pixel(4, 4, image::Rgb(color));
        let mut bytes = std::io::Cursor::new(Vec::new());
        img.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        ctx.include_bytes(format!("bytes://{name}.png"), bytes.into_inner());
    }
    let first = render(&player).art.from.unwrap().id;
    let _ = ctx.run(RawInput::default(), |_| {});
    player.index = 1;
    let reopened = render(&player);
    let current = reopened.art.from.unwrap().id;
    assert_ne!(current, first);
    assert!(reopened.art.to.is_none());
    player.index = 0;
    let visible = render(&player);
    assert_eq!(visible.art.from.unwrap().id, current);
    assert_eq!(visible.art.to.unwrap().id, first);
}
