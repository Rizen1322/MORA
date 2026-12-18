import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';
import { kvGet, kvSet, q, tx } from '../db.ts';
import { readMusicPassport } from '../music-passport.ts';
import { duplicateValues, findFuzzyDuplicates, matchesSmartRules, SMART_PLAYLIST_PRESETS, validateSmartRules } from '../smart-playlists.ts';

const BPM_BUCKETS: { label: string; min: number; max: number }[] = [
  { label: '<80', min: 0, max: 80 },
  { label: '80-95', min: 80, max: 95 },
  { label: '95-110', min: 95, max: 110 },
  { label: '110-120', min: 110, max: 120 },
  { label: '120-130', min: 120, max: 130 },
  { label: '130-140', min: 130, max: 140 },
  { label: '140-160', min: 140, max: 160 },
  { label: '160+', min: 160, max: 999 },
];

export function registerSmartLibraryRoutes(app: FastifyInstance, { db, lib, cfg, events }: Services): void {
  app.get('/api/smart-playlists', async () => ({ playlists: q(db, 'SELECT id,name,rules,created_at AS createdAt FROM smart_playlists ORDER BY created_at').all().map(row => ({ ...row, rules: JSON.parse(row.rules as string) })) }));
  app.get('/api/smart-playlists/presets', async () => ({ presets: SMART_PLAYLIST_PRESETS }));
  app.get<{ Params: { id: string } }>('/api/smart-playlists/:id', async (req, reply) => {
    const row = q(db, 'SELECT id,name,rules FROM smart_playlists WHERE id=?').get(req.params.id);
    if (!row) return reply.code(404).send({ error: 'Плейлист не найден' });
    const rules = validateSmartRules(JSON.parse(row.rules as string));
    return { ...row, rules, tracks: lib.listDTO().filter(track => matchesSmartRules(track, rules)).map(track => track.id) };
  });
  app.post<{ Body: { id?: string; name?: string; rules?: unknown } }>('/api/smart-playlists', async (req, reply) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
      if (!name) throw Error('Введите название');
      const rules = validateSmartRules(req.body?.rules);
      const id = req.body.id ?? crypto.randomUUID();
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw Error('Неверный плейлист');
      q(db, 'INSERT INTO smart_playlists(id,name,rules,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,rules=excluded.rules').run(id, name, JSON.stringify(rules), Date.now());
      return { id };
    } catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
  });
  app.delete<{ Params: { id: string } }>('/api/smart-playlists/:id', async req => { q(db, 'DELETE FROM smart_playlists WHERE id=?').run(req.params.id); return { ok: true }; });
  app.get('/api/library/duplicates', async () => {
    const groups = (q(db, 'SELECT content_hash AS hash,COUNT(*) AS count FROM tracks WHERE length(content_hash)=64 GROUP BY content_hash HAVING COUNT(*)>1').all() as { hash: string; count: number }[])
      .filter(group => /^[a-f0-9]{64}$/.test(group.hash))
      .map(group => ({ ...group, tracks: lib.byHash(group.hash).map(track => lib.trackDTO(track.id)) }));
    const hashMap = new Map(lib.all().map((t) => [t.id, t.content_hash]));
    const fuzzyGroups = findFuzzyDuplicates(lib.listDTO(), (id) => hashMap.get(id) ?? '');
    return { groups, fuzzyGroups };
  });
  app.post<{ Body: { hash?: string; keepId?: string; removeIds?: unknown } }>('/api/library/duplicates/merge', async (req, reply) => {
    const body = req.body ?? {};
    let rows;
    let forcedKeepId: string | null = null;
    if (typeof body.keepId === 'string' || body.removeIds !== undefined) {
      if (typeof body.keepId !== 'string' || !body.keepId.trim() || !Array.isArray(body.removeIds) || !body.removeIds.length || body.removeIds.length > 100) {
        return reply.code(400).send({ error: 'Укажите keepId и непустой массив removeIds' });
      }
      const keepRow = lib.get(body.keepId);
      if (!keepRow) return reply.code(404).send({ error: 'Основной трек не найден' });
      const uniqueRemove = [...new Set(body.removeIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0 && id !== body.keepId))];
      if (!uniqueRemove.length) return reply.code(400).send({ error: 'Нет треков для удаления' });
      const removeRows = uniqueRemove.map((id) => lib.get(id));
      if (removeRows.some((r) => !r)) return reply.code(404).send({ error: 'Один из дубликатов не найден' });
      rows = [keepRow, ...removeRows.filter((r): r is NonNullable<typeof r> => !!r)];
      forcedKeepId = keepRow.id;
    } else {
      const hash = body.hash;
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return reply.code(400).send({ error: 'Неверный хеш' });
      rows = lib.byHash(hash);
      if (rows.length < 2) return reply.code(409).send({ error: 'Дубликаты уже объединены' });
    }
    const merged = duplicateValues(rows.map(track => ({ ...track, reaction: lib.trackDTO(track.id)!.reaction })));
    const keepId = forcedKeepId ?? merged.keep;
    const removed = rows.filter(track => track.id !== keepId).map(track => track.id);
    const removedRows = rows.filter(track => track.id !== keepId);
    const mapping = Object.fromEntries(removed.map(id => [id, keepId]));
    const bindings = rows.flatMap(track => { const row = q(db, 'SELECT asset_id FROM track_bindings WHERE track_id=?').get(track.id); return row ? [String(row.asset_id)] : []; });
    if (new Set(bindings).size > 1) return reply.code(409).send({ error: 'У треков выбраны разные версии. Сначала сбросьте привязки версий.' });
    const sources = rows.flatMap(track => lib.sources(track.id));
    const managed = sources.filter(source => source.kind === 'managed' && source.path && fs.existsSync(source.path));
    const keptSource = managed.find(source => source.track_id === keepId) ?? (!forcedKeepId ? managed[0] : undefined);
    const discarded = sources.filter(source => source.path && removed.includes(source.track_id) && source.kind === 'managed' && source.id !== keptSource?.id && source.path !== keptSource?.path);
    tx(db, () => {
      for (const id of removed) {
        q(db, 'UPDATE playlist_tracks SET track_id=? WHERE track_id=?').run(keepId, id);
        q(db, 'UPDATE plays SET track_id=? WHERE track_id=?').run(keepId, id);
        q(db, 'UPDATE yandex_reaction_sync SET track_id=? WHERE track_id=?').run(keepId, id);
        q(db, 'UPDATE track_bindings SET asset_id=? WHERE asset_id=?').run(keepId, id);
        if (!forcedKeepId) {
          q(db, "UPDATE track_sources SET track_id=? WHERE track_id=? AND (kind<>'managed' OR id=?)").run(keepId, id, keptSource?.id ?? -1);
        }
      }
      q(db, 'DELETE FROM track_bindings WHERE track_id=asset_id').run();
      if (bindings[0] && !rows.some(track => track.id === bindings[0])) q(db, 'INSERT OR IGNORE INTO track_bindings(track_id,asset_id,chosen_at) VALUES(?,?,?)').run(keepId, bindings[0], Date.now());
      q(db, 'UPDATE tracks SET play_count=?,skip_count=?,last_played_at=?,saved=?,pinned=? WHERE id=?').run(merged.playCount, merged.skipCount, merged.lastPlayedAt, Math.max(...rows.map(t => t.saved)), Math.max(...rows.map(t => t.pinned)), keepId);
      if (merged.reaction) q(db, 'INSERT INTO reactions(track_id,value,updated_at) VALUES(?,?,?) ON CONFLICT(track_id) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').run(keepId, merged.reaction, Date.now());
      const queue = kvGet<{ items?: { trackId: string }[]; originalOrder?: { trackId: string }[] } | null>(db, 'queue', null);
      if (queue) { for (const entry of [...(queue.items ?? []), ...(queue.originalOrder ?? [])]) entry.trackId = mapping[entry.trackId] ?? entry.trackId; kvSet(db, 'queue', queue); }
      for (const id of removed) q(db, 'DELETE FROM tracks WHERE id=?').run(id);
    });
    const root = await fsp.realpath(path.join(cfg.dataDir, 'library')).catch(() => path.resolve(cfg.dataDir, 'library'));
    let filesRemoved = 0;
    const cleanupWarnings: string[] = [];
    const keepHash = rows.find(r => r.id === keepId)?.content_hash;
    for (const source of discarded) {
      const file = await fsp.realpath(source.path!).catch(() => '');
      const removedTrack = removedRows.find(r => r.id === source.track_id);
      const hashInUseElsewhere = !!forcedKeepId && !!removedTrack && removedTrack.content_hash !== keepHash && lib.byHash(removedTrack.content_hash).length > 0;
      const stillReferenced = !!q(db, 'SELECT 1 FROM track_sources WHERE path=?').get(source.path!) || hashInUseElsewhere;
      if (file.startsWith(root + path.sep) && !stillReferenced) {
        try { await fsp.rm(source.path!, { force: true }); filesRemoved++; } catch { cleanupWarnings.push('Не удалось удалить лишнюю копию собственного файла'); }
      }
    }
    events.emit({ type: 'library', reason: 'merged' }); events.emit({ type: 'playlists' });
    return { keep: keepId, mapping, filesRemoved, cleanupWarnings };
  });
  app.get('/api/library/music-passport', async () => readMusicPassport(db));
  app.get('/api/library/statistics', async () => {
    const since = Date.now() - 30 * 86400000;
    const totals = q(db, 'SELECT COUNT(*) AS plays,COALESCE(SUM(played_ms),0) AS playedMs FROM plays WHERE started_at>=?').get(since);
    const topTracks = q(db, 'SELECT t.id,t.title,t.artist,COUNT(*) AS plays FROM plays p JOIN tracks t ON t.id=p.track_id WHERE p.started_at>=? GROUP BY t.id ORDER BY plays DESC,t.id LIMIT 10').all(since);
    const topArtists = q(db, 'SELECT t.artist,COUNT(*) AS plays FROM plays p JOIN tracks t ON t.id=p.track_id WHERE p.started_at>=? GROUP BY t.artist ORDER BY plays DESC,t.artist LIMIT 10').all(since);
    const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    const isoDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const recentPlays = q(db, 'SELECT started_at AS at, played_ms AS ms FROM plays WHERE started_at>=? ORDER BY started_at DESC').all(since) as { at: number; ms: number }[];
    const days = recentPlays.map(row => dayKey(new Date(Number(row.at))));
    const dailyMap = new Map<string, { plays: number; playedMs: number }>();
    for (const row of recentPlays) {
      const k = isoDate(new Date(Number(row.at)));
      const cur = dailyMap.get(k) ?? { plays: 0, playedMs: 0 };
      cur.plays += 1;
      cur.playedMs += Number(row.ms) || 0;
      dailyMap.set(k, cur);
    }
    const unique = new Set(days); let longestStreak = 0, streak = 0;
    const today = new Date();
    const dailyPlays: { date: string; plays: number; playedMs: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const day = dayKey(d);
      streak = unique.has(day) ? streak + 1 : 0;
      longestStreak = Math.max(longestStreak, streak);
      const entry = dailyMap.get(isoDate(d)) ?? { plays: 0, playedMs: 0 };
      dailyPlays.push({ date: isoDate(d), plays: entry.plays, playedMs: entry.playedMs });
    }

    const dtos = lib.listDTO();
    const bpmCounts = BPM_BUCKETS.map(b => ({ ...b, count: 0 }));
    const keyCounts = new Map<string, number>();
    for (const t of dtos) {
      const bpm = t.analysis.bpm;
      if (typeof bpm === 'number' && Number.isFinite(bpm) && bpm > 0) {
        const bucket = bpmCounts.find(b => bpm >= b.min && bpm < b.max) ?? bpmCounts[bpmCounts.length - 1];
        bucket.count++;
      }
      const camelot = t.analysis.camelot;
      if (typeof camelot === 'string' && camelot.trim()) {
        keyCounts.set(camelot, (keyCounts.get(camelot) ?? 0) + 1);
      }
    }
    const keyDistribution = [...keyCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([camelot, count]) => ({ camelot, count }));

    const logRows = q(db, 'SELECT method, plan, rating FROM transition_log').all() as { method: string | null; plan: string; rating: string | null }[];
    let ratedGood = 0;
    let ratedBad = 0;
    const styleMap = new Map<string, { style: string; count: number; good: number; bad: number }>();
    for (const r of logRows) {
      if (r.rating === 'good') ratedGood++;
      else if (r.rating === 'bad') ratedBad++;
      let style = r.method ?? 'unknown';
      try {
        const parsed = JSON.parse(r.plan) as { debug?: { djLab?: { style?: string } } };
        if (parsed?.debug?.djLab?.style) style = parsed.debug.djLab.style;
      } catch { /* fallback to method */ }
      const entry = styleMap.get(style) ?? { style, count: 0, good: 0, bad: 0 };
      entry.count++;
      if (r.rating === 'good') entry.good++;
      else if (r.rating === 'bad') entry.bad++;
      styleMap.set(style, entry);
    }
    const topStyles = [...styleMap.values()].sort((a, b) => b.count - a.count || a.style.localeCompare(b.style)).slice(0, 10);
    const transitionStats = { total: logRows.length, ratedGood, ratedBad, topStyles };

    return {
      ...totals,
      topTracks,
      topArtists,
      longestStreak,
      bpmHistogram: bpmCounts,
      keyDistribution,
      transitionStats,
      dailyPlays,
    };
  });
  app.get<{ Querystring: { year?: string } }>('/api/library/year-in-review', async (req, reply) => {
    const now = new Date();
    const currentYear = now.getFullYear();
    const requestedYear = req.query.year;
    const year = requestedYear === undefined ? currentYear : Number(requestedYear);
    if (year < 1970 || year > currentYear || !/^\d{4}$/.test(String(requestedYear ?? year))) {
      return reply.code(400).send({ error: 'Неверный год' });
    }

    const from = new Date(year, 0, 1).getTime();
    const until = Math.min(new Date(year + 1, 0, 1).getTime(), now.getTime() + 1);
    const history = q(db, 'SELECT MIN(started_at) AS first FROM plays WHERE played_ms > 0 AND started_at BETWEEN ? AND ?')
      .get(new Date(1970, 0, 1).getTime(), now.getTime());
    const firstYear = history?.first == null ? currentYear : new Date(Number(history.first)).getFullYear();
    const years = Array.from({ length: currentYear - firstYear + 1 }, (_, index) => currentYear - index);
    const bounds = [from, until] as const;
    const totals = q(db, `SELECT COUNT(*) AS plays, COALESCE(SUM(played_ms), 0) AS playedMs,
      COUNT(DISTINCT track_id) AS uniqueTracks FROM plays WHERE started_at >= ? AND started_at < ? AND played_ms > 0`).get(...bounds);
    const topTracks = (q(db, `SELECT t.id, t.title, t.artist, COUNT(*) AS plays
      FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.started_at >= ? AND p.started_at < ? AND p.played_ms > 0
      GROUP BY t.id ORDER BY plays DESC, SUM(p.played_ms) DESC, t.id LIMIT 10`).all(...bounds) as
      { id: string; title: string; artist: string; plays: number }[]).map(track => ({
      ...track, coverUrl: lib.trackDTO(track.id)?.coverUrl ?? null,
    }));
    const topArtists = q(db, `SELECT TRIM(t.artist) AS artist, COUNT(*) AS plays
      FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.started_at >= ? AND p.started_at < ?
      AND p.played_ms > 0 AND TRIM(t.artist) NOT IN ('', '—')
      GROUP BY TRIM(t.artist) ORDER BY plays DESC, SUM(p.played_ms) DESC, artist LIMIT 5`).all(...bounds);
    const months = Array<number>(12).fill(0);
    const days = new Set<number>();
    for (const row of q(db, 'SELECT started_at, played_ms FROM plays WHERE started_at >= ? AND started_at < ? AND played_ms > 0').all(...bounds)) {
      const date = new Date(Number(row.started_at));
      months[date.getMonth()] += Number(row.played_ms);
      days.add(Date.UTC(year, date.getMonth(), date.getDate()) / 86400000);
    }
    let previous = -Infinity, streak = 0, longestStreak = 0;
    for (const day of [...days].sort((a, b) => a - b)) {
      streak = day === previous + 1 ? streak + 1 : 1;
      longestStreak = Math.max(longestStreak, streak);
      previous = day;
    }
    return { year, years, ...totals, topTracks, topArtists, activeDays: days.size, longestStreak, months };
  });
}
