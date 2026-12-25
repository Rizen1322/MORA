use super::*;
use appearance::Typeface;

fn family(name: &str) -> FontFamily {
    FontFamily::Name(name.into())
}

pub(super) fn install(fonts: &mut FontDefinitions) {
    for (name, paths) in [
        (
            "system",
            [
                "C:/Windows/Fonts/segoeui.ttf",
                "/System/Library/Fonts/Supplemental/Arial.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            ],
        ),
        (
            "system-bold",
            [
                "C:/Windows/Fonts/segoeuib.ttf",
                "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            ],
        ),
        (
            "serif",
            [
                "C:/Windows/Fonts/georgia.ttf",
                "/System/Library/Fonts/Supplemental/Georgia.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
            ],
        ),
        (
            "serif-bold",
            [
                "C:/Windows/Fonts/georgiab.ttf",
                "/System/Library/Fonts/Supplemental/Georgia Bold.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
            ],
        ),
    ] {
        let index = if cfg!(windows) {
            0
        } else if cfg!(target_os = "macos") {
            1
        } else {
            2
        };
        if let Ok(bytes) = std::fs::read(paths[index])
            && bytes.starts_with(&[0, 1, 0, 0])
        {
            fonts
                .font_data
                .insert(name.into(), FontData::from_owned(bytes).into());
        }
    }
    for (base, source) in [
        ("default", FontFamily::Proportional),
        ("default-medium", family("medium")),
        ("default-semibold", family("semibold")),
        ("default-bold", family("bold")),
        ("default-display", family("display")),
    ] {
        fonts
            .families
            .insert(family(base), fonts.families[&source].clone());
    }
}

pub(super) fn apply(ctx: &Context, choice: Typeface) {
    let id = Id::new("active-typeface");
    if ctx.data(|d| d.get_temp::<Typeface>(id)).unwrap_or_default() == choice {
        return;
    }
    let mut fonts = ctx.fonts(|f| f.lock().fonts.definitions().clone());
    if !fonts.families.contains_key(&family("default")) {
        return;
    }
    let mono = fonts.families[&FontFamily::Monospace]
        .first()
        .cloned()
        .unwrap_or_else(|| "Onest".into());
    for (target, base, heading) in [
        (FontFamily::Proportional, "default", false),
        (family("medium"), "default-medium", false),
        (family("semibold"), "default-semibold", true),
        (family("bold"), "default-bold", true),
        (family("display"), "default-display", true),
    ] {
        let mut keys = fonts.families[&family(base)].clone();
        let name = match choice {
            Typeface::Inherit => "",
            Typeface::System => {
                if heading {
                    "system-bold"
                } else {
                    "system"
                }
            }
            Typeface::Serif => {
                if heading {
                    "serif-bold"
                } else {
                    "serif"
                }
            }
            Typeface::Mono => mono.as_str(),
            Typeface::Grotesk => {
                if heading {
                    "display"
                } else {
                    "Onest"
                }
            }
        };
        if fonts.font_data.contains_key(name) && keys[0] != name {
            keys.insert(0, name.into());
        }
        fonts.families.insert(target, keys);
    }
    ctx.data_mut(|d| d.insert_temp(id, choice));
    ctx.set_fonts(fonts);
    ctx.request_repaint();
}
