import fs from 'node:fs';
import path from 'node:path';
import { ANALYZER_VERSION } from '@automix/core';
import type { Services } from './app.ts';
import { q } from './db.ts';
import { AUDIO_EXTENSIONS } from './library.ts';

export const LAN_AUDIO_LIMIT = 2 * 1024 ** 3;
export const isLanHash = (hash: unknown): hash is string => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);

export function lanTrackFiles(s: Services, hash?: string) {
  const rows = q(s.db, `SELECT t.id, t.content_hash AS hash, t.title, t.artist, src.path
    FROM tracks t JOIN track_sources src ON src.track_id = t.id
    WHERE t.provider = 'local' AND src.kind IN ('managed', 'linked') AND src.path IS NOT NULL
    ${hash ? 'AND t.content_hash = ?' : ''} ORDER BY t.id, src.id`).all(...(hash ? [hash] : [])) as
      { id: string; hash: string; title: string; artist: string; path: string }[];
  const seen = new Set<string>();
  return rows.flatMap(row => {
    if (seen.has(row.id) || !isLanHash(row.hash)) return [];
    const extension = path.extname(row.path).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(extension)) return [];
    let stat: fs.Stats;
    try { stat = fs.statSync(row.path); } catch { return []; }
    if (!stat.isFile() || !stat.size || stat.size > LAN_AUDIO_LIMIT) return [];
    const label = [row.artist, row.title].filter(Boolean).join(' - ').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim();
    seen.add(row.id);
    return [{ ...row, name: (label || 'MORA').slice(0, 190) + extension, bytes: stat.size }];
  });
}

export function lanTrackAnalysis(s: Services, hash: string) {
  return q(s.db, `SELECT version, data, summary, elapsed_ms AS elapsedMs FROM analysis
    WHERE content_hash = ? AND version = ? AND status = 'done' AND data IS NOT NULL`)
    .get(hash, ANALYZER_VERSION) ?? null;
}

export function saveLanTrackAnalysis(s: Services, hash: string, value: unknown) {
  if (!value || typeof value !== 'object') return false;
  const a = value as { version?: unknown; data?: unknown; summary?: unknown; elapsedMs?: unknown };
  if (a.version !== ANALYZER_VERSION || typeof a.data !== 'string' || a.data.length > 3 * 1024 ** 2) return false;
  try {
    const data = JSON.parse(a.data);
    if (!data || data.version !== ANALYZER_VERSION || !Number.isFinite(data.duration) || data.duration <= 0
      || !data.loudness || !data.key || !Array.isArray(data.phrases)
      || (data.beat !== null && !Array.isArray(data.beat?.beats))) return false;
    if (typeof a.summary !== 'string' || a.summary.length > 16384 || !JSON.parse(a.summary)) return false;
  } catch { return false; }
  const updated = q(s.db, `INSERT INTO analysis(content_hash, version, status, data, summary, elapsed_ms, updated_at)
    VALUES (?, ?, 'done', ?, ?, ?, ?) ON CONFLICT(content_hash, version) DO UPDATE SET
    status = 'done', data = excluded.data, summary = excluded.summary, error = NULL,
    elapsed_ms = excluded.elapsed_ms, updated_at = excluded.updated_at WHERE analysis.status <> 'done'`)
    .run(hash, ANALYZER_VERSION, a.data, a.summary,
      typeof a.elapsedMs === 'number' && Number.isFinite(a.elapsedMs) ? a.elapsedMs : null, Date.now());
  if (updated.changes) {
    s.analysis.acceptImported(hash);
    s.events.emit({ type: 'analysis', trackId: s.lib.byHash(hash)[0]?.id ?? null, hash, status: 'done' });
  }
  return true;
}
