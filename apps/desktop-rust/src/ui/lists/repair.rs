use super::*;
use crate::{i18n::tr, library::Source};
use tokio::sync::mpsc;

pub(super) struct Repair {
    pending: mpsc::Receiver<(Track, Option<Track>)>,
    found: Vec<(Track, Track)>,
    remaining: usize,
    missing: usize,
}

impl Mora {
    pub(in crate::ui) fn source_changed(&mut self, target: &Track, bound: bool) {
        self.player.alternatives.remove(&target.id);
        if let Some(session) = self.player.local.as_mut() {
            session.version_changed(&target.id);
        }
        if let Source::File(path) = &target.source {
            let available = bound || path.is_file();
            for entry in self
                .tracks
                .iter_mut()
                .chain(&mut self.results)
                .filter(|t| t.id == target.id)
            {
                entry.available = available;
            }
        }
    }

    pub(in crate::ui) fn repair_bar(&mut self, ui: &mut Ui) {
        let player = &self.player;
        let needs_repair = |t: &&Track| {
            t.collected()
                && matches!(
                    t.source,
                    Source::File(_)
                        | Source::Remote(
                            Catalog::SoundCloud
                                | Catalog::YouTube
                                | Catalog::Music
                                | Catalog::Yandex,
                            _
                        )
                )
                && (!t.available
                    || player.unavailable_ids.contains(&t.id)
                    || player.alternatives.contains_key(&t.id))
        };
        let mut job = self.lists.repair.take();
        if job.is_none() {
            if !self.tracks.iter().any(|t| needs_repair(&t)) {
                return;
            }
            ui.add_space(12.);
            let clicked = ui
                .button(tr(
                    "Подобрать источники для недоступных треков",
                    "Find sources for unavailable tracks",
                ))
                .clicked();
            ui.weak(tr("Поиск передаст названия и исполнителей в музыкальные сервисы. Совпадения можно проверить до сохранения.",
                       "Search sends titles and artists to music services. Review matches before saving."));
            if !clicked {
                return;
            }
            let items: Vec<_> = self
                .tracks
                .iter()
                .filter(needs_repair)
                .filter(|t| matches!(self.store.has_version(t), Ok(false)))
                .map(|t| {
                    (
                        t.clone(),
                        player
                            .alternatives
                            .get(&t.id)
                            .map(|alt| alt.as_ref().clone()),
                    )
                })
                .collect();
            let accounts = self.store.accounts.clone();
            let (tx, pending) = mpsc::channel(8);
            job = Some(Repair {
                pending,
                remaining: items.len(),
                found: vec![],
                missing: 0,
            });
            tokio::spawn(async move {
                for (track, ready) in items {
                    let alternative = match ready {
                        Some(t) => Some(t),
                        None => tokio::select! {
                            _ = tx.closed() => return,
                            result = catalog::alternatives::find(&track, &accounts) => result,
                        },
                    };
                    if tx.send((track, alternative)).await.is_err() {
                        break;
                    }
                }
            });
        }
        let mut job = job.unwrap();
        while let Ok((t, result)) = job.pending.try_recv() {
            job.remaining -= 1;
            if let Some(alt) = result {
                job.found.push((t, alt));
            } else {
                job.missing += 1;
            }
        }
        if job.pending.is_closed() {
            job.remaining = 0;
        }
        if job.remaining > 0 {
            ui.ctx().request_repaint_after(Duration::from_millis(150));
        }
        ui.add_space(14.);
        let mut close = false;
        ui.horizontal_wrapped(|ui| {
            ui.strong(crate::i18n::format_tr!(
                "На проверку {} · Осталось {} · Нет совпадений {}",
                "Review {} · Remaining {} · Unmatched {}",
                job.found.len(),
                job.remaining,
                job.missing
            ));
            close = ui
                .button(if job.remaining > 0 {
                    tr("Отменить", "Cancel")
                } else {
                    tr("Готово", "Done")
                })
                .clicked();
        });
        let mut save = None;
        ScrollArea::vertical()
            .id_salt("repair-list")
            .max_height(225.)
            .show(ui, |ui| {
                for (i, r) in visible_rows(ui, ui.available_width(), job.found.len(), 52.) {
                    let (t, alt) = &job.found[i];
                    let c = palette(ui.ctx());
                    let x = r.left_center() + vec2(6., 0.);
                    bold(
                        ui,
                        x - vec2(0., 10.),
                        &format!("{} · {}", t.artist, t.title),
                        13.,
                        c.primary,
                        r.width() - 130.,
                    );
                    let Source::Remote(src, _) = alt.source else {
                        continue;
                    };
                    label(
                        ui,
                        x + vec2(0., 10.),
                        &format!(
                            "{} · {} · {} · {}",
                            src.name(),
                            alt.artist,
                            alt.title,
                            time(alt.duration)
                        ),
                        12.,
                        c.text,
                        r.width() - 130.,
                    );
                    let button =
                        Rect::from_center_size(r.right_center() - vec2(57., 0.), vec2(110., 30.));
                    if solid_button(
                        ui,
                        button,
                        &format!("save-repair-{i}"),
                        icon::CHECK,
                        tr("Сохранить", "Save"),
                        false,
                        true,
                    ) {
                        save = Some(i);
                    }
                }
            });
        if let Some(i) = save {
            let (track, alt) = &job.found[i];
            if !self
                .tracks
                .iter()
                .any(|t| t.id == track.id && t.source == track.source)
                || !matches!(self.store.has_version(track), Ok(false))
            {
                job.found.remove(i);
            } else if let Err(e) = self.store.bind_version(track, Some(alt)) {
                self.player.error = e.to_string();
            } else {
                self.source_changed(track, true);
                self.player.unavailable_ids.remove(&track.id);
                job.found.remove(i);
            }
        }
        ui.add_space(8.);
        if !close {
            self.lists.repair = Some(job);
        }
    }
}
