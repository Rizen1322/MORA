use super::*;
use crate::{Catalog, library::Source};
use std::path::Path;

const AUDIO_EXTENSIONS: &[&str] = &[
    ".mp3", ".flac", ".wav", ".ogg", ".m4a", ".opus", ".aac", ".wma", ".alac", ".aiff",
];

fn metadata<'a>(s: &'a str, path: Option<&Path>) -> &'a str {
    let s = s.trim();
    let lower = s.to_lowercase();
    if s.contains("://")
        || s.contains('\\')
        || s.starts_with('/')
        || AUDIO_EXTENSIONS.iter().any(|ext| lower.ends_with(ext))
        || path.is_some_and(|p| {
            p.file_name()
                .is_some_and(|name| lower == name.to_string_lossy().to_lowercase())
        })
    {
        ""
    } else {
        s
    }
}

// Only public identifiers and tagged metadata cross the room boundary. Never
// serialize Track, a filesystem-based library id, provider URLs or artwork.
pub(super) fn share(t: &Track) -> Option<Value> {
    let path = if let Source::File(p) = &t.source {
        Some(p.as_path())
    } else {
        None
    };
    let title = metadata(&t.title, path);
    if title.is_empty() {
        return None;
    }
    let artist = metadata(&t.artist, path);
    let (source, id) = match &t.source {
        Source::Spotify(uri) => {
            let id = uri.strip_prefix("spotify:track:")?;
            crate::spotify::reference(id)?;
            ("spotify", id)
        }
        Source::Remote(k, id) => {
            let code = match k {
                Catalog::YouTube | Catalog::Music => "youtube",
                Catalog::Yandex => "yandex",
                Catalog::SoundCloud => "soundcloud",
                Catalog::Subsonic | Catalog::Wave => return None,
            };
            k.track(id, title)?;
            (code, id.as_str())
        }
        Source::File(_) => ("local", ""),
    };
    let track_id = if source == "local" {
        format!("local:{title} · {artist}")
    } else {
        format!("{source}:{id}")
    };
    let cover = t.cover.as_deref().and_then(crate::discord::public_cover);
    Some(
        json!({"trackId":track_id,"title":title,"artist":artist,"album":metadata(&t.album,path),"duration":t.duration,"source":source,"externalId":(!id.is_empty()).then_some(id),"coverUrl":cover}),
    )
}

impl Song {
    // Received ids never become paths, URLs or Subsonic ids. Select an existing
    // local recording by its tagged metadata or use the catalog's own validator.
    pub fn resolve(&self, library: &[Track], spotify: bool) -> Option<Track> {
        if self.title.trim().is_empty() {
            return None;
        }
        let mut candidate = self.external_id.as_deref().and_then(|id| {
            let k = match self.source.as_deref()? {
                "youtube" | "youtube-music" => Catalog::YouTube,
                "yandex" => Catalog::Yandex,
                "soundcloud" => Catalog::SoundCloud,
                "spotify" if spotify => return crate::spotify::reference(id),
                _ => return None,
            };
            k.track(id, &self.title)
        });
        if let Some(t) = candidate.as_ref()
            && let Some(local) = library
                .iter()
                .find(|row| row.available && row.source.same_recording(&t.source))
        {
            return Some(local.clone());
        }
        if !self.artist.is_empty() {
            let (title, artist) = (
                self.title.trim().to_lowercase(),
                self.artist.trim().to_lowercase(),
            );
            if let Some(t) = library.iter().find(|t| {
                t.available
                    && matches!(t.source, Source::File(_))
                    && t.title.trim().to_lowercase() == title
                    && t.artist.trim().to_lowercase() == artist
                    && share(t).is_some()
            }) {
                return Some(t.clone());
            }
        }
        if let Some(t) = candidate.as_mut() {
            t.title = self.title.clone();
            t.artist = self.artist.clone();
            t.album = self.album.clone();
            t.duration = self.duration.unwrap_or_default().clamp(0., 86400.);
            if t.cover.is_none() {
                t.cover = self
                    .cover_url
                    .as_deref()
                    .and_then(crate::discord::public_cover)
                    .map(str::to_owned);
            }
            t.unsaved = true;
        }
        candidate
    }
}

impl Playing {
    pub fn position(&self, clock: i64) -> f32 {
        let elapsed = if self.playing {
            clock.saturating_sub(self.updated_at).clamp(0, 86400000) as f32
                * 0.001
                * self.speed.unwrap_or(1.).clamp(0.5, 2.)
        } else {
            0.
        };
        let end = self.song.duration.filter(|s| *s > 0.).unwrap_or(86400.);
        (self.position_sec + elapsed).clamp(0., end.min(86400.))
    }
}

pub(super) struct Sent {
    ids: Vec<String>,
    playing: bool,
    position: f32,
    speed: f32,
    at: Instant,
}

fn effective_speed(player: &Playback) -> f32 {
    if player.streaming() {
        1.
    } else {
        player
            .sound
            .mode
            .map(|m| m.playback)
            .unwrap_or(player.sound.playback)
            .speed
            .clamp(0.5, 2.) as f32
    }
}

impl Session {
    pub(super) fn update_offset(&mut self, sample: i64, rtt_ms: i64) {
        let rtt = rtt_ms.max(0);
        if self.best_rtt == 0 || rtt <= self.best_rtt + 80 {
            self.best_rtt = if self.best_rtt == 0 {
                rtt
            } else {
                self.best_rtt.min(rtt)
            };
            self.offset = (self.offset * 3 + sample * 2) / 5;
        } else if rtt <= self.best_rtt + 300 {
            self.offset = (self.offset * 9 + sample) / 10;
        } else {
            // Slowly relax best_rtt so network route changes can still adapt.
            self.best_rtt = self.best_rtt.saturating_add(5);
        }
    }

    pub(super) fn has_urgent_sync(&self, player: &Playback) -> bool {
        let Some(last) = &self.sent else {
            return true;
        };
        let mut rows = player
            .queue
            .iter()
            .skip(player.index)
            .take(if self.sync { 7 } else { 0 });
        let current = rows.next();
        let playing = current.is_some() && !player.paused;
        let position = if current.is_some() { player.pos } else { 0. };
        let speed = effective_speed(player);
        let ids: Vec<String> = current
            .into_iter()
            .chain(rows)
            .map(|t| t.id.clone())
            .collect();
        if last.ids != ids || last.playing != playing || (last.speed - speed).abs() > 0.02 {
            return true;
        }
        let elapsed = last.at.elapsed().as_secs_f32();
        let expected = last.position + if playing { elapsed * speed } else { 0. };
        (position - expected).abs() >= 0.30
    }

    pub(super) fn sync_body(&mut self, player: &Playback) -> Option<Value> {
        if !self.host() {
            return None;
        }
        let mut rows = player
            .queue
            .iter()
            .skip(player.index)
            .take(if self.sync { 7 } else { 0 });
        let current = rows.next();
        let playing = current.is_some() && !player.paused;
        let position = if current.is_some() { player.pos } else { 0. };
        let speed = effective_speed(player);
        let ids = current
            .iter()
            .copied()
            .chain(rows.clone())
            .map(|t| t.id.clone())
            .collect::<Vec<_>>();
        if let Some(last) = &self.sent {
            let elapsed = last.at.elapsed().as_secs_f32();
            let expected = last.position + if playing { elapsed * speed } else { 0. };
            if last.ids == ids
                && playing == last.playing
                && (last.speed - speed).abs() <= 0.02
                && elapsed < 5.
                && (position - expected).abs() < 0.30
            {
                return None;
            }
        }
        self.sent = Some(Sent {
            ids,
            playing,
            position,
            speed,
            at: Instant::now(),
        });
        let mut body = current
            .and_then(share)
            .unwrap_or_else(|| json!({"trackId":null}));
        let upcoming = rows.filter_map(share).collect::<Vec<_>>();
        body["sharedWave"] = json!(self.shared_wave);
        body["positionSec"] = json!(position);
        body["speed"] = json!(speed);
        body["playing"] = json!(playing && !body["trackId"].is_null());
        body["nextTrack"] = json!(upcoming.first());
        body["upcoming"] = json!(upcoming);
        Some(body)
    }

    pub(super) fn apply(&mut self, next: View, player: &mut Playback, tracks: &[Track]) {
        if self.host() {
            if let Some(cmd) = &next.pending_command
                && cmd.seq > self.command_seq
            {
                self.command_seq = cmd.seq;
                match cmd.kind.as_str() {
                    _ if !self.sync => {}
                    "next" => player.step(1),
                    "toggle" if next.playback.playing != player.paused => player.toggle(),
                    "play-index" => {
                        if let Some(index) = cmd.index {
                            next.play_queue(index, player, tracks);
                        }
                    }
                    _ => {}
                }
            }
            if self.sync && (self.auto_queue || self.shared_wave) && player.current().is_some() {
                for row in &next.queue {
                    if (self.shared_wave || row.added_by_id.as_deref() != Some(&self.member_id))
                        && !self.view.queue.iter().any(|old| old.id == row.id)
                        && let Some(t) = row.song.resolve(tracks, player.spotify.is_some())
                        && !player
                            .queue
                            .iter()
                            .any(|existing| existing.source.same_recording(&t.source))
                    {
                        player.enqueue(t, false);
                    }
                }
            }
        }
        if !self.host() {
            self.shared_wave = next.shared_wave;
        }
        self.view = next;
        self.follow(player, tracks);
    }

    pub(super) fn follow(&mut self, player: &mut Playback, tracks: &[Track]) {
        self.unavailable = false;
        if !self.sync || self.host() {
            return;
        }
        let p = &self.view.playback;
        if p.song.title.is_empty() {
            if !player.paused {
                player.toggle();
            }
            return;
        }
        let Some(t) = p.song.resolve(tracks, player.spotify.is_some()) else {
            self.unavailable = true;
            return;
        };
        let position = p.position(self.clock());
        if player
            .current()
            .is_some_and(|row| row.source.same_recording(&t.source))
        {
            if !player.error.is_empty() {
                self.unavailable = true;
                self.was_loading = false;
                return;
            }
            if player.loading() {
                self.was_loading = true;
                return;
            }
            let just_loaded = std::mem::take(&mut self.was_loading);
            let drift = (player.pos - position).abs();
            let cooldown_ok = self
                .last_seek
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(1500));
            if (just_loaded && drift > 0.25) || drift > 2.0 || (cooldown_ok && drift > 0.55) {
                player.seek(position);
                self.last_seek = Some(Instant::now());
            }
            if player.paused == p.playing {
                player.toggle()
            }
        } else if p.playing {
            self.was_loading = true;
            let mut queue = vec![t];
            for song in self
                .view
                .upcoming
                .iter()
                .chain(self.view.next_track.iter())
                .take(6)
            {
                if let Some(t) = song.resolve(tracks, player.spotify.is_some())
                    && !queue.iter().any(|row| row.source.same_recording(&t.source))
                {
                    queue.push(t);
                }
            }
            player.start_at(queue, 0, position);
            self.last_seek = Some(Instant::now());
        } else if !player.paused {
            player.toggle();
        }
    }
}
