use super::Track;
use std::{
    ops::{Deref, DerefMut},
    sync::atomic::{AtomicU64, Ordering},
};

// Invalidate derived views on mutable access, including edits that preserve the row count.
// Only the two UI lists need this. Queue tracks and temporary search pages stay plain Vecs.
#[derive(Default)]
pub struct TrackList {
    items: Vec<Track>,
    revision: u64,
}

fn next_revision() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

impl TrackList {
    pub fn revision(&self) -> u64 {
        self.revision
    }
}

impl From<Vec<Track>> for TrackList {
    fn from(items: Vec<Track>) -> Self {
        Self {
            items,
            revision: next_revision(),
        }
    }
}

impl Deref for TrackList {
    type Target = Vec<Track>;

    fn deref(&self) -> &Self::Target {
        &self.items
    }
}

impl DerefMut for TrackList {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.revision = next_revision();
        &mut self.items
    }
}

impl AsRef<[Track]> for TrackList {
    fn as_ref(&self) -> &[Track] {
        self
    }
}

impl AsMut<[Track]> for TrackList {
    fn as_mut(&mut self) -> &mut [Track] {
        self
    }
}

impl<'a> IntoIterator for &'a TrackList {
    type Item = &'a Track;
    type IntoIter = std::slice::Iter<'a, Track>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl<'a> IntoIterator for &'a mut TrackList {
    type Item = &'a mut Track;
    type IntoIter = std::slice::IterMut<'a, Track>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter_mut()
    }
}

#[test]
fn idle_player_ticks_keep_the_view_and_mutable_slices_invalidate_it() {
    let store = crate::store::Store::open(None).unwrap();
    let mut player = crate::Playback::new(&serde_json::Value::Null);
    let mut library = TrackList::default();
    let initial = library.revision();
    player.tick(&store, &mut library);
    assert_eq!(library.revision(), initial);
    library.push(Track::new(
        "one".into(),
        super::Source::File("test.wav".into()),
        "A".into(),
    ));
    let inserted = library.revision();
    assert_ne!(inserted, initial);
    library.as_mut()[0].duration = 10.;
    assert_ne!(library.revision(), inserted);
    assert_eq!(library.as_ref()[0].duration, 10.);
}
