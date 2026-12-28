use super::*;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub(crate) struct Listen {
    pub play: Play,
    pub date: String,
    pub reason: String,
}

pub(crate) struct Transition {
    pub id: i64,
    pub native: bool,
    pub plan: Value,
    pub rating: Option<String>,
    pub reason: Option<String>,
}

fn has_transitions(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='transition_log')",
        [],
        |row| row.get(0),
    )
}

impl Store {
    pub(super) fn legacy_history_enabled(&self) -> Result<bool> {
        Ok(self.legacy.is_some()
            && !self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM kv WHERE key='hideLegacyHistory')",
                [],
                |row| row.get::<_, bool>(0),
            )?)
    }

    fn history_sources(&self) -> Result<impl Iterator<Item = &Connection>> {
        let include = self.legacy_history_enabled()?;
        Ok(std::iter::once(&self.db).chain(self.legacy.as_ref().filter(|_| include)))
    }

    pub(crate) fn listens(&self) -> Result<Vec<Listen>> {
        let mut rows = vec![];
        for db in self.history_sources()? {
            if !playlists::has_table(db, "plays")? {
                continue;
            }
            let mut query=db.prepare("SELECT track_id,started_at,played_ms,coalesce(duration_ms,0),coalesce(end_reason,''),
                    coalesce(strftime('%d.%m.%Y, %H:%M',started_at/1000,'unixepoch','localtime'),'')
                FROM plays ORDER BY id DESC LIMIT 800")?;
            for item in query.query_map([], |r| {
                let reason: String = r.get(4)?;
                Ok(Listen {
                    play: Play {
                        id: r.get(0)?,
                        at: r.get(1)?,
                        played_ms: r.get(2)?,
                        duration_ms: r.get(3)?,
                        skipped: reason == "skip",
                    },
                    date: r.get(5)?,
                    reason,
                })
            })? {
                rows.push(item?);
            }
        }
        rows.sort_by_key(|r| Reverse(r.play.at));
        rows.truncate(800);
        Ok(rows)
    }

    // The original client owns its database. Clearing this profile never writes to it.
    pub(crate) fn clear_history(&mut self) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM plays", [])?;
        if self.legacy.is_some() {
            tx.execute(
                "INSERT OR REPLACE INTO kv VALUES('hideLegacyHistory','true')",
                [],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn changes(&self) -> u64 {
        self.db.total_changes()
    }
}

const DAY: i64 = 86_400_000;
pub(crate) const BPM_LABELS: [&str; 8] = [
    "<80",
    "80–95",
    "95–110",
    "110–120",
    "120–130",
    "130–140",
    "140–160",
    "160+",
];

#[derive(Default)]
pub(crate) struct Day {
    pub date: String,
    pub ms: i64,
    pub plays: usize,
}

#[derive(Default)]
pub(crate) struct Totals {
    pub plays: usize,
    pub ms: i64,
    pub streak: usize,
    pub active_days: usize,
    pub unique: usize,
    pub tracks: Vec<(String, usize)>,
    pub artists: Vec<(String, usize)>,
    pub months: [i64; 12],
}

#[derive(Default)]
pub(crate) struct Style {
    pub name: String,
    pub total: usize,
    pub good: usize,
    pub bad: usize,
}

#[derive(Default)]
pub(crate) struct Period {
    pub ms: i64,
    pub unique: usize,
    pub discoveries: usize,
    pub genres: Vec<(String, i64)>,
    pub decades: Vec<(String, i64)>,
    pub artists: Vec<(String, i64)>,
    pub tracks: Vec<String>,
    pub new_tracks: Vec<String>,
}

#[derive(Default)]
pub(crate) struct Statistics {
    pub recent: Totals,
    pub days: Vec<Day>,
    pub bpm: [usize; 8],
    pub keys: Vec<(String, usize)>,
    pub styles: Vec<Style>,
    pub passport: Period,
    pub months: Vec<(i32, Period)>,
    pub forgotten: Vec<String>,
    pub years: BTreeMap<i32, Totals>,
}

// Month number is linear across year boundaries. The current and previous 11
// calendar months differ from a sliding 90-day listening window.
fn month_key(date: &str) -> i32 {
    let Some(year) = date.get(..4).and_then(|s| s.parse::<i32>().ok()) else {
        return 0;
    };
    let Some(month) = date.get(5..7).and_then(|s| s.parse::<i32>().ok()) else {
        return 0;
    };
    (year * 12 + month - 1).max(0)
}

#[derive(Default)]
struct Counts {
    plays: usize,
    ms: i64,
    days: BTreeSet<i32>,
    tracks: HashMap<String, usize>,
    months: [i64; 12],
}

type Tracks<'a> = HashMap<&'a str, &'a Track>;

fn ranked<T: Ord>(items: HashMap<String, T>, limit: usize) -> Vec<(String, T)> {
    let mut values: Vec<_> = items.into_iter().collect();
    values.sort_unstable_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    values.truncate(limit);
    values
}

impl Counts {
    fn add(&mut self, id: &str, day: i32, month: i32, ms: i64) {
        self.plays += 1;
        self.ms += ms;
        self.days.insert(day);
        self.months[(month % 12) as usize] += ms;
        *self.tracks.entry(id.to_owned()).or_default() += 1;
    }

    fn finish(mut self, tracks: &Tracks) -> Totals {
        let mut streak = 0;
        let mut longest = 0;
        let mut prev = None;
        for &day in &self.days {
            streak = if prev == Some(day - 1) { streak + 1 } else { 1 };
            longest = longest.max(streak);
            prev = Some(day);
        }
        let unique = self.tracks.len();
        let mut artists = HashMap::new();
        self.tracks.retain(|id, n| {
            if let Some(t) = tracks.get(id.as_str()) {
                *artists.entry(t.artist.clone()).or_default() += *n;
                true
            } else {
                false
            }
        });
        Totals {
            plays: self.plays,
            ms: self.ms,
            streak: longest,
            active_days: self.days.len(),
            unique,
            tracks: ranked(self.tracks, 8),
            artists: ranked(artists, 8),
            months: self.months,
        }
    }
}

struct Lifetime {
    first: i64,
    last: i64,
    plays: usize,
    ms: i64,
}

fn period(
    values: HashMap<String, i64>,
    first: i64,
    year: i32,
    tracks: &Tracks,
    records: &HashMap<String, Lifetime>,
) -> Period {
    let mut out = Period {
        unique: values.len(),
        ..Default::default()
    };
    let mut genres = HashMap::new();
    let mut decades = HashMap::new();
    let mut artists = HashMap::new();
    for (id, ms) in ranked(values, usize::MAX) {
        let t = tracks[id.as_str()];
        out.ms += ms;
        if let Some(year) = t.year.filter(|v| (1900..=year as u32).contains(v)) {
            *decades.entry(crate::i18n::format_tr!("{}-е", "{}s", year / 10 * 10)).or_default() += ms;
        }
        for (map, name) in [
            (&mut genres, t.genre.trim()),
            (&mut artists, t.artist.trim()),
        ] {
            if !matches!(name, "" | "—") {
                *map.entry(name.to_string()).or_default() += ms;
            }
        }
        if out.tracks.len() < 5 {
            out.tracks.push(id.clone());
        }
        if records[&id].first >= first {
            out.discoveries += 1;
            if out.new_tracks.len() < 5 {
                out.new_tracks.push(id);
            }
        }
    }
    out.genres = ranked(genres, 4);
    out.decades = ranked(decades, 4);
    out.artists = ranked(artists, 4);
    out
}

impl Store {
    pub(crate) fn statistics(&self, library: &[Track], now: i64) -> Result<Statistics> {
        let mut stats = Statistics::default();
        let tracks: Tracks = library.iter().map(|t| (t.id.as_str(), t)).collect();
        let mut recent = Counts::default();
        let mut years: BTreeMap<i32, Counts> = BTreeMap::new();
        let mut records: HashMap<String, Lifetime> = HashMap::new();
        let mut monthly: BTreeMap<i32, HashMap<String, i64>> = BTreeMap::new();
        let mut passport = HashMap::new();
        let (date,today):(String,i32)=self.db.query_row("SELECT date(?1/1000,'unixepoch','localtime'),CAST(julianday(date(?1/1000,'unixepoch','localtime')) AS INTEGER)",[now],|r|Ok((r.get(0)?,r.get(1)?)))?;
        let current = month_key(&date);
        let cutoff = now - 90 * DAY;
        let mut days = self.db.prepare("SELECT date(?1,printf('-%d days',?2))")?;
        for i in (0..30).rev() {
            stats.days.push(Day {
                date: days.query_row(params![date, i], |r| r.get(0))?,
                ..Default::default()
            });
        }
        // SQLite applies local timezone and DST rules across the entire log.
        for db in self.history_sources()? {
            if !playlists::has_table(db, "plays")? {
                continue;
            }
            let mut query=db.prepare("SELECT track_id,started_at,played_ms,date(started_at/1000,'unixepoch','localtime'),
                    CAST(julianday(date(started_at/1000,'unixepoch','localtime')) AS INTEGER)
                FROM plays WHERE started_at BETWEEN 0 AND ?")?;
            let mut rows = query.query([now])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let at: i64 = row.get(1)?;
                let ms: i64 = row.get(2)?;
                let day: i32 = row.get(4)?;
                let month = month_key(&row.get::<_, String>(3)?);
                if at >= now - 30 * DAY {
                    recent.add(&id, day, month, ms);
                    if let Some(d) = stats.days.get_mut((day + 29 - today) as usize) {
                        d.plays += 1;
                        d.ms += ms;
                    }
                }
                if ms > 0 {
                    years
                        .entry(month / 12)
                        .or_default()
                        .add(&id, day, month, ms);
                }
                if ms >= 30_000 && tracks.contains_key(id.as_str()) {
                    let item = records.entry(id.clone()).or_insert(Lifetime {
                        first: at,
                        last: at,
                        plays: 0,
                        ms: 0,
                    });
                    item.first = item.first.min(at);
                    item.last = item.last.max(at);
                    item.ms += ms;
                    item.plays += 1;
                    if month >= current - 11 {
                        *monthly
                            .entry(month)
                            .or_default()
                            .entry(id.clone())
                            .or_default() += ms;
                    }
                    if at >= cutoff {
                        *passport.entry(id).or_default() += ms;
                    }
                }
            }
        }
        recent.days.retain(|d| *d >= today - 29);
        stats.recent = recent.finish(&tracks);
        years.entry(current / 12).or_default();
        stats.years = years
            .into_iter()
            .map(|(year, t)| (year, t.finish(&tracks)))
            .collect();
        stats.passport = period(passport, cutoff, current / 12, &tracks, &records);
        let mut starts = self
            .db
            .prepare("SELECT unixepoch(?1,'start of month',printf('-%d months',?2),'utc')*1000")?;
        for key in current - 11..=current {
            let first = starts.query_row(params![date, current - key], |r| r.get(0))?;
            let values = monthly.remove(&key).unwrap_or_default();
            stats
                .months
                .push((key, period(values, first, current / 12, &tracks, &records)));
        }
        let mut forgotten: Vec<_> = records
            .iter()
            .filter_map(|(id, l)| {
                let reaction = tracks[id.as_str()].reaction;
                (l.last < cutoff
                    && (reaction > 0 || reaction == 0 && l.plays >= 3 && l.ms >= 300_000))
                    .then_some((Reverse(reaction), Reverse(l.ms), id))
            })
            .collect();
        forgotten.sort_unstable();
        stats.forgotten = forgotten
            .into_iter()
            .take(5)
            .map(|(_, _, id)| id.clone())
            .collect();
        let mut keys = HashMap::new();
        for f in library
            .iter()
            .filter(|t| t.collected())
            .filter_map(|t| t.features.as_ref())
        {
            if let Some(bpm) = f.bpm.filter(|n| n.is_finite() && *n > 0.) {
                let bucket =
                    [80., 95., 110., 120., 130., 140., 160.].partition_point(|b| *b <= bpm);
                stats.bpm[bucket] += 1;
            }
            if let Some(k) = &f.camelot {
                *keys.entry(k.clone()).or_default() += 1;
            }
        }
        stats.keys = ranked(keys, usize::MAX);
        stats.styles = self.style_statistics()?;
        Ok(stats)
    }

    pub(crate) fn recent_transitions(&self) -> Result<Vec<Transition>> {
        let mut transitions = vec![];
        for (i, db) in std::iter::once(&self.db)
            .chain(self.legacy.iter())
            .enumerate()
        {
            if transitions.len() == 30 || !has_transitions(db)? {
                continue;
            }
            let mut query=db.prepare("SELECT id,plan,rating,rating_reason FROM transition_log WHERE json_valid(plan) ORDER BY id DESC LIMIT ?")?;
            let mut rows = query.query([30 - transitions.len()])?;
            while let Some(row) = rows.next()? {
                let raw: String = row.get(1)?;
                if let Ok(plan) = serde_json::from_str::<Value>(&raw)
                    && plan.is_object()
                {
                    transitions.push(Transition {
                        id: row.get(0)?,
                        native: i == 0,
                        plan,
                        rating: row.get(2)?,
                        reason: row.get(3)?,
                    });
                }
            }
        }
        Ok(transitions)
    }

    fn style_statistics(&self) -> Result<Vec<Style>> {
        let mut styles: HashMap<String, Style> = HashMap::new();
        for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
            if !has_transitions(db)? {
                continue;
            }
            let mut q=db.prepare("SELECT CASE WHEN json_valid(plan) THEN
                coalesce(json_extract(plan,'$.debug.djLab.name'),json_extract(plan,'$.debug.djLab.style'),json_extract(plan,'$.method')) END AS name,
                count(*),sum(rating IS 'good'),sum(rating IS 'bad') FROM transition_log GROUP BY name")?;
            let mut rows = q.query([])?;
            while let Some(row) = rows.next()? {
                let name = row
                    .get::<_, Option<String>>(0)?
                    .unwrap_or_else(|| crate::i18n::tr("Другой переход", "Other transition").into());
                let item = styles.entry(name.clone()).or_insert(Style {
                    name,
                    ..Default::default()
                });
                item.total += row.get::<_, usize>(1)?;
                item.good += row.get::<_, usize>(2)?;
                item.bad += row.get::<_, usize>(3)?;
            }
        }
        let mut styles: Vec<_> = styles.into_values().collect();
        styles.sort_unstable_by(|a, b| b.total.cmp(&a.total).then(a.name.cmp(&b.name)));
        Ok(styles)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn listen(id: &str, at: i64, ms: i64) -> Play {
        Play {
            id: id.into(),
            at,
            played_ms: ms,
            duration_ms: 300_000,
            skipped: false,
        }
    }
    #[test]
    fn clear_keeps_likes_and_the_original_profile_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("automix.sqlite");
        Connection::open(&db_path)
            .unwrap()
            .execute_batch(
                "
            CREATE TABLE plays(id,track_id,started_at,played_ms,duration_ms,end_reason);
            INSERT INTO plays VALUES(1,'old',1000,40000,40000,'finished');",
            )
            .unwrap();
        let mut db = Store::open(Some(dir.path().into())).unwrap();
        db.played(&listen("new", 2000, 35000), "skip").unwrap();
        db.react("new", 1).unwrap();
        let history = db.listens().unwrap();
        assert_eq!(history.len(), 2);
        assert!(history[0].play.skipped);
        assert_eq!(history[1].reason, "finished");
        db.clear_history().unwrap();
        drop(db);
        let db = Store::open(Some(dir.path().into())).unwrap();
        assert!(db.history().unwrap().is_empty());
        assert_eq!(db.statistics(&[], 3000).unwrap().recent.plays, 0);
        assert_eq!(
            db.db
                .query_row(
                    "SELECT value FROM reactions WHERE track_id='new'",
                    [],
                    |r| r.get::<_, i8>(0)
                )
                .unwrap(),
            1
        );
        assert_eq!(
            Connection::open(&db_path)
                .unwrap()
                .query_row("SELECT COUNT(*) FROM plays", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        db.played(&listen("next", 4000, 40000), "transition")
            .unwrap();
        assert_eq!(db.history().unwrap()[0].id, "next");
    }

    #[test]
    fn statistics_exceed_the_recent_queue_and_respect_different_windows() {
        let db = Store::open(None).unwrap();
        let now = 1_789_390_800_000;
        for i in 0..801 {
            db.played(&listen("a", now - i, 2000), "skip").unwrap();
        }
        db.played(&listen("a", now - DAY, 30_000), "finished")
            .unwrap();
        db.played(&listen("b", now - 60 * DAY, 60_000), "finished")
            .unwrap();
        let mut a = Track::new("a".into(), Source::File("a".into()), "A".into());
        a.features = Features::from_analysis(
            &json!({"bpm":120,"camelot":"8B","features":{"energy":0.5,"brightness":0.5,"rhythmStrength":0.5,"onsetRate":0.5,"bassWeight":0.5,"midDensity":0.5,"dynamics":0.5,"acousticness":0.5}}),
        );
        a.genre = "jazz".into();
        let b = Track::new("b".into(), Source::File("b".into()), "B".into());
        let plan = json!({"method":"echo","debug":{"djLab":{"name":"Echo"}}});
        db.transition(&plan, &Value::Null).unwrap();
        db.db
            .execute("UPDATE transition_log SET rating='good'", [])
            .unwrap();
        let stats = db.statistics(&[a, b], now).unwrap();
        assert_eq!(db.history().unwrap().len(), 800);
        assert_eq!(stats.recent.plays, 802);
        assert_eq!(stats.recent.streak, 2);
        assert_eq!(stats.days.len(), 30);
        assert_eq!(stats.passport.ms, 90_000);
        assert_eq!(stats.passport.discoveries, 2);
        assert_eq!(stats.passport.genres, vec![("jazz".into(), 30_000)]);
        assert_eq!(stats.months.len(), 12);
        assert_eq!(stats.styles[0].good, 1);
        assert_eq!(stats.bpm[4], 1);
        assert_eq!(stats.keys, vec![("8B".into(), 1)]);
    }
}
