use super::config::{Area, Config};
use eframe::egui::{Rect, Vec2, pos2, vec2};
use serde::{Deserialize, Serialize};

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::ui) struct BlockFrame {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub row: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u16>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub fixed_height: bool,
}

impl BlockFrame {
    fn normalize(&mut self, area: Area) {
        if area == Area::Dock || area == Area::Sidebar {
            self.column = None;
            self.row = None;
            self.span = if area == Area::Dock {
                self.span.map(|n| n.clamp(6, 18))
            } else {
                None
            };
        } else {
            self.span = self.span.map(|s| s.clamp(2, 12));
            self.column = self
                .column
                .map(|n| n.clamp(1, 13 - self.span.unwrap_or(12)));
            self.row = self.row.map(|n| n.clamp(1, 48));
        }
        self.height = self
            .height
            .filter(|h| *h > 0 && area != Area::Dock)
            .map(|h| h.min(1200));
        self.fixed_height &= self.height.is_some();
    }

    pub fn width(self, area: Area, key: &str) -> u8 {
        self.span.unwrap_or(match (area, key) {
            (Area::Home, "featured") => 8,
            (Area::Home, "waveShortcut") => 4,
            (Area::Wave, "source" | "tuning") => 5,
            (Area::Wave, "onAir" | "upNext") => 7,
            _ => 12,
        })
    }

    pub fn size(self, intrinsic: f32) -> f32 {
        match self.height {
            Some(h) if self.fixed_height => h as f32,
            Some(h) => (h as f32).max(intrinsic),
            None => intrinsic,
        }
    }

    pub fn pixels(self, width: f32, gap: f32) -> f32 {
        ((width + gap) * self.span.unwrap_or(12) as f32 / 12. - gap).max(1.)
    }
}

impl Config {
    pub(super) fn unpin_rows(&mut self, area: Area) {
        if let Some(frames) = self.frames.get_mut(&area) {
            for frame in frames.values_mut() {
                frame.row = None;
                frame.column = None;
            }
        }
    }

    pub fn normalize_frames(&mut self) {
        self.frames.retain(|area, frames| {
            frames.retain(|key, f| {
                f.normalize(*area);
                *f != BlockFrame::default()
                    && (area.blocks().iter().any(|(id, _)| id == key)
                        || self.blocks.iter().any(|b| b.area == *area && b.id == *key))
            });
            !frames.is_empty()
        });
    }

    pub fn frame(&self, area: Area, key: &str) -> BlockFrame {
        self.frames
            .get(&area)
            .and_then(|f| f.get(key))
            .copied()
            .unwrap_or_default()
    }

    pub fn set_frame(&mut self, area: Area, key: &str, frame: BlockFrame) {
        self.frames
            .entry(area)
            .or_default()
            .insert(key.into(), frame);
        self.normalize_frames();
    }

    pub fn grid_rects<'a>(
        &self,
        area: Area,
        keys: impl IntoIterator<Item = &'a str>,
        width: f32,
        gap: Vec2,
        measure: impl Fn(&str, f32) -> f32,
    ) -> (Vec<(&'a str, Rect)>, f32) {
        let cells = self.grid(area, keys);
        let mut blocks = Vec::with_capacity(cells.len());
        let mut y = 0.;
        let pitch = (width + gap.x) / 12.;
        for line in cells.chunk_by(|a, b| a.1.row == b.1.row) {
            let mut height = 0_f32;
            for &(id, f) in line {
                let x = (f.column.unwrap_or(1) - 1) as f32 * pitch;
                let w = f.pixels(width, gap.x);
                let h = f.size(measure(id, w)).max(30.);
                blocks.push((id, Rect::from_min_size(pos2(x, y), vec2(w, h))));
                height = height.max(h);
            }
            y += height + gap.y;
        }
        (blocks, (y - gap.y).max(0.))
    }

    // Reserve explicitly placed blocks before flowing the remainder through
    // the same 12-column row masks as responsive-layout.ts.
    pub fn grid<'a>(
        &self,
        area: Area,
        keys: impl IntoIterator<Item = &'a str>,
    ) -> Vec<(&'a str, BlockFrame)> {
        let mut blocks: Vec<_> = keys.into_iter().map(|k| (k, self.frame(area, k))).collect();
        let mut occupied = vec![0u16; 49 + blocks.len()];
        for explicit in [true, false] {
            let mut cursor = 1;
            for (key, f) in &mut blocks {
                if f.row.is_some() != explicit {
                    continue;
                }
                let span = f.width(area, key);
                let last = 13 - span;
                let start = f.column.unwrap_or(1).min(last);
                let end = if f.column.is_some() { start } else { last };
                let mask = (1u16 << span) - 1;
                let mut row = f.row.unwrap_or(cursor);
                loop {
                    let taken = &mut occupied[row as usize];
                    if let Some(col) = (start..=end).find(|c| *taken & (mask << (*c - 1)) == 0) {
                        *taken |= mask << (col - 1);
                        f.row = Some(row);
                        f.column = Some(col);
                        f.span = Some(span);
                        cursor = row;
                        break;
                    }
                    row += 1;
                }
            }
        }
        blocks.sort_by_key(|(_, f)| (f.row, f.column));
        blocks
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grid_reserves_explicit_placements_before_automatic_rows() {
        let mut cfg = Config::default();
        cfg.set_frame(
            Area::Home,
            "liked",
            BlockFrame {
                span: Some(8),
                column: Some(5),
                row: Some(1),
                ..Default::default()
            },
        );
        let cells = cfg.grid(
            Area::Home,
            ["waveShortcut", "featured", "liked", "greeting"],
        );
        let positions: Vec<_> = cells
            .iter()
            .map(|(key, f)| (*key, f.row.unwrap(), f.column.unwrap(), f.span.unwrap()))
            .collect();
        assert_eq!(
            positions,
            [
                ("waveShortcut", 1, 1, 4),
                ("liked", 1, 5, 8),
                ("featured", 2, 1, 8),
                ("greeting", 3, 1, 12)
            ]
        );
    }

    #[test]
    fn invalid_frame_sizes_cannot_escape_grid() {
        let mut cfg = Config::default();
        let frame = BlockFrame {
            row: Some(0),
            span: Some(100),
            column: Some(12),
            height: Some(1220),
            fixed_height: true,
        };
        cfg.set_frame(Area::Player, "meta", frame);
        let f = cfg.frame(Area::Player, "meta");
        assert_eq!(
            (f.span, f.column, f.height, f.row),
            (Some(12), Some(1), Some(1200), Some(1))
        );
        cfg.set_frame(Area::Dock, "track", frame);
        let f = cfg.frame(Area::Dock, "track");
        assert_eq!(
            (f.span, f.column, f.height, f.row),
            (Some(18), None, None, None)
        );
    }
}
