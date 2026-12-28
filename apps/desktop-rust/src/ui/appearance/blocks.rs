use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(default)]
pub(in crate::ui) struct CustomBlock {
    pub id: String,
    pub area: Area,
    pub title: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    href: Option<String>,
}

impl Config {
    pub(super) fn normalize_blocks(&mut self) {
        self.blocks.truncate(24);
        let mut seen = std::collections::HashSet::new();
        self.blocks.retain_mut(|b| {
            let Some(name) = b.id.strip_prefix("custom-") else {
                return false;
            };
            if b.area == Area::Dock
                || !(1..=40).contains(&name.len())
                || !name
                    .bytes()
                    .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || v == b'-')
                || !seen.insert(b.id.clone())
            {
                return false;
            }
            b.title = b.title.chars().take(80).collect();
            b.text = b.text.chars().take(1200).collect();
            b.href = b.href.take().filter(|s| {
                s.strip_prefix("#/").is_some_and(|path| {
                    path.len() <= 300
                        && !path.starts_with('/')
                        && !path.contains(['<', '>', '"', '\\'])
                        && !path.contains(char::is_whitespace)
                })
            });
            true
        });
    }

    pub(in crate::ui) fn custom(&self, id: &str) -> Option<&CustomBlock> {
        self.blocks.iter().find(|block| block.id == id)
    }
}

impl CustomBlock {
    pub(in crate::ui) fn height(&self, ui: &Ui, width: f32) -> f32 {
        self.content(ui, rect(Pos2::ZERO, width, 0.), false)
    }

    pub(in crate::ui) fn draw(&self, ui: &Ui, bounds: Rect) {
        if !ui.is_rect_visible(bounds) {
            return;
        }
        let c = palette(ui.ctx());
        if self.area != Area::Wave {
            ui.painter().rect(
                bounds,
                c.radius.unwrap_or(16),
                c.card,
                (1., c.line),
                StrokeKind::Inside,
            );
        }
        self.content(ui, bounds, true);
    }

    fn content(&self, ui: &Ui, bounds: Rect, draw: bool) -> f32 {
        let c = palette(ui.ctx());
        let p = ui.painter().with_clip_rect(bounds);
        let w = (bounds.width() - 36.).max(1.);
        let mut at = bounds.min + vec2(18., 14.);
        for (text, font, color, gap) in [
            (&self.title, font("bold", 15.), c.primary, 0.),
            (&self.text, FontId::proportional(14.), c.text, 6.),
        ] {
            if text.is_empty() {
                continue;
            }
            at.y += gap;
            let galley = p.layout(text.clone(), font, color, w);
            let height = galley.size().y;
            if draw {
                p.galley(at, galley, color);
            }
            at.y += height + gap;
        }
        if let Some(link) = &self.href {
            let r = rect(at, w.min(135.), 22.);
            if draw && hit(ui, r.intersect(bounds), &self.id, crate::i18n::tr("Открыть раздел", "Open section")).clicked()
            {
                ui.data_mut(|d| d.insert_temp(Id::new("custom-href"), link.clone()));
            }
            if draw {
                medium(
                    ui,
                    r.left_center(),
                    crate::i18n::tr("Открыть раздел", "Open section"),
                    13.,
                    c.accent,
                    r.width(),
                );
            }
            at.y += r.height();
        }
        at.y - bounds.top() + 14.
    }
}

impl Mora {
    pub(in crate::ui) fn follow_block_link(&mut self, ctx: &Context) {
        let Some(link) = ctx.data_mut(|d| d.remove_temp::<String>(Id::new("custom-href"))) else {
            return;
        };
        let Some(path) = link.strip_prefix("#/") else {
            return;
        };
        let mut parts = path.split(['/', '?']);
        self.shell.full = false;
        match parts.next().unwrap_or("") {
            "" => self.navigate(Page::Home),
            "library" => self.select_list(lists::View::Library),
            "history" => self.select_list(lists::View::History),
            "downloads" => self.select_list(lists::View::Offline),
            "liked" => self.navigate(Page::Favorites),
            "wave" => self.navigate(Page::Online(Catalog::Wave)),
            "search" => self.search_music(),
            "sources" if !path.starts_with("sources/spotify") => self.open_sources(),
            "spotify" | "sources" => self.navigate(Page::Spotify),
            "yandex" => self.navigate(Page::Online(Catalog::Yandex)),
            "soundcloud" => self.navigate(Page::Online(Catalog::SoundCloud)),
            "import" => self.navigate(Page::Import),
            "settings" => self.navigate(Page::Settings),
            "stats" | "statistics" => self.navigate(Page::Stats),
            "room" => self.navigate(Page::Room),
            "playlist" => {
                let id = parts.next().unwrap_or_default();
                if let Some(list) = self.shell.playlists.iter().find(|p| p.id == id) {
                    self.select_list(lists::View::Playlist(list.clone()));
                }
            }
            _ => self.status = crate::i18n::tr("Раздел недоступен в этой версии", "Section unavailable in this version").into(),
        }
    }
}

#[test]
fn desktop_blocks_keep_their_areas_frames_and_internal_links() {
    let c = Config::from_desktop(&serde_json::json!({
        "version":2,
        "blocks":[
            {"id":"custom-note","area":"player","title":"Тест","text":"Описание","href":"#/library"},
            {"id":"custom-note","area":"wave"},
            {"id":"custom-news","area":"sidebar","href":"https://example.invalid"},
            {"id":"custom-other","area":"home","href":"#//example.invalid"},
            {"id":"custom-else","area":"dock"}
        ],
        "frames":{"player":{"custom-note":{"span":7}}},
        "layout":{"controlsOrder":["custom-note","custom-news","transport"]},
        "home":{"hidden":["custom-other"]}
    })).unwrap();
    assert_eq!(c.blocks.len(), 3);
    assert_eq!(c.layout.controls_order[..2], ["custom-note", "transport"]);
    assert_eq!(c.frame(Area::Player, "custom-note").span, Some(7));
    assert_eq!(
        c.custom("custom-note").unwrap().href.as_deref(),
        Some("#/library")
    );
    assert!(c.custom("custom-news").unwrap().href.is_none());
    assert!(c.custom("custom-other").unwrap().href.is_none());
    assert!(!c.home.visible("custom-other"));
}
