import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';
import type { TrackRow } from '../library.ts';
import { kvGet, kvSet, q, tx } from '../db.ts';
import { canonicalUrl, validExternalId } from '../public/provider.ts';
import { isYandexTrackId } from '../providers/yandex-audio.ts';
import { getSettings } from '../automix.ts';
import { backupSettings, validateLibraryBackup, type LibraryBackupData } from '../library-backup.ts';

interface BackupTrack { key: string; hash: string | null; title: string; artist: string; album: string; duration: number; playCount?: number; skipCount?: number; lastPlayedAt?: number | null; source?: { provider: 'youtube' | 'soundcloud' | 'yandex'; externalId: string } }
interface Backup { format: 'mora-playlists'; version: 1; origin: string; createdAt: string; tracks: BackupTrack[]; playlists: { key: string; name: string; description: string; tracks: string[] }[]; library?: LibraryBackupData }
// shortcut: backups are limited to 128 MiB in memory, use streaming if libraries exceed it.
const BACKUP_BYTES = 128 * 1024 * 1024;

function validate(value: unknown): Backup {
  const b = value as Backup;
  const string = (v: unknown, max = 500) => typeof v === 'string' && v.length <= max;
  if (!b || b.format !== 'mora-playlists' || b.version !== 1 || !string(b.origin, 80) || !b.origin || !Array.isArray(b.tracks) || b.tracks.length > 100000 || !Array.isArray(b.playlists) || b.playlists.length > 10000) throw new Error('Это не поддерживаемая резервная копия MORA');
  const keys = new Set<string>();
  for (const t of b.tracks) {
    if (!t || !string(t.key, 100) || !t.key || keys.has(t.key) || !string(t.title) || !string(t.artist) || !string(t.album) || !Number.isFinite(t.duration) || t.duration < 0 || t.duration > 86400 || (t.hash !== null && (typeof t.hash !== 'string' || !/^[a-f0-9]{64}$/.test(t.hash)))) throw new Error('Повреждён список треков');
    keys.add(t.key);
    if ([t.playCount, t.skipCount, t.lastPlayedAt].some(value => value !== undefined && value !== null && (!Number.isSafeInteger(value) || value < 0))) throw new Error('Повреждены счётчики прослушивания');
    if (t.source && (!['youtube', 'soundcloud', 'yandex'].includes(t.source.provider) || typeof t.source.externalId !== 'string' || !(t.source.provider === 'yandex' ? isYandexTrackId(t.source.externalId) : validExternalId(t.source.provider, t.source.externalId)))) throw new Error('Некорректный источник трека');
  }
  const lists = new Set<string>(); let entries = 0;
  for (const p of b.playlists) {
    if (!p || !string(p.key, 100) || lists.has(p.key) || !string(p.name, 120) || !p.name.trim() || !string(p.description, 4000) || !Array.isArray(p.tracks) || p.tracks.some((k) => typeof k !== 'string' || !keys.has(k)) || (entries += p.tracks.length) > 1000000) throw new Error('Повреждён список плейлистов');
    lists.add(p.key);
  }
  if (b.library) validateLibraryBackup(b.library, keys);
  return b;
}

/** Playlist metadata by default. Only a full library export includes play history. */
export function registerBackupRoutes(app: FastifyInstance, { db, lib, events }: Services): void {
  app.get<{ Querystring: { playlist?: string; library?: string } }>('/api/backup/playlists', async (req, reply) => {
    let origin = kvGet<string | null>(db, 'backup.origin', null);
    if (!origin) { origin = crypto.randomUUID(); kvSet(db, 'backup.origin', origin); }
    const rows = q(db, 'SELECT id, name, description FROM playlists ORDER BY created_at').all() as { id: string; name: string; description: string }[];
    const selected = req.query.playlist ? rows.filter((p) => p.id === req.query.playlist) : rows;
    if (req.query.playlist && !selected.length) return reply.code(404).send({ error: 'Плейлист не найден' });
    const playlists = selected.map(p => ({ key: p.id, name: p.name, description: p.description, tracks: [] as string[] }));
    const byId = new Map(playlists.map(p => [p.key, p.tracks]));
    const filter = req.query.playlist ? ' WHERE playlist_id = ?' : '';
    const entries = q(db, `SELECT playlist_id, track_id FROM playlist_tracks${filter} ORDER BY playlist_id, position, id`)
      .all(...(req.query.playlist ? [req.query.playlist] : [])) as { playlist_id: string; track_id: string }[];
    for (const entry of entries) byId.get(entry.playlist_id)?.push(entry.track_id);
    // Keep first-appearance order and intentional repeats without fetching source metadata per track.
    const ids = new Set<string>();
    for (const p of playlists) for (const id of p.tracks) ids.add(id);
    if (req.query.library === '1') for (const row of q(db, 'SELECT id FROM tracks').all() as { id: string }[]) ids.add(row.id);
    type ExportRow = Pick<TrackRow, 'id' | 'title' | 'artist' | 'album' | 'duration' | 'content_hash' | 'play_count' | 'skip_count' | 'last_played_at'>
      & { provider: 'youtube' | 'soundcloud' | 'yandex' | null; external_id: string | null };
    const records = q(db, `SELECT t.id, t.title, t.artist, t.album, t.duration, t.content_hash,
        t.play_count, t.skip_count, t.last_played_at, s.provider, s.external_id
      FROM json_each(?) keys JOIN tracks t ON t.id = keys.value
      LEFT JOIN track_sources s ON s.id = (
        SELECT id FROM track_sources WHERE track_id = t.id AND kind = 'remote'
          AND provider IN ('youtube','soundcloud','yandex') AND external_id <> '' ORDER BY id LIMIT 1
      ) ORDER BY keys.key`).all(JSON.stringify([...ids])) as ExportRow[];
    const tracks = records.map(t => ({
      key: t.id, title: t.title, artist: t.artist, album: t.album, duration: t.duration,
      hash: /^[a-f0-9]{64}$/.test(t.content_hash) ? t.content_hash : null,
      ...(req.query.library === '1' ? { playCount: t.play_count, skipCount: t.skip_count, lastPlayedAt: t.last_played_at } : {}),
      ...(t.provider && t.external_id ? { source: { provider: t.provider, externalId: t.external_id } } : {}),
    }));
    const backup: Backup = { format: 'mora-playlists', version: 1, origin, createdAt: new Date().toISOString(), tracks, playlists };
    if (req.query.library === '1') {
      backup.library = {
        settings: backupSettings(getSettings(db)),
        smartPlaylists: q(db, 'SELECT id,name,rules,created_at AS createdAt FROM smart_playlists').all().map(row => ({ ...row, rules: JSON.parse(row.rules as string) })) as unknown as LibraryBackupData['smartPlaylists'],
        reactions: q(db, 'SELECT track_id AS trackId, value, updated_at AS updatedAt FROM reactions').all() as unknown as LibraryBackupData['reactions'],
        history: q(db, 'SELECT id AS key, track_id AS trackId, started_at AS startedAt, ended_at AS endedAt, played_ms AS playedMs, duration_ms AS durationMs, end_reason AS endReason FROM plays ORDER BY id').all() as unknown as LibraryBackupData['history'],
      };
    }
    validate(backup);
    const json = JSON.stringify(backup);
    if (Buffer.byteLength(json) > BACKUP_BYTES) return reply.code(413).send({ error: 'Резервная копия больше 128 МБ' });
    return reply.header('Content-Disposition', 'attachment; filename="MORA-playlists.json"').header('Cache-Control', 'no-store').type('application/json').send(json);
  });

  app.post<{ Body: unknown }>('/api/backup/playlists/restore', { bodyLimit: BACKUP_BYTES }, async (req, reply) => {
    let b: Backup;
    try { b = validate(req.body); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    let missingFiles = 0;
    const result = tx(db, () => {
      const ids = new Map<string, string>();
      for (const t of b.tracks) {
        let id: string | undefined;
        if (t.source) id = (q(db, "SELECT track_id AS id FROM track_sources WHERE provider = ? AND kind = 'remote' AND external_id = ? LIMIT 1").get(t.source.provider, t.source.externalId) as { id: string } | undefined)?.id;
        // Match local bytes only; different remote recordings may have identical encodings.
        if (!id && !t.source && t.hash) id = (q(db, "SELECT id FROM tracks WHERE content_hash = ? AND provider = 'local' LIMIT 1").get(t.hash) as { id: string } | undefined)?.id;
        const restoredKey = `backup.track.${crypto.createHash('sha256').update(`${b.origin}/${t.key}`).digest('hex')}`;
        if (!id) {
          const previous = kvGet<string | null>(db, restoredKey, null);
          if (previous && lib.get(previous)) id = previous;
        }
        if (!id) {
          id = crypto.randomUUID(); const now = Date.now();
          q(db, 'INSERT INTO tracks(id, content_hash, title, artist, album, duration, provider, status, added_at, updated_at, saved) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)').run(
            id, t.source ? `remote:${t.source.provider}:${t.source.externalId}` : t.hash ?? `missing:${id}`, t.title, t.artist, t.album, t.duration, t.source?.provider ?? 'local', t.source ? 'ok' : 'missing', now, now);
          if (t.source) {
            const pageUrl = t.source.provider === 'yandex' ? `https://music.yandex.ru/track/${t.source.externalId.split(':')[0]}` : canonicalUrl(t.source.provider, t.source.externalId);
            q(db, "INSERT INTO track_sources(track_id, provider, kind, external_id, meta) VALUES (?, ?, 'remote', ?, ?)").run(id, t.source.provider, t.source.externalId, JSON.stringify({ pageUrl, canonicalUrl: pageUrl, metadataSource: 'backup' }));
          }
          kvSet(db, restoredKey, id);
        }
        if (lib.get(id)?.status === 'missing') missingFiles++;
        ids.set(t.key, id);
        if (b.library) q(db, 'UPDATE tracks SET play_count=MAX(play_count,?),skip_count=MAX(skip_count,?),last_played_at=MAX(COALESCE(last_played_at,0),?) WHERE id=?')
          .run(t.playCount ?? 0, t.skipCount ?? 0, t.lastPlayedAt ?? 0, id);
      }
      for (const p of b.playlists) {
        const key = `backup.playlist.${crypto.createHash('sha256').update(`${b.origin}/${p.key}`).digest('hex')}`;
        let id = kvGet<string | null>(db, key, null);
        const now = Date.now();
        if (!id || !q(db, 'SELECT id FROM playlists WHERE id = ?').get(id)) {
          id = crypto.randomUUID();
          q(db, 'INSERT INTO playlists(id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, p.name, p.description, now, now);
          kvSet(db, key, id);
        } else {
          q(db, 'UPDATE playlists SET name = ?, description = ?, updated_at = ? WHERE id = ?').run(p.name, p.description, now, id);
          q(db, 'DELETE FROM playlist_tracks WHERE playlist_id = ?').run(id);
        }
        p.tracks.forEach((track, position) => q(db, 'INSERT INTO playlist_tracks(playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)').run(id, ids.get(track)!, position, now));
      }
      if (b.library) {
        for (const row of b.library.reactions) {
          q(db, 'INSERT INTO reactions(track_id,value,updated_at) VALUES(?,?,?) ON CONFLICT(track_id) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE excluded.updated_at > reactions.updated_at').run(ids.get(row.trackId)!, row.value, row.updatedAt);
        }
        for (const row of b.library.history) {
          const key = `backup.play.${crypto.createHash('sha256').update(`${b.origin}/${row.key}`).digest('hex')}`;
          if (kvGet(db, key, false)) continue;
          q(db, 'INSERT INTO plays(track_id,started_at,ended_at,played_ms,duration_ms,end_reason) VALUES(?,?,?,?,?,?)')
            .run(ids.get(row.trackId)!, row.startedAt, row.endedAt, row.playedMs, row.durationMs, row.endReason);
          kvSet(db, key, true);
        }
        kvSet(db, 'settings', { ...backupSettings(b.library.settings), version: 2 });
        for (const playlist of b.library.smartPlaylists ?? []) {
          const key = `backup.smart.${crypto.createHash('sha256').update(`${b.origin}/${playlist.id}`).digest('hex')}`;
          const id = kvGet<string | null>(db, key, null) ?? crypto.randomUUID();
          q(db, 'INSERT INTO smart_playlists(id,name,rules,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,rules=excluded.rules').run(id, playlist.name, JSON.stringify(playlist.rules), playlist.createdAt);
          kvSet(db, key, id);
        }
      }
      return { playlists: b.playlists.length, tracks: b.tracks.length, missingFiles };
    });
    events.emit({ type: 'library', reason: 'backup' }); events.emit({ type: 'playlists' });
    if (b.library) events.emit({ type: 'settings' });
    return result;
  });
}
