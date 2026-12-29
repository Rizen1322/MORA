use super::*;
use crate::{player::Playback, radio};
use std::collections::{HashMap, HashSet};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QueueItem<'a> {
    track_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    queued_by_user: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    heard: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    playlist_entry: Option<&'a library::Occurrence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rank: Option<Option<usize>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    track: Option<&'a Track>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QueueSnapshot<'a> {
    entry_version: u8,
    items: Vec<QueueItem<'a>>,
    index: usize,
    position: f32,
    repeat: crate::spotify::Repeat,
    shuffle: bool,
    radio: Option<&'a radio::Choice>,
}

impl Store {
    pub fn save_queue(&self, p: &Playback, library: &[Track]) -> Result<()> {
        let known: HashSet<_> = library
            .iter()
            .filter(|t| t.collected())
            .map(|t| t.id.as_str())
            .collect();
        let items = p
            .queue
            .iter()
            .map(|t| QueueItem {
                track_id: &t.id,
                queued_by_user: t.queued_by_user.then_some(true),
                heard: t.heard.then_some(true),
                playlist_entry: t.entry.as_ref(),
                rank: p.shuffled.then_some(t.original_index),
                // Search results are playable without adding them to the library.
                track: (!known.contains(t.id.as_str())
                    || matches!(t.source, Source::File(_)) && t.id.starts_with("file:"))
                .then_some(t),
            })
            .collect();
        let data = QueueSnapshot {
            entry_version: 2,
            items,
            index: p.index,
            position: p.pos,
            repeat: p.repeat,
            shuffle: p.shuffled,
            radio: p
                .radio
                .as_ref()
                .filter(|r| !r.starting())
                .map(|r| &r.choice),
        };
        self.db.execute(
            "INSERT OR REPLACE INTO kv VALUES('queue',?)",
            [serde_json::to_string(&data)?],
        )?;
        Ok(())
    }

    pub fn restore_queue(&self, p: &mut Playback, library: &[Track]) -> Result<()> {
        let mut data = Value::Null;
        for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
            let raw: Option<String> = db
                .query_row("SELECT value FROM kv WHERE key='queue'", [], |r| r.get(0))
                .optional()?;
            if let Some(raw) = raw
                && let Ok(saved) = serde_json::from_str::<Value>(&raw)
                && saved["items"].is_array()
            {
                data = saved;
                break;
            }
        }
        let Some(items) = data["items"].as_array() else {
            return Ok(());
        };
        let mut known: HashMap<_, _> = library.iter().map(|t| (t.id.as_str(), t)).collect();
        // Search and radio queue entries can have saved=0 and no play history.
        let missing: Vec<_> = items
            .iter()
            .filter(|item| item["track"].is_null())
            .filter_map(|item| item["trackId"].as_str())
            .filter(|id| !known.contains_key(id))
            .map(str::to_owned)
            .collect();
        let extra = if !missing.is_empty()
            && let (Some(db), Some(dir)) = (&self.legacy, &self.dir)
            && playlists::has_table(db, "tracks")?
        {
            library::read_legacy(db, dir, Some(&missing))?
        } else {
            Vec::new()
        };
        for t in &extra {
            known.entry(&t.id).or_insert(t);
        }
        let original: HashMap<_, _> = data["originalOrder"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(i, e)| Some((e["entryId"].as_str()?, i)))
            .collect();
        let selected = data["index"].as_u64().unwrap_or(0) as usize;
        let mut index = 0;
        let mut position = 0.;
        let mut queue = vec![];
        for (i, item) in items.iter().enumerate() {
            let Some(id) = item["trackId"].as_str() else {
                continue;
            };
            let Some(mut t) = known
                .get(id)
                .copied()
                .cloned()
                .or_else(|| {
                    let t: Track = serde_json::from_value(item["track"].clone()).ok()?;
                    if matches!(&t.source,Source::File(path) if !path.is_file()) {
                        return None;
                    }
                    (t.id == id).then_some(t)
                })
                .or_else(|| crate::spotify::reference(id.strip_prefix("spotify:track:")?))
            else {
                continue;
            };
            t.entry = serde_json::from_value::<library::Occurrence>(item["playlistEntry"].clone())
                .ok()
                .and_then(|mut entry| {
                    // Earlier native previews saved raw positive ids for old
                    // tracks and negated Spotify references.
                    if data["entryVersion"].is_null() && !entry.playlist.starts_with("native:") {
                        entry.id = if entry.id > 0 {
                            playlists::legacy_id(entry.id)?
                        } else {
                            playlists::legacy_id(entry.id.checked_neg()?)? + 1
                        };
                    }
                    Some(entry)
                })
                .or_else(|| {
                    Some(library::Occurrence {
                        playlist: item["sourcePlaylistId"].as_str()?.to_owned(),
                        id: playlists::legacy_id(item["playlistEntryId"].as_i64()?)?,
                    })
                });
            t.heard = item["heard"] == true;
            t.queued_by_user = item["queuedByUser"] == true || item["origin"] == "user";
            if !t.available {
                continue;
            }
            t.original_index = item["rank"]
                .as_u64()
                .map(|n| n as usize)
                .or_else(|| original.get(item["entryId"].as_str()?).copied());
            if i < selected {
                index += 1;
            }
            if i == selected {
                position = data["position"].as_f64().unwrap_or(0.).max(0.) as f32;
                if !position.is_finite() || (t.duration > 0. && position >= t.duration) {
                    position = 0.;
                }
            }
            queue.push(t);
        }
        if queue.is_empty() {
            return Ok(());
        }
        p.index = index.min(queue.len() - 1);
        p.queue = queue;
        p.pos = position;
        p.repeat = serde_json::from_value(data["repeat"].clone()).unwrap_or_default();
        p.shuffled = data["shuffle"] == true;
        p.radio = serde_json::from_value(data["radio"].clone())
            .ok()
            .map(radio::Session::new);
        // A saved queue is inert until the user presses play, including for online providers.
        p.dormant = true;
        p.paused = true;
        Ok(())
    }
}

#[test]
fn paused_queue_persists_reorder_and_repeat_without_a_cursor_change() {
    let mut m = crate::Mora::from_store(Store::open(None).unwrap(), String::new(), []);
    *m.tracks = ["a", "b", "c"]
        .map(|id| Track::new(id.into(), Source::File("fixture.wav".into()), id.into()))
        .to_vec();
    m.player.queue = m.tracks.clone();
    m.player.paused = true;
    m.maybe_save_queue(true);
    m.player.edit(crate::player::Edit::Move(2, 1));
    m.queue_saved.at -= std::time::Duration::from_secs(1);
    m.maybe_save_queue(false);
    let mut fresh = Playback::new(&Value::Null);
    m.store.restore_queue(&mut fresh, &m.tracks).unwrap();
    assert_eq!(fresh.queue[1].id, "c");
    m.player.repeat = crate::spotify::Repeat::All;
    m.queue_saved.at -= std::time::Duration::from_secs(1);
    m.maybe_save_queue(false);
    m.store.restore_queue(&mut fresh, &m.tracks).unwrap();
    assert_eq!(fresh.repeat, m.player.repeat);
}

#[test]
fn restored_queue_keeps_cursor_and_duplicates_without_a_session_or_credentials() {
    let store = Store::open(None).unwrap();
    let mut p = Playback::new(&Value::Null);
    let mut t = Track::new(
        "x".into(),
        Source::Spotify("spotify:track:fixture".into()),
        "test".into(),
    );
    t.duration = 30.;
    p.queue = vec![t.clone(), t.clone()];
    p.queue[0].heard = true;
    p.queue[1].queued_by_user = true;
    p.index = 1;
    p.pos = 12.25;
    p.repeat = crate::spotify::Repeat::One;
    store.save_queue(&p, &[]).unwrap();
    let mut fresh = Playback::new(&Value::Null);
    store.restore_queue(&mut fresh, &[]).unwrap();
    assert!(fresh.dormant && fresh.paused && !fresh.loading());
    assert_eq!(fresh.repeat, p.repeat);
    assert_eq!(fresh.index, 1);
    assert_eq!(fresh.queue.len(), 2);
    assert!(!fresh.queue[0].queued_by_user && fresh.queue[1].queued_by_user);
    assert!(fresh.queue[0].heard && !fresh.queue[1].heard);
    assert_eq!(fresh.pos, 12.25);
    fresh.tick(&store, &mut []);
    assert!(fresh.local.is_none() && fresh.spotify.is_none());
    fresh.toggle();
    assert!(fresh.dormant && fresh.error.contains("Spotify"));
    store
        .db
        .execute(
            "UPDATE kv SET value=? WHERE key='queue'",
            [
                json!({"items":[{"trackId":"gone"},{"trackId":"x"}],"index":1,"position":17.5})
                    .to_string(),
            ],
        )
        .unwrap();
    store.restore_queue(&mut fresh, &[t]).unwrap();
    assert_eq!((fresh.index, fresh.pos), (0, 17.5));
}
