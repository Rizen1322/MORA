use super::*;
use crate::spotify::Repeat;
use rand::seq::SliceRandom;

pub enum Edit {
    Move(usize, usize),
    Remove(usize),
    Clear,
    Undo,
}

// Offsets are relative to the upcoming queue. History can be trimmed and
// radio can append tracks while the same entry is still playing.
pub(super) enum Undo {
    Move(usize, usize),
    Insert(usize, Box<Track>),
    Clear {
        tracks: Vec<Track>,
        radio: Option<Box<crate::radio::Session>>,
        tail: Option<Box<crate::spotify::Tail>>,
        auto_radio_checked: bool,
    },
}

fn move_track(tracks: &mut [Track], from: usize, to: usize) {
    if from < to {
        tracks[from..=to].rotate_left(1);
    } else {
        tracks[to..=from].rotate_right(1);
    }
}

pub fn next_index(queue: &[Track], index: usize, repeat: Repeat, manual: bool) -> Option<usize> {
    if repeat == Repeat::One && !manual && queue.get(index)?.reaction >= 0 {
        return Some(index);
    }
    let wrap = if repeat == Repeat::All {
        (index + 1).min(queue.len())
    } else {
        0
    };
    (index + 1..queue.len())
        .chain(0..wrap)
        .find(|&i| queue[i].reaction >= 0)
}

impl Playback {
    pub fn jump(&mut self, i: usize) {
        self.switch_to(i, "skip");
    }
    pub(super) fn switch_to(&mut self, i: usize, reason: &'static str) {
        let Some(t) = self.queue.get(i) else { return };
        if self.local.as_mut().is_some_and(|session| session.use_preload(i, t)) {
            self.record(reason);
        } else {
            self.leave_current(&t.source.clone(), reason);
        }
        self.select(i);
    }
    pub fn external_queue(&self) -> Option<&str> {
        if !self.streaming() || self.dormant {
            return None;
        }
        if let Some(remote) = self.remote() {
            return Some(&remote.device.id);
        }
        self.native()
            .filter(|n| n.active && n.connected() && n.queue_end.is_none())
            .map(|n| n.device_id.as_str())
    }
    pub fn can_edit(&self) -> bool {
        self.current().is_some()
            && (!self.streaming()
                || self.dormant
                || (self.external_queue().is_none()
                    && self
                        .spotify
                        .as_ref()
                        .is_some_and(|s| !s.shuffle && s.repeat == Repeat::Off)))
            && self.local.as_ref().is_none_or(|s| !s.transitioning)
    }
    pub(crate) fn sync_order(&mut self) {
        self.queue_dirty = true;
        if !self.streaming() || self.dormant {
            return;
        }
        if let Some(native) = self.spotify.as_mut().and_then(|s| s.native.as_mut())
            && let Err(e) = native.edit_queue(
                &self.queue,
                self.index,
                (1000. * self.pos).round() as u32,
                !self.paused,
            )
        {
            self.error = crate::i18n::format_tr!("Не удалось обновить очередь Spotify · {e}", "Could not refresh Spotify queue · {e}");
        }
    }
    pub fn can_undo(&self) -> bool {
        self.undo.is_some()
    }
    pub fn edit(&mut self, op: Edit) {
        if !self.can_edit() {
            return;
        }
        let next = self.index + 1;
        let upcoming = next..self.queue.len();
        self.undo = match op {
            Edit::Move(i, j) if upcoming.contains(&i) && upcoming.contains(&j) && i != j => {
                move_track(&mut self.queue, i, j);
                Some(Undo::Move(j - next, i - next))
            }
            Edit::Remove(i) if upcoming.contains(&i) => {
                Some(Undo::Insert(i - next, Box::new(self.queue.remove(i))))
            }
            Edit::Clear if !upcoming.is_empty() => Some(Undo::Clear {
                tracks: self.queue.split_off(next),
                radio: self.radio.take().map(Box::new),
                tail: self.tail.take().map(Box::new),
                auto_radio_checked: std::mem::replace(&mut self.auto_radio_checked, true),
            }),
            Edit::Undo => {
                match self.undo.take() {
                    Some(Undo::Move(i, j)) if i.max(j) < upcoming.len() => {
                        move_track(&mut self.queue[next..], i, j);
                    }
                    Some(Undo::Insert(i, t)) if i <= upcoming.len() => {
                        self.queue.insert(next + i, *t);
                    }
                    Some(Undo::Clear {
                        tracks,
                        radio,
                        tail,
                        auto_radio_checked,
                    }) => {
                        self.queue.splice(next..next, tracks);
                        self.radio = radio.map(|r| *r);
                        self.tail = tail.map(|t| *t);
                        self.auto_radio_checked = auto_radio_checked;
                    }
                    _ => return,
                }
                None
            }
            _ => return,
        };
        self.sync_order();
    }
    pub(crate) fn replace_device_queue(&mut self, tracks: Vec<Track>) {
        self.undo = None;
        self.queue.truncate(self.index + 1);
        self.queue.extend(tracks);
        self.tail = None;
        self.queue_dirty = true;
    }
    pub(crate) fn clear_recommendations(&mut self) {
        self.undo = None;
        self.queue_dirty = true;
        let mut i = 0;
        self.queue.retain(|t| {
            let keep = i <= self.index || t.queued_by_user;
            i += 1;
            keep
        });
        if let Some(local) = &mut self.local {
            local.discard_preload();
        }
    }

    pub fn enqueue(&mut self, mut t: Track, next: bool) {
        self.undo = None;
        self.queue_dirty = true;
        t.clear_queue_context();
        t.queued_by_user = true;
        if self.current().is_none() {
            self.start(vec![t], 0);
        } else if next && self.can_edit() {
            self.queue.insert(self.index + 1, t);
            self.sync_order();
        } else {
            self.queue.push(t);
        }
    }
    pub fn shuffle(&mut self) {
        if !self.can_edit()
            || self.radio.as_ref().is_some_and(|r| !r.starting())
            || (self.streaming() && self.native().is_some_and(|n| n.connected()))
        {
            return;
        }
        self.undo = None;
        if self.shuffled {
            let rank = self.queue[self.index].original_index;
            let added_before = self.queue[..self.index]
                .iter()
                .filter(|t| t.original_index.is_none())
                .count();
            self.queue
                .sort_by_key(|t| t.original_index.unwrap_or(usize::MAX));
            self.index = self
                .queue
                .iter()
                .position(|t| t.original_index == rank)
                .unwrap()
                + if rank.is_none() { added_before } else { 0 };
            if let Some(session) = &mut self.local {
                session.relocate(self.index);
            }
        } else {
            for (i, t) in self.queue.iter_mut().enumerate() {
                t.original_index = Some(i);
            }
            self.queue[self.index + 1..].shuffle(&mut rand::rng());
        }
        self.shuffled = !self.shuffled;
        self.queue_dirty = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn player() -> Playback {
        let mut p = Playback::new(&Value::Null);
        p.start(
            (0..6)
                .map(|i| {
                    Track::new(
                        i.to_string(),
                        Source::File(format!("{i}").into()),
                        i.to_string(),
                    )
                })
                .collect(),
            1,
        );
        p
    }
    #[test]
    fn manual_next_ignores_repeat_one_and_dislikes_never_autoplay() {
        let mut p = player();
        p.queue[2].reaction = -1;
        assert_eq!(next_index(&p.queue, 1, Repeat::Off, false), Some(3));
        assert_eq!(next_index(&p.queue, 1, Repeat::One, false), Some(1));
        assert_eq!(next_index(&p.queue, 1, Repeat::One, true), Some(3));
        assert_eq!(next_index(&p.queue, 5, Repeat::All, false), Some(0));
        assert_eq!(next_index(&p.queue, 5, Repeat::Off, false), None);
        assert_eq!(next_index(&p.queue[..1], 0, Repeat::All, false), Some(0));
        for t in &mut p.queue {
            t.reaction = -1;
        }
        assert_eq!(next_index(&p.queue, 1, Repeat::All, false), None);
    }
    #[test]
    fn undo_preserves_live_metadata_and_tracks_added_by_radio() {
        let mut p = player();
        p.edit(Edit::Remove(3));
        p.queue[1].reaction = 1;
        p.queue[3].duration = 42.;
        let mut added = p.queue[0].clone();
        added.id = "new".into();
        p.queue.push(added);
        p.edit(Edit::Undo);
        assert_eq!(p.queue[1].reaction, 1);
        assert_eq!(p.queue[3].id, "3");
        assert_eq!(p.queue[4].duration, 42.);
        assert_eq!(p.queue.last().unwrap().id, "new");

        p.edit(Edit::Move(2, 4));
        p.queue[4].reaction = -1;
        p.edit(Edit::Undo);
        assert_eq!(p.queue[2].id, "2");
        assert_eq!(p.queue[2].reaction, -1);
    }

    #[test]
    fn inverse_edit_survives_history_trimming_but_not_a_device_replacement() {
        let mut p = player();
        p.edit(Edit::Move(5, 2));
        p.queue.drain(..1);
        p.index -= 1;
        p.edit(Edit::Undo);
        assert_eq!(
            p.queue.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["1", "2", "3", "4", "5"]
        );
        p.edit(Edit::Clear);
        let external = p.queue[0].clone();
        p.replace_device_queue(vec![external]);
        assert!(!p.can_undo());
        p.edit(Edit::Undo);
        assert_eq!(p.queue.len(), 2);
    }

    #[test]
    fn undo_clear_restores_radio_without_replacing_the_current_track() {
        let mut p = player();
        p.radio = Some(crate::radio::Session::new(Default::default()));
        p.edit(Edit::Clear);
        assert_eq!(p.queue.len(), 2);
        assert!(p.radio.is_none());
        p.queue[1].duration = 35.;
        p.edit(Edit::Undo);
        assert!(p.radio.is_some());
        assert!(!p.auto_radio_checked);
        assert_eq!(p.queue[1].duration, 35.);
        assert_eq!(p.queue.len(), 6);
    }

    #[test]
    fn restore_order_preserves_duplicate_occurrences_and_undo_expires_when_playing() {
        let mut p = player();
        p.queue[4] = p.queue[1].clone();
        p.shuffle();
        let i = p
            .queue
            .iter()
            .position(|t| t.original_index == Some(4))
            .unwrap();
        p.jump(i);
        let added = p.queue[0].clone();
        p.enqueue(added, false);
        p.shuffle();
        assert_eq!(p.index, 4);
        assert_eq!(p.queue.len(), 7);
        p.edit(Edit::Remove(5));
        assert_eq!(p.queue[5].id, "0");
        p.edit(Edit::Undo);
        assert_eq!(p.queue[5].id, "5");
        p.edit(Edit::Move(6, 5));
        p.jump(5);
        assert!(!p.can_undo());
        assert_eq!(p.current().unwrap().id, "0");
    }
}
