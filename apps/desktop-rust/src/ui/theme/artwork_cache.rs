//! egui 0.31 keeps source bytes, decoded pixels and GL textures indefinitely.
//! Bound the working set across library, player and online catalogues together.
use eframe::egui::{
    Context, Id, TextureOptions,
    epaint::mutex::Mutex,
    load::{DefaultTextureLoader, SizeHint, TextureLoadResult, TextureLoader, TexturePoll},
};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

const PIXEL_BYTES: usize = 128 * 1024 * 1024;
const TRIM_TARGET_BYTES: usize = 96 * 1024 * 1024;
const MAX_URIS: usize = 512;
const TRIM_INTERVAL: Duration = Duration::from_secs(1);
const SUBSONIC: &str = "bytes://subsonic-";

#[derive(Default)]
struct Artwork {
    loader: DefaultTextureLoader,
    used: Mutex<HashMap<String, (u64, usize)>>,
    last_trim: Mutex<Option<Instant>>,
}

impl Artwork {
    fn trim_periodic(&self, ctx: &Context) {
        {
            let mut last = self.last_trim.lock();
            if last.is_some_and(|t| t.elapsed() < TRIM_INTERVAL) {
                return;
            }
            *last = Some(Instant::now());
        }
        let over_budget = {
            let used = self.used.lock();
            let bytes = used.values().map(|(_, size)| size).sum::<usize>();
            bytes > PIXEL_BYTES || used.len() > MAX_URIS
        };
        if over_budget {
            self.trim(ctx, TRIM_TARGET_BYTES);
        }
    }

    fn trim(&self, ctx: &Context, budget: usize) {
        let pass = ctx.cumulative_pass_nr();
        let used = self.used.lock();
        let mut bytes = used.values().map(|(_, size)| size).sum::<usize>();
        if bytes <= budget && used.len() <= MAX_URIS {
            return;
        }
        // Never evict a texture submitted in this pass, even on a large screen.
        let mut stale: Vec<_> = used.iter().filter(|(_, (last, _))| *last < pass).collect();
        stale.sort_unstable_by_key(|(_, (last, _))| *last);
        let mut evict = Vec::new();
        for (uri, (_, size)) in stale {
            if bytes <= budget && used.len() - evict.len() <= MAX_URIS {
                break;
            }
            bytes -= size;
            evict.push(uri.clone());
        }
        // forget_image calls back into this loader, so release the lock first.
        drop(used);
        for uri in evict {
            ctx.forget_image(&uri);
            if uri.starts_with(SUBSONIC) {
                ctx.data_mut(|d| d.remove::<bool>(Id::new(&uri)));
            }
        }
    }
}

impl TextureLoader for Artwork {
    fn id(&self) -> &str {
        module_path!()
    }

    fn load(
        &self,
        ctx: &Context,
        uri: &str,
        options: TextureOptions,
        size: SizeHint,
    ) -> TextureLoadResult {
        if !["file://", "https://", "http://", SUBSONIC]
            .iter()
            .any(|s| uri.starts_with(s))
        {
            return Err(eframe::egui::load::LoadError::NotSupported);
        }
        let result = self.loader.load(ctx, uri, options, size);
        let bytes = match &result {
            Ok(TexturePoll::Ready { texture }) => {
                texture.size.x as usize * texture.size.y as usize * 4
            }
            _ => 0,
        };
        let pass = ctx.cumulative_pass_nr();
        let mut used = self.used.lock();
        if let Some(entry) = used.get_mut(uri) {
            *entry = (pass, bytes.max(entry.1));
        } else {
            used.insert(uri.into(), (pass, bytes));
        }
        result
    }

    fn forget(&self, uri: &str) {
        self.loader.forget(uri);
        self.used.lock().remove(uri);
    }

    fn forget_all(&self) {
        self.loader.forget_all();
        self.used.lock().clear();
    }

    fn byte_size(&self) -> usize {
        self.loader.byte_size()
    }
}

pub(super) fn install(ctx: &Context) {
    let cache = Arc::new(Artwork::default());
    ctx.add_texture_loader(cache.clone());
    ctx.on_end_pass(
        "mora-artwork",
        Arc::new(move |ctx| cache.trim_periodic(ctx)),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evict_old_covers_without_dropping_visible_textures_or_icons() {
        let ctx = Context::default();
        let cache = Arc::new(Artwork::default());
        ctx.add_texture_loader(cache.clone());
        egui_extras::install_image_loaders(&ctx);
        let image = ::image::RgbaImage::new(2, 2);
        let mut bytes = std::io::Cursor::new(Vec::new());
        image
            .write_to(&mut bytes, ::image::ImageFormat::Png)
            .unwrap();
        let covers = [
            "bytes://subsonic-a",
            "bytes://subsonic-b",
            "bytes://subsonic-c",
        ];
        let logo = "bytes://mora-icon";
        for uri in covers.into_iter().chain([logo]) {
            ctx.include_bytes(uri, bytes.get_ref().clone());
            ctx.data_mut(|d| d.insert_temp(Id::new(uri), true));
        }
        let draw = |uris: &[&str], budget| {
            let _ = ctx.run(Default::default(), |ctx| {
                for uri in uris {
                    let result =
                        ctx.try_load_texture(uri, TextureOptions::LINEAR, Default::default());
                    assert!(matches!(result, Ok(TexturePoll::Ready { .. })));
                }
                cache.trim(ctx, budget);
            });
        };
        draw(&[covers[0], logo], 32);
        draw(&[covers[1]], 32);
        draw(&[covers[0], covers[2]], 16);
        assert_eq!(cache.byte_size(), 32); // Both visible despite the 16-byte budget.
        assert!(ctx.try_load_bytes(covers[1]).is_err());
        assert!(ctx.try_load_bytes(logo).is_ok());
        assert_eq!(ctx.data(|d| d.get_temp::<bool>(Id::new(covers[1]))), None);
        draw(&[covers[2]], 16);
        assert_eq!(cache.byte_size(), 16);
        assert!(ctx.try_load_bytes(covers[0]).is_err());
        assert!(ctx.try_load_bytes(covers[2]).is_ok());
    }

    #[test]
    fn pending_or_broken_urls_also_have_a_bound() {
        let ctx = Context::default();
        let cache = Arc::new(Artwork::default());
        ctx.add_texture_loader(cache.clone());
        let _ = ctx.run(Default::default(), |ctx| {
            for i in 0..MAX_URIS + 5 {
                let url = format!("{SUBSONIC}{i:x}");
                let _ = ctx.try_load_texture(&url, TextureOptions::LINEAR, Default::default());
            }
        });
        let _ = ctx.run(Default::default(), |ctx| cache.trim(ctx, PIXEL_BYTES));
        assert_eq!(cache.used.lock().len(), MAX_URIS);
    }

    #[test]
    fn trim_periodic_throttles_within_interval_and_respects_budget() {
        let ctx = Context::default();
        let cache = Arc::new(Artwork::default());
        ctx.add_texture_loader(cache.clone());
        let _ = ctx.run(Default::default(), |ctx| {
            for i in 0..MAX_URIS + 5 {
                let url = format!("{SUBSONIC}{i:x}");
                let _ = ctx.try_load_texture(&url, TextureOptions::LINEAR, Default::default());
            }
        });
        let _ = ctx.run(Default::default(), |ctx| cache.trim_periodic(ctx));
        assert_eq!(cache.used.lock().len(), MAX_URIS);

        let _ = ctx.run(Default::default(), |ctx| {
            let url = format!("{SUBSONIC}extra");
            let _ = ctx.try_load_texture(&url, TextureOptions::LINEAR, Default::default());
            cache.trim_periodic(ctx);
        });
        // Within TRIM_INTERVAL, the second pass skips trimming.
        assert_eq!(cache.used.lock().len(), MAX_URIS + 1);
    }
}
