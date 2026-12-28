use super::*;
use rand::{Rng, seq::SliceRandom};
use std::collections::HashMap;
use uuid::Uuid;

const LIFETIME: i64 = 4 * 60 * 60 * 1000;

// Member ids are public. Keep their credentials, liveness and the host key
// outside the serializable snapshot.
#[derive(Default)]
pub(super) struct State {
    room: View,
    keys: HashMap<String, (String, i64)>,
    host_token: String,
    claim: bool,
    expires: Option<i64>,
    reactions: VecDeque<i64>,
    closed: bool,
}

fn id() -> String {
    Uuid::new_v4().simple().to_string()
}

fn text(s: &Value, limit: usize) -> String {
    s.as_str()
        .unwrap_or_default()
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(limit)
        .collect()
}

fn song(data: &Value) -> Option<Song> {
    let title = text(&data["title"], 160);
    if title.is_empty() {
        return None;
    }
    let track = Song {
        title,
        artist: text(&data["artist"], 160),
        album: text(&data["album"], 160),
        duration: data["duration"]
            .as_f64()
            .map(|d| d.clamp(0., 86400.) as f32),
        source: Some(text(&data["source"], 18)),
        external_id: data["externalId"]
            .as_str()
            .filter(|s| s.len() <= 128)
            .map(str::to_owned),
        cover_url: data["coverUrl"]
            .as_str()
            .and_then(crate::discord::public_cover)
            .map(str::to_owned),
    };
    if track.source.as_deref() == Some("local") {
        return Some(Song {
            external_id: None,
            ..track
        });
    }
    track.resolve(&[], true).map(|_| track)
}

// Preserve each participant's order and the order in which they first
// entered the queue. The queue is capped at 100 entries.
fn interleave(items: &mut Vec<Item>) {
    let mut groups: Vec<VecDeque<Item>> = Vec::new();
    for item in items.drain(..) {
        if let Some(group) = groups
            .iter_mut()
            .find(|g| g[0].added_by_id == item.added_by_id)
        {
            group.push_back(item);
        } else {
            groups.push(VecDeque::from([item]));
        }
    }
    while !groups.is_empty() {
        for group in &mut groups {
            if let Some(item) = group.pop_front() {
                items.push(item);
            }
        }
        groups.retain(|g| !g.is_empty());
    }
}

impl State {
    pub fn finished(&mut self, now: i64) -> bool {
        if self.closed || self.expires.is_some_and(|t| t <= now) {
            self.closed = true;
            return true;
        }
        let Some(host) = self.room.members.first() else {
            return false;
        };
        let host_id = host.id.clone();
        self.keys
            .retain(|key, (_, seen)| now - *seen <= if *key == host_id { 60000 } else { 45000 });
        self.room.members.retain(|m| self.keys.contains_key(&m.id));
        self.room
            .skip_votes
            .voters
            .retain(|key| self.keys.contains_key(key));
        if !self.keys.contains_key(&host_id) {
            self.closed = self.room.members.is_empty();
            if !self.closed {
                self.promote(0);
            }
        }
        while self
            .reactions
            .front()
            .is_some_and(|t| now - t > 15000 || self.reactions.len() > 40)
        {
            self.reactions.pop_front();
            self.room.reactions.remove(0);
        }
        self.closed
    }

    fn add(&mut self, name: String, host: bool, now: i64) -> Value {
        let member = id();
        let token = id();
        let name = if name.is_empty() {
            crate::i18n::format_tr!("Гость {}", "Guest {}", self.room.members.len() + 1)
        } else {
            name
        };
        self.room.members.push(Member {
            id: member.clone(),
            name,
        });
        self.keys.insert(member.clone(), (token.clone(), now));
        json!({"room":self.room, "memberId":member, "memberToken":token,
               "hostToken":host.then_some(&self.host_token), "serverNow":now})
    }

    fn command(&mut self, kind: &str, index: Option<usize>) {
        let seq = self.room.pending_command.as_ref().map_or(1, |c| c.seq + 1);
        self.room.pending_command = Some(Command {
            seq,
            kind: kind.into(),
            index,
        });
    }

    fn sync(&mut self, data: &Value, now: i64) {
        let current = song(data).unwrap_or_default();
        let old = &self.room.playback.song;
        if old.title != current.title
            || old.artist != current.artist
            || old.external_id != current.external_id
            || old.source != current.source
        {
            self.room.skip_votes.voters.clear();
        }
        self.room.playback = Playing {
            playing: data["playing"] == true && !current.title.is_empty(),
            song: current,
            updated_at: now,
            speed: Some(data["speed"].as_f64().unwrap_or(1.).clamp(0.5, 2.) as f32),
            position_sec: data["positionSec"]
                .as_f64()
                .unwrap_or_default()
                .clamp(0., 86400.) as f32,
        };
        self.room.upcoming = data["upcoming"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(song)
            .take(6)
            .collect();
        self.room.next_track = song(&data["nextTrack"]);
        self.room.shared_wave = data["sharedWave"] == true;
    }

    fn promote(&mut self, index: usize) {
        let host = self.room.members.remove(index);
        self.room.members.insert(0, host);
        self.host_token = id();
        self.claim = true;
    }

    pub(super) fn status(&mut self, code: &str, now: i64) -> Result<Value, Status> {
        if self.finished(now) || code.is_empty() || self.room.code != code {
            return Err(Status::NOT_FOUND);
        }
        Ok(
            json!({"code":code,"open":self.room.open,"count":self.room.members.len(),"serverNow":now}),
        )
    }

    pub(super) fn handle(
        &mut self,
        code: &str,
        verb: &str,
        data: &Value,
        token: &str,
        now: i64,
    ) -> Result<Value, Status> {
        if self.finished(now) {
            return Err(Status::NOT_FOUND);
        }
        if verb == "create" {
            if !self.room.code.is_empty() {
                return Err(Status::CONFLICT);
            }
            const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
            self.room.code = (0..6)
                .map(|_| ALPHABET[rand::rng().random_range(0..ALPHABET.len())] as char)
                .collect();
            self.room.dj_mode = "host".into();
            self.room.open = Some(true);
            self.room.playback.updated_at = now;
            self.host_token = id();
            self.expires = Some(now + LIFETIME);
            let host = text(&data["hostName"], 48);
            return Ok(self.add(
                if host.is_empty() {
                    crate::i18n::tr("Хост", "Host").into()
                } else {
                    host
                },
                true,
                now,
            ));
        }
        if code.is_empty() || self.room.code != code {
            return Err(Status::NOT_FOUND);
        }
        if verb == "join" {
            if self.room.open != Some(true) {
                return Err(Status::FORBIDDEN);
            }
            if self.room.members.len() >= 100 {
                return Err(Status::TOO_MANY_REQUESTS);
            }
            return Ok(self.add(text(&data["name"], 48), false, now));
        }
        let member = data["memberId"].as_str().ok_or(Status::FORBIDDEN)?;
        let (key, seen) = self.keys.get_mut(member).ok_or(Status::NOT_FOUND)?;
        if key != token {
            return Err(Status::FORBIDDEN);
        }
        *seen = now;
        let index = self
            .room
            .members
            .iter()
            .position(|m| m.id == member)
            .ok_or(Status::NOT_FOUND)?;
        let name = self.room.members[index].name.clone();
        let host = index == 0 && data["hostToken"].as_str() == Some(&self.host_token);
        let dj = host || (index != 0 && self.room.dj_mode == "collaborative");
        if host {
            self.claim = false;
        }
        match verb {
            "" => {}
            "close" | "status" | "dj-mode" | "transfer-host" | "queue/clear" | "sync" if !host => {
                return Err(Status::FORBIDDEN);
            }
            "command" | "queue/promote" | "queue/shuffle" if !dj => return Err(Status::FORBIDDEN),
            "status" => self.room.open = Some(data["open"] == true),
            "dj-mode" => {
                let mode = data["djMode"].as_str().ok_or(Status::BAD_REQUEST)?;
                if !matches!(mode, "host" | "collaborative" | "round-robin") {
                    return Err(Status::BAD_REQUEST);
                }
                self.room.dj_mode = mode.into();
                if mode == "round-robin" {
                    interleave(&mut self.room.queue);
                }
            }
            "sync" => {
                self.sync(data, now);
                self.expires = Some(now + LIFETIME);
            }
            "command" => match data["type"].as_str() {
                Some(kind @ ("next" | "toggle")) => self.command(kind, None),
                Some("play-index") => {
                    let index = data["index"]
                        .as_u64()
                        .and_then(|v| usize::try_from(v).ok())
                        .filter(|i| *i < self.room.queue.len())
                        .ok_or(Status::BAD_REQUEST)?;
                    self.command("play-index", Some(index));
                }
                _ => return Err(Status::BAD_REQUEST),
            },
            "vote-skip" => {
                let voters = &mut self.room.skip_votes.voters;
                if !voters.iter().any(|id| id == member) {
                    voters.push(member.into());
                }
                if voters.len() >= (self.room.members.len() / 2) + 1 {
                    voters.clear();
                    self.command("next", None);
                }
            }
            "chat" => {
                let text = text(&data["text"], 240);
                if text.is_empty() {
                    return Err(Status::BAD_REQUEST);
                }
                if self.room.messages.len() >= 40 {
                    self.room.messages.remove(0);
                }
                self.room.messages.push(Message {
                    member_id: Some(member.into()),
                    from: name,
                    text,
                    at: now,
                });
            }
            "react" => {
                let emoji = text(&data["emoji"], 12);
                if emoji.is_empty() {
                    return Err(Status::BAD_REQUEST);
                }
                if self.reactions.len() >= 40 {
                    self.reactions.pop_front();
                    self.room.reactions.remove(0);
                }
                self.reactions.push_back(now);
                self.room.reactions.push(Reaction { emoji, from: name });
            }
            "queue" => {
                let song = song(data).ok_or(Status::BAD_REQUEST)?;
                let item = Item {
                    id: id(),
                    song,
                    added_by: name,
                    added_by_id: Some(member.into()),
                };
                let queue = &mut self.room.queue;
                if data["playNext"] == true {
                    queue.insert(0, item);
                    queue.truncate(100);
                } else {
                    if queue.len() >= 100 {
                        queue.remove(0);
                    }
                    queue.push(item);
                    if self.room.dj_mode == "round-robin" {
                        interleave(queue);
                    }
                }
            }
            "queue/clear" => self.room.queue.clear(),
            "queue/shuffle" => self.room.queue.shuffle(&mut rand::rng()),
            "queue/remove" | "queue/promote" => {
                let queue = &mut self.room.queue;
                if let Some(i) = queue.iter().position(|q| data["itemId"] == q.id) {
                    if verb == "queue/promote" {
                        queue[..=i].rotate_right(1);
                    } else if host || queue[i].added_by_id.as_deref() == Some(member) {
                        queue.remove(i);
                    } else {
                        return Err(Status::FORBIDDEN);
                    }
                }
            }
            "transfer-host" => {
                let target = self
                    .room
                    .members
                    .iter()
                    .position(|m| data["targetMemberId"] == m.id)
                    .filter(|i| *i != 0)
                    .ok_or(Status::BAD_REQUEST)?;
                self.promote(target);
            }
            "leave" | "close" => {
                self.keys.remove(member);
                self.room.members.remove(index);
                self.room.skip_votes.voters.retain(|v| v != member);
                if index == 0 {
                    if verb == "leave" && data["transfer"] == true && !self.room.members.is_empty()
                    {
                        self.promote(0);
                    } else {
                        self.closed = true;
                        return Ok(json!({"room":null,"serverNow":now}));
                    }
                }
            }
            _ => return Err(Status::NOT_FOUND),
        }
        let mut reply = json!({"room":self.room,"serverNow":now});
        if self.claim && verb.is_empty() && index == 0 {
            // Repeat until the promoted client acknowledges by sending a host action.
            reply["claimedHostToken"] = json!(self.host_token);
        }
        Ok(reply)
    }
}
