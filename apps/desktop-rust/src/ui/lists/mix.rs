//! Native port of packages/core/src/rec/mix-set.ts. Work on occurrence
//! indices, not track IDs, so copies in a playlist stay distinct.
use super::*;
use anyhow::{Context as _, Result, ensure};
use mora_audio::plan::{camelot_compatibility, tempo_relation};
use tokio::sync::oneshot;

#[derive(Clone, Copy, PartialEq, Default)]
enum Character {
    #[default]
    Smooth,
    Build,
    Arc,
}

struct Measured {
    artist: String,
    tempo: Option<f64>,
    folded: Option<f64>,
    key: String,
    energy: Option<f64>,
}

impl From<&Track> for Measured {
    fn from(t: &Track) -> Self {
        let f = t.features.as_ref();
        let tempo = f.and_then(|x| x.bpm).filter(|n| (20.0..=400.0).contains(n));
        let folded = tempo.filter(|_| t.source.mixable()).map(|mut n| {
            while n < 90. {
                n *= 2.;
            }
            while n >= 180. {
                n /= 2.;
            }
            n
        });
        Self {
            artist: t.artist.to_lowercase(),
            tempo,
            folded,
            key: f.and_then(|x| x.camelot.clone()).unwrap_or_default(),
            energy: f.map(|x| x.energy()),
        }
    }
}

fn score(a: &Measured, b: &Measured) -> f64 {
    let tempo = a.tempo.zip(b.tempo).map_or(0.3, |(x, y)| {
        let stretch = tempo_relation(x, y)["stretchPercent"]
            .as_f64()
            .unwrap_or_default();
        (-stretch / 5.).exp()
    });
    let key = camelot_compatibility(&a.key, &b.key)["score"]
        .as_f64()
        .unwrap_or(0.5);
    let energy = a
        .energy
        .zip(b.energy)
        .map_or(0.5, |(x, y)| (1. - (x - y).abs() * 2.).max(0.));
    0.6 * tempo + 0.25 * key + 0.15 * energy
}

fn ordered(items: &[Measured], mode: Character) -> Result<Vec<usize>> {
    ensure!(
        items.len() <= 10_000,
        "{}", crate::i18n::tr("Для одного микса поддерживается до 10 000 позиций", "A mix supports up to 10,000 entries")
    );
    if items.len() < 3 {
        return Ok((0..items.len()).collect());
    }
    let mut order = vec![0];
    let (mut pool, unknown): (Vec<_>, Vec<_>) =
        (1..items.len()).partition(|i| items[*i].folded.is_some());
    let folded = |i: usize| items[i].folded.unwrap();
    pool.sort_by(|a, b| folded(*a).total_cmp(&folded(*b)));
    let (min, max) = items
        .iter()
        .filter_map(|t| t.folded)
        .fold((180_f64, 90_f64), |(lo, hi), b| (lo.min(b), hi.max(b)));
    while !pool.is_empty() {
        let previous = &items[*order.last().unwrap()];
        let target = previous.folded.unwrap_or_else(|| folded(pool[0]));
        let mid = pool.partition_point(|i| folded(*i) < target);
        let start = mid.saturating_sub(48).min(pool.len().saturating_sub(96));
        let progress = order.len() as f64 / items.len() as f64;
        let level = if progress <= 0.65 {
            progress / 0.65
        } else {
            (1. - progress) / 0.35
        };
        let mut best = (start, f64::NEG_INFINITY);
        for (pos, &i) in pool.iter().enumerate().skip(start).take(96) {
            let item = &items[i];
            let mut weight = score(previous, item);
            if !item.artist.is_empty()
                && order
                    .iter()
                    .rev()
                    .take(3)
                    .any(|&j| items[j].artist == item.artist)
            {
                weight -= 0.12;
            }
            if let Some(energy) = item.energy {
                let target = match mode {
                    Character::Smooth => energy,
                    Character::Build => 0.2 + 0.65 * progress,
                    Character::Arc => 0.25 + 0.65 * level,
                };
                weight -= (energy - target).abs() * 0.4;
            }
            if mode == Character::Arc && max - min >= 4. {
                weight -= ((folded(i) - min) / (max - min) - level).abs() * 0.25;
            }
            if weight > best.1 {
                best = (pos, weight);
            }
        }
        order.push(pool.remove(best.0));
    }
    order.extend(unknown);
    Ok(order)
}

#[derive(Default)]
pub(super) struct Mix {
    glass: appearance::glass::Glass,
    source: String,
    count: usize,
    mode: Character,
    pending: Option<oneshot::Receiver<Result<Vec<usize>>>>,
    order: Vec<usize>,
    error: String,
}

impl Mix {
    fn plan(&mut self, ctx: &Context, tracks: &[Track]) {
        self.order.clear();
        self.error.clear();
        let mode = self.mode;
        let items: Vec<_> = tracks.iter().map(Measured::from).collect();
        let (tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        let ctx = ctx.clone();
        tokio::task::spawn_blocking(move || {
            let _ = tx.send(ordered(&items, mode));
            ctx.request_repaint();
        });
    }

    fn poll(&mut self) {
        let Some(rx) = &mut self.pending else { return };
        match rx.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => return,
            Err(_) => self.error = crate::i18n::tr("Подбор порядка прерван", "Ordering interrupted").into(),
            Ok(Err(e)) => self.error = e.to_string(),
            Ok(Ok(order)) => self.order = order,
        }
        self.pending = None;
    }
}

impl Mora {
    pub(in crate::ui) fn start_mix_preview(&mut self, ctx: &Context) {
        let View::Playlist(list) = &self.lists.view else {
            return;
        };
        let mut mix = Mix {
            source: list.id.clone(),
            count: self.results.len(),
            ..Default::default()
        };
        mix.plan(ctx, &self.results);
        self.lists.mix = Some(mix);
    }

    pub(in crate::ui) fn order_playlist(&mut self, list: &Playlist, order: &[usize]) -> Result<()> {
        let ids = order
            .iter()
            .map(|&i| {
                self.results
                    .get(i)
                    .and_then(|t| t.entry.as_ref())
                    .filter(|e| e.playlist == list.id)
                    .map(|e| e.id)
                    .context(crate::i18n::tr("Состав плейлиста изменился", "Playlist contents changed"))
            })
            .collect::<Result<Vec<_>>>()?;
        self.store.reorder_playlist(list, &ids)?;
        *self.results = order.iter().map(|&i| self.results[i].clone()).collect();
        self.filter.clear();
        self.shell.collection = Default::default();
        self.shell.collection.tab = collection::Tab::Playlists;
        self.shell.playlists = self.store.playlists()?;
        Ok(())
    }

    pub(super) fn mix_dialog(&mut self, ctx: &Context) {
        let Some(mut mix) = self.lists.mix.take() else {
            return;
        };
        let View::Playlist(list) = &self.lists.view else {
            return;
        };
        if mix.source != list.id || mix.count != self.results.len() {
            return;
        }
        if mix.glass.prepare(ctx, Id::new("mix-builder"), 10) {
            self.lists.mix = Some(mix);
            return;
        }
        let list = list.clone();
        let c = palette(ctx);
        let mut command = None;
        mix.poll();
        let n = self.results.len();
        let analysed = self
            .results
            .iter()
            .filter(|t| t.features.as_ref().and_then(|f| f.bpm).is_some())
            .count();
        let response = dialog::modal(ctx, Id::new("mix-builder")).show(ctx, |ui| {
            let width = 442.;
            ui.set_width(width);
            dialog::top_wash(ui, width);
            let heading = row(ui, width, 31.);
            display(
                ui,
                heading.left_center(),
                crate::i18n::tr("Собрать микс", "Create mix"),
                21.,
                c.primary,
                width,
            );
            ui.add_space(8.);
            let intro = crate::i18n::tr("Подберём порядок по измеренным BPM, тональности и энергии. Можно изменить порядок в плейлисте или сохранить копию.", "We’ll arrange tracks by measured BPM, key and energy. Reorder the playlist or save a copy.");
            ui.label(RichText::new(intro).size(13.).color(c.text));
            let modes = row(ui, width, 38.);
            for (mode, x, w, name) in [
                (Character::Smooth, 0., 108., crate::i18n::tr("Плавно", "Smooth")),
                (Character::Build, 118., 183., crate::i18n::tr("Нарастание энергии", "Rising energy")),
                (Character::Arc, 311., 131., crate::i18n::tr("Дуга сета", "Set arc")),
            ] {
                let r = rect(modes.min + vec2(x, 2.), w, 34.);
                if solid_button(ui, r, name, "", name, mix.mode == mode, true) && mix.mode != mode {
                    mix.mode = mode;
                    mix.plan(ctx, &self.results);
                }
            }
            ui.weak(crate::i18n::format_tr!("С анализом {analysed} из {n}. Первый трек остаётся на месте.", "Analyzed {analysed} of {n}. The first track stays in place."
            ));
            if !mix.error.is_empty() {
                ui.colored_label(rgb(0xfa887a), &mix.error);
            }
            if mix.pending.is_some() {
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.label(crate::i18n::tr("Собираем порядок…", "Ordering tracks…"));
                });
            } else {
                ScrollArea::vertical()
                    .max_height((ctx.screen_rect().height() - 342.).clamp(72., 350.))
                    .show(ui, |ui| {
                        let w = ui.available_width();
                        for (n, &i) in mix.order.iter().take(30).enumerate() {
                            let t = &self.results[i];
                            let r = row(ui, w, 42.);
                            if !ui.is_rect_visible(r) {
                                continue;
                            }
                            label(ui, r.left_center(), &(n + 1).to_string(), 12., c.muted, 24.);
                            self.cover(ui, t, r.min + vec2(25., 3.), 36.);
                            let p = r.left_center() + vec2(71., 0.);
                            medium(ui, p - vec2(0., 9.), &t.title, 14., c.primary, w - 203.);
                            label(ui, p + vec2(0., 10.), &t.artist, 12., c.text, w - 203.);
                            let detail = t
                                .features
                                .as_ref()
                                .and_then(|f| {
                                    let mut value = format!("{:.0} BPM", f.bpm?);
                                    if let Some(key) = &f.camelot {
                                        value.push_str(" · ");
                                        value.push_str(key);
                                    }
                                    Some(value)
                                })
                                .unwrap_or_else(|| crate::i18n::tr("Без анализа", "Not analyzed").into());
                            ui.painter().text(
                                r.right_center() - vec2(8., 0.),
                                Align2::RIGHT_CENTER,
                                detail,
                                FontId::proportional(12.),
                                c.text,
                            );
                        }
                        if n > 30 {
                            ui.weak(crate::i18n::format_tr!("Ещё {} треков в миксе", "{} more tracks in mix", n - 30));
                        }
                    });
            }
            let actions = row(ui, width, 42.);
            for (i, x, w, text) in [
                (0, 0., 144., crate::i18n::tr("Уложить в DJ-сет", "Arrange DJ set")),
                (1, 151., 146., crate::i18n::tr("Сохранить копию", "Save copy")),
                (2, 304., 138., crate::i18n::tr("Слушать микс", "Play mix")),
            ] {
                if i == 0 && !list.native {
                    continue;
                }
                if solid_button(
                    ui,
                    rect(actions.min + vec2(x, 0.), w, 42.),
                    text,
                    "",
                    text,
                    i == 2,
                    !mix.order.is_empty(),
                ) {
                    command = Some(i);
                }
            }
        });
        if response.should_close() {
            return;
        }
        if let Some(command) = command {
            let result = if command == 0 {
                self.order_playlist(&list, &mix.order)
            } else {
                let tracks: Vec<_> = mix.order.iter().map(|&i| self.results[i].clone()).collect();
                if command == 1 {
                    self.store
                        .append_playlist(None, &crate::i18n::format_tr!("{} · Микс", "{} · Mix", list.name), &tracks)
                        .map(|id| self.open_list(&id))
                } else {
                    self.player.start(tracks, 0);
                    self.player.shuffled = false;
                    Ok(())
                }
            };
            match result {
                Ok(()) => return,
                Err(e) => mix.error = e.to_string(),
            }
        }
        self.lists.mix = Some(mix);
    }
}

#[test]
fn mix_shapes_keep_the_head_unknown_tail_and_every_occurrence() {
    let item = |bpm: f64, energy| Measured {
        artist: String::new(),
        tempo: Some(bpm),
        folded: Some(bpm),
        key: "8A".into(),
        energy: Some(energy),
    };
    let unknown = || {
        Measured::from(&Track::new(
            "no".into(),
            library::Source::File("x".into()),
            String::new(),
        ))
    };
    let list = [
        item(111., 0.4),
        unknown(),
        item(138., 0.9),
        item(112., 0.4),
        unknown(),
        item(118., 0.5),
    ];
    for mode in [Character::Smooth, Character::Build, Character::Arc] {
        let order = ordered(&list, mode).unwrap();
        assert_eq!(order, [0, 3, 5, 2, 1, 4]);
    }
    assert_eq!(ordered(&[], Character::Arc).unwrap(), Vec::<usize>::new());
}
