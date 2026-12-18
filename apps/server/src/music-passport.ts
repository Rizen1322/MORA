import { q, type Db } from './db.ts';

const DAY_MS = 86_400_000;
const MIN_PLAY_MS = 30_000;

type TrackHistory = {
  id: string;
  title: string;
  artist: string;
  genre: string;
  year: number | null;
  firstAt: number;
  lastAt: number;
  plays: number;
  playedMs: number;
  liked: number;
};

function topShares(totals: Map<string, number>, playedMs: number, labels?: Map<string, string>) {
  return [...totals].sort(([a, am], [b, bm]) => bm - am || a.localeCompare(b))
    .slice(0, 4)
    .map(([key, ms]) => ({ label: labels?.get(key) ?? key, share: Math.round(ms * 100 / playedMs) }));
}

export function readMusicPassport(db: Db, now = new Date()) {
  const cutoff = now.getTime() - 90 * DAY_MS;
  const monthKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  const monthStart = new Date(now.getFullYear(), now.getMonth() - 11, 1);
  const months = Array.from({ length: 12 }, (_, i) => new Date(now.getFullYear(), now.getMonth() - 11 + i, 1));
  const history = q(db, `
    SELECT t.id, t.title, t.artist, t.genre, t.year, MIN(p.started_at) AS firstAt, MAX(p.started_at) AS lastAt,
           COUNT(*) AS plays, SUM(p.played_ms) AS playedMs, COALESCE(r.value, 0) AS liked
    FROM plays p JOIN tracks t ON t.id = p.track_id
    LEFT JOIN reactions r ON r.track_id = t.id
    WHERE p.started_at <= ? AND p.played_ms >= ?
    GROUP BY t.id
  `).all(now.getTime(), MIN_PLAY_MS) as TrackHistory[];
  const byId = new Map(history.map(track => [track.id, track]));
  const monthly = new Map<string, Map<string, number>>();
  const recent = new Map<string, number>();
  const plays = q(db, `
    SELECT track_id AS id, started_at AS at, played_ms AS ms FROM plays
    WHERE started_at BETWEEN ? AND ? AND played_ms >= ?
  `).iterate(monthStart.getTime(), now.getTime(), MIN_PLAY_MS) as Iterable<{ id: string; at: number; ms: number }>;
  for (const { id, at, ms } of plays) {
    const key = monthKey(new Date(at));
    const month = monthly.get(key) ?? new Map<string, number>();
    month.set(id, (month.get(id) ?? 0) + ms);
    monthly.set(key, month);
    if (at >= cutoff) recent.set(id, (recent.get(id) ?? 0) + ms);
  }

  function summarize(totals: Map<string, number>, startAt: number) {
    const genres = new Map<string, number>();
    const genreLabels = new Map<string, string>();
    const epochs = new Map<string, number>();
    const artists = new Map<string, number>();
    let playedMs = 0;
    let genreMs = 0;
    let epochMs = 0;
    const tracks = [...totals].sort(([a, am], [b, bm]) => bm - am || a.localeCompare(b))
      .map(([id, ms]) => {
        const { genre, year, title, artist, firstAt } = byId.get(id)!;
        playedMs += ms;
        const genreKey = genre.trim().toLowerCase();
        if (genreKey && genreKey !== '—') {
          genres.set(genreKey, (genres.get(genreKey) ?? 0) + ms);
          if (!genreLabels.has(genreKey)) genreLabels.set(genreKey, genre.trim());
          genreMs += ms;
        }
        if (year && year >= 1900 && year <= now.getFullYear()) {
          const epoch = String(Math.floor(year / 10) * 10);
          epochs.set(epoch, (epochs.get(epoch) ?? 0) + ms);
          epochMs += ms;
        }
        if (artist.trim() && artist !== '—') artists.set(artist.trim(), (artists.get(artist.trim()) ?? 0) + ms);
        return { id, title, artist, playedMs: ms, firstAt };
      });
    const newTracks = tracks.filter(track => track.firstAt >= startAt);
    return {
      playedMs,
      uniqueTracks: tracks.length,
      discoveryCount: newTracks.length,
      genreCoverage: playedMs ? Math.round(genreMs * 100 / playedMs) : 0,
      epochCoverage: playedMs ? Math.round(epochMs * 100 / playedMs) : 0,
      genres: topShares(genres, playedMs, genreLabels),
      epochs: topShares(epochs, playedMs),
      artists: topShares(artists, playedMs),
      tracks: tracks.slice(0, 5),
      discoveries: newTracks.slice(0, 5),
    };
  }

  const forgotten = history.filter(track => track.lastAt < cutoff && track.liked >= 0
    && (track.liked > 0 || (track.plays >= 3 && track.playedMs >= 300_000)))
    .sort((a, b) => b.liked - a.liked || b.playedMs - a.playedMs || a.id.localeCompare(b.id))
    .slice(0, 5)
    .map(({ id, title, artist, lastAt }) => ({ id, title, artist, lastAt }));
  return {
    recent: summarize(recent, cutoff),
    periods: months.map(month => {
      const key = monthKey(month);
      return { key, ...summarize(monthly.get(key) ?? new Map(), month.getTime()) };
    }),
    forgotten,
  };
}
