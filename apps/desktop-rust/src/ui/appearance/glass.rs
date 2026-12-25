use super::*;

// The editor keeps a stable dark palette even when editing a light preset.
pub(super) fn colors() -> Palette {
    Palette {
        bg: rgb(0x0c1114),
        panel: rgb(0x131d20),
        card: rgb(0x1b2022),
        control: rgb(0x1d292d),
        hover: rgb(0x29373d),
        primary: rgb(0xeaf3ef),
        text: rgb(0xc0cec7),
        muted: rgb(0x98ada2),
        accent: rgb(0x85d9bd),
        soft: rgb(0xb6efdb),
        on_accent: rgb(0x092119),
        line: wash(31),
        ..Mode::Dark.palette(Color32::BLACK)
    }
}

#[derive(Default)]
pub(in crate::ui) struct Glass {
    requested: bool,
    image: Option<(TextureHandle, Vec2)>,
}

impl Glass {
    // Capture only the app framebuffer before mounting the dialog. Downsample
    // immediately and keep the blurred texture only while the editor is open.
    pub(in crate::ui) fn prepare(&mut self, ctx: &Context, id: Id, blur: u8) -> bool {
        if blur == 0 {
            return false;
        }
        if !self.requested {
            self.requested = true;
            ctx.send_viewport_cmd(ViewportCommand::Screenshot(UserData::new(id)));
            ctx.request_repaint();
            return true;
        }
        let source = ctx.input(|i| {
            i.events.iter().find_map(|e| match e {
                Event::Screenshot {
                    user_data, image, ..
                } if user_data.data.as_ref()?.downcast_ref::<Id>() == Some(&id) => {
                    Some(image.clone())
                }
                _ => None,
            })
        });
        let r = ctx.screen_rect();
        if let Some(source) = source {
            let scale = ctx.pixels_per_point();
            let step = (5. * scale).round().max(1.) as usize;
            let [w, h] = source.size;
            let small = ::image::RgbaImage::from_fn(
                w.div_ceil(step) as u32,
                h.div_ceil(step) as u32,
                |x, y| {
                    let color = source[(x as usize * step, y as usize * step)];
                    ::image::Rgba(color.to_array())
                },
            );
            let softened =
                ::image::imageops::blur(&small, (blur as f32 * scale / step as f32).max(0.5));
            let img = ColorImage::from_rgba_premultiplied(
                [small.width() as usize, small.height() as usize],
                softened.as_raw(),
            );
            self.image = Some((
                ctx.load_texture("appearance-glass", img, TextureOptions::LINEAR),
                r.size(),
            ));
        }
        if let Some((image, size)) = &self.image
            && *size == r.size()
        {
            ctx.layer_painter(LayerId::new(Order::Foreground, id))
                .image(
                    image.id(),
                    r,
                    Rect::from_min_max(Pos2::ZERO, pos2(1., 1.)),
                    Color32::WHITE,
                );
        }
        false
    }
}
