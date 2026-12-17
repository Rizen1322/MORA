import crypto from 'node:crypto';
import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { sanitizeSound } from '@automix/core';
import type { Services } from '../app.ts';
import { getSettings, type AppSettings } from '../automix.ts';
import type { AppConfig } from '../config.ts';
import { kvGet, kvSet, q, tx, type Db } from '../db.ts';
import type { HandoffSnapshot } from '../events.ts';
import { backupSettings } from '../library-backup.ts';

export interface RemoteQueueItem {
  trackId: string;
  title: string;
  artist: string;
  duration: number;
}

export interface RemoteState {
  trackId: string | null;
  title?: string;
  artist?: string;
  coverUrl?: string | null;
  playing: boolean;
  positionSec: number;
  durationSec: number;
  volume: number;
  muted?: boolean;
  shuffle?: boolean;
  repeat?: string;
  contextType?: string;
  contextLabel?: string;
  waveSource?: string;
  queue?: RemoteQueueItem[];
  queueIndex?: number;
  bpm?: number | null;
  transitionActive?: boolean;
  transitionMethod?: string;
  clientActive?: boolean;
  updatedAt: number;
}

export interface LanSyncBundle {
  version?: number;
  generatedAt?: number;
  settings?: Partial<AppSettings>;
  playlists?: {
    id: string;
    name: string;
    description?: string;
    createdAt: number;
    updatedAt: number;
    tracks: { trackId: string; contentHash?: string; position: number; addedAt: number }[];
  }[];
  playlistDeletions?: { id: string; updatedAt: number }[];
  reactions?: { trackId: string; contentHash?: string; value: number; updatedAt: number }[];
  transitionRatings?: {
    planId: string;
    fromTrack: string | null;
    toTrack: string | null;
    method: string | null;
    executedAt: number;
    outcome: string;
    plan: string;
    rating: string;
    ratingReason: string | null;
    ratedAt: number | null;
  }[];
  analysis?: {
    contentHash: string;
    version: string;
    status: string;
    data: string | null;
    summary: string | null;
    error: string | null;
    elapsedMs: number | null;
    updatedAt: number;
  }[];
}

export function getOrCreateLanToken(db: Db, cfg: AppConfig): string {
  if (cfg.accessToken) return cfg.accessToken;
  const existing = kvGet<string | null>(db, 'lan.token', null);
  if (existing && typeof existing === 'string' && existing.length >= 16) return existing;
  const generated = crypto.randomBytes(16).toString('hex');
  kvSet(db, 'lan.token', generated);
  return generated;
}

function lanHosts(): string[] {
  const ifaces = os.networkInterfaces();
  const hosts: string[] = [];
  for (const entries of Object.values(ifaces)) {
    for (const item of entries ?? []) {
      if (item.family === 'IPv4' && !item.internal && item.address) {
        hosts.push(item.address);
      }
    }
  }
  return [...new Set(hosts)];
}

export function registerLanSyncRoutes(app: FastifyInstance, s: Services): void {
  const { db, lib, events } = s;

  let handoffSnapshot: HandoffSnapshot | null = kvGet<HandoffSnapshot | null>(db, 'lan.handoff', null);
  let remoteState: RemoteState = {
    trackId: null,
    playing: false,
    positionSec: 0,
    durationSec: 0,
    volume: 1,
    updatedAt: 0,
  };
  s.getRemoteState = () => remoteState;

  app.get('/api/lan/info', async () => {
    const hosts = lanHosts();
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : s.cfg.port;
    const token = getOrCreateLanToken(db, s.cfg);
    const deviceName = os.hostname() || 'MORA';
    const qrPayload = JSON.stringify({ type: 'mora-lan', hosts, port, token, deviceName });
    return { hosts, port, token, qrPayload, deviceName };
  });

  app.get<{ Querystring: { analysis?: string } }>('/api/lan/sync-bundle', async request => {
    const playlistsRows = q(db, 'SELECT id, name, description, created_at, updated_at FROM playlists ORDER BY created_at').all() as {
      id: string;
      name: string;
      description: string;
      created_at: number;
      updated_at: number;
    }[];
    const playlistTracksStmt = q(db, `
      SELECT pt.track_id AS trackId, t.content_hash AS contentHash, pt.position, pt.added_at AS addedAt
      FROM playlist_tracks pt
      JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = ?
      ORDER BY pt.position, pt.id
    `);
    const playlists = playlistsRows.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
      tracks: playlistTracksStmt.all(p.id) as { trackId: string; contentHash: string; position: number; addedAt: number }[],
    }));

    const reactions = q(db, `
      SELECT r.track_id AS trackId, t.content_hash AS contentHash, r.value, r.updated_at AS updatedAt
      FROM reactions r
      JOIN tracks t ON t.id = r.track_id
    `).all() as { trackId: string; contentHash: string; value: number; updatedAt: number }[];

    const transitionRatings = q(db, `
      SELECT plan_id AS planId, from_track AS fromTrack, to_track AS toTrack, method, executed_at AS executedAt,
             outcome, plan, rating, rating_reason AS ratingReason, rated_at AS ratedAt
      FROM transition_log
      WHERE rating IS NOT NULL
      ORDER BY id
    `).all() as NonNullable<LanSyncBundle['transitionRatings']>;

    const analysis = request.query.analysis === '0' ? [] : q(db, `
      SELECT content_hash AS contentHash, version, status, data, summary, error, elapsed_ms AS elapsedMs, updated_at AS updatedAt
      FROM analysis
      WHERE status = 'done'
    `).all() as NonNullable<LanSyncBundle['analysis']>;

    return {
      version: 1,
      generatedAt: Date.now(),
      settings: getSettings(db),
      playlists,
      playlistDeletions: q(db, 'SELECT id, updated_at AS updatedAt FROM playlist_deletions').all(),
      reactions,
      transitionRatings,
      analysis,
    };
  });

  app.post<{ Body: LanSyncBundle }>('/api/lan/sync-bundle', async (req, reply) => {
    const bundle = req.body;
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
      return reply.code(400).send({ error: 'Некорректный пакет синхронизации' });
    }
    const resolveTrackId = (trackId?: string, contentHash?: string): string | null => {
      if (trackId && lib.get(trackId)) return trackId;
      if (contentHash && /^[a-f0-9]{64}$/.test(contentHash)) {
        const hit = lib.byHash(contentHash)[0];
        if (hit) return hit.id;
      }
      return null;
    };

    const counts = { analysis: 0, reactions: 0, playlists: 0, deferredPlaylists: 0, transitionRatings: 0, settings: false };

    tx(db, () => {
      if (Array.isArray(bundle.analysis)) {
        const upsertAnalysis = q(db, `
          INSERT INTO analysis(content_hash, version, status, data, summary, error, elapsed_ms, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(content_hash, version) DO UPDATE SET
            status = excluded.status,
            data = excluded.data,
            summary = excluded.summary,
            error = excluded.error,
            elapsed_ms = excluded.elapsed_ms,
            updated_at = excluded.updated_at
          WHERE excluded.updated_at > analysis.updated_at
        `);
        for (const a of bundle.analysis) {
          if (!a || typeof a.contentHash !== 'string' || typeof a.version !== 'string' || a.status !== 'done') continue;
          const res = upsertAnalysis.run(
            a.contentHash,
            a.version,
            a.status,
            a.data ?? null,
            a.summary ?? null,
            a.error ?? null,
            a.elapsedMs ?? null,
            Number(a.updatedAt) || Date.now(),
          );
          if (res.changes > 0) counts.analysis++;
        }
      }

      if (Array.isArray(bundle.reactions)) {
        const upsertReaction = q(db, `
          INSERT INTO reactions(track_id, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(track_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          WHERE excluded.updated_at > reactions.updated_at
        `);
        for (const r of bundle.reactions) {
          if (!r || ![-1, 0, 1].includes(r.value)) continue;
          const localId = resolveTrackId(r.trackId, r.contentHash);
          if (!localId) continue;
          const updatedAt = Number(r.updatedAt) || Date.now();
          const res = upsertReaction.run(localId, r.value, updatedAt);
          if (res.changes > 0) counts.reactions++;
        }
      }

      if (Array.isArray(bundle.playlistDeletions)) {
        for (const deletion of bundle.playlistDeletions) {
          if (typeof deletion?.id !== 'string' || !deletion.id.trim() ||
              !Number.isSafeInteger(deletion.updatedAt) || deletion.updatedAt <= 0) continue;
          q(db, `INSERT INTO playlist_deletions(id, updated_at) VALUES (?, ?)
            ON CONFLICT(id) DO UPDATE SET updated_at = MAX(excluded.updated_at, playlist_deletions.updated_at)`)
            .run(deletion.id, deletion.updatedAt);
          counts.playlists += Number(q(db, 'DELETE FROM playlists WHERE id = ? AND updated_at <= ?')
            .run(deletion.id, deletion.updatedAt).changes);
        }
      }

      if (Array.isArray(bundle.playlists)) {
        for (const p of bundle.playlists) {
          if (!p || typeof p.id !== 'string' || !p.id.trim() || typeof p.name !== 'string' || !p.name.trim()) continue;
          const existing = q(db, 'SELECT updated_at FROM playlists WHERE id = ?').get(p.id) as { updated_at: number } | undefined;
          const deleted = q(db, 'SELECT updated_at FROM playlist_deletions WHERE id = ?').get(p.id) as { updated_at: number } | undefined;
          const updatedAt = Number(p.updatedAt) || Date.now();
          if (updatedAt <= Math.max(existing?.updated_at ?? 0, deleted?.updated_at ?? 0)) continue;
          const tracks = Array.isArray(p.tracks) ? p.tracks.map(entry => ({
            localId: resolveTrackId(entry?.trackId, entry?.contentHash), addedAt: Number(entry?.addedAt) || updatedAt,
          })) : undefined;
          if (tracks?.some(track => !track.localId)) {
            // Preserve the local revision so this payload can be retried after track transfer.
            counts.deferredPlaylists++;
            continue;
          }
          if (!existing) {
            q(db, 'INSERT INTO playlists(id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
              .run(p.id, p.name.trim().slice(0, 120), String(p.description ?? '').slice(0, 500), Number(p.createdAt) || updatedAt, updatedAt);
          } else {
            q(db, 'UPDATE playlists SET name = ?, description = ?, updated_at = ? WHERE id = ?')
              .run(p.name.trim().slice(0, 120), String(p.description ?? '').slice(0, 500), updatedAt, p.id);
          }
          if (tracks) {
            q(db, 'DELETE FROM playlist_tracks WHERE playlist_id = ?').run(p.id);
            let pos = 0;
            for (const track of tracks) {
              q(db, 'INSERT INTO playlist_tracks(playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)')
                .run(p.id, track.localId, pos++, track.addedAt);
            }
          }
          counts.playlists++;
        }
      }

      if (Array.isArray(bundle.transitionRatings)) {
        for (const tr of bundle.transitionRatings) {
          if (!tr || typeof tr.planId !== 'string' || (tr.rating !== 'good' && tr.rating !== 'bad')) continue;
          const existing = q(db, 'SELECT id, rated_at FROM transition_log WHERE plan_id = ? AND executed_at = ?')
            .get(tr.planId, tr.executedAt) as { id: number; rated_at: number | null } | undefined;
          if (existing) {
            if ((tr.ratedAt ?? 0) > (existing.rated_at ?? 0)) {
              q(db, 'UPDATE transition_log SET rating = ?, rating_reason = ?, rated_at = ? WHERE id = ?')
                .run(tr.rating, tr.rating === 'bad' ? tr.ratingReason : null, tr.ratedAt ?? Date.now(), existing.id);
              counts.transitionRatings++;
            }
          } else {
            q(db, 'INSERT INTO transition_log(plan_id, from_track, to_track, method, executed_at, outcome, plan, rating, rating_reason, rated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(tr.planId, tr.fromTrack ?? null, tr.toTrack ?? null, tr.method ?? null, Number(tr.executedAt) || Date.now(), tr.outcome ?? '{}', tr.plan ?? '{}', tr.rating, tr.rating === 'bad' ? tr.ratingReason : null, tr.ratedAt ?? Date.now());
            counts.transitionRatings++;
          }
        }
      }

      if (bundle.settings && typeof bundle.settings === 'object') {
        const cur = getSettings(db);
        const merged = backupSettings({
          ...cur,
          ...bundle.settings,
          automix: { ...cur.automix, ...(bundle.settings.automix ?? {}) },
          wave: { ...cur.wave, ...(bundle.settings.wave ?? {}) },
          ui: { ...cur.ui, ...(bundle.settings.ui ?? {}) },
          sound: bundle.settings.sound ? sanitizeSound({ ...cur.sound, ...bundle.settings.sound }) : cur.sound,
          yandex: cur.yandex,
          downloads: { ...cur.downloads, ...(bundle.settings.downloads ?? {}) },
          analysis: cur.analysis,
          desktop: cur.desktop,
        });
        kvSet(db, 'settings', { ...merged, desktop: cur.desktop, version: 2 });
        counts.settings = true;
      }
    });

    if (counts.reactions || counts.analysis) events.emit({ type: 'library', reason: 'lan-sync' });
    if (counts.playlists) events.emit({ type: 'playlists' });
    if (counts.settings) events.emit({ type: 'settings' });
    return { ok: true, merged: counts };
  });

  app.get('/api/handoff', async () => ({ snapshot: handoffSnapshot }));

  app.post<{ Body: Partial<HandoffSnapshot> }>('/api/handoff', async (req, reply) => {
    const b = req.body;
    if (!b || typeof b.trackId !== 'string' || !b.trackId.trim() || typeof b.positionSec !== 'number' || !Number.isFinite(b.positionSec) || b.positionSec < 0) {
      return reply.code(400).send({ error: 'Нужны trackId и корректный positionSec' });
    }
    const snapshot: HandoffSnapshot = {
      trackId: b.trackId.trim(),
      ...(typeof b.title === 'string' ? { title: b.title.slice(0, 300) } : {}),
      ...(typeof b.artist === 'string' ? { artist: b.artist.slice(0, 300) } : {}),
      positionSec: b.positionSec,
      playing: b.playing === true,
      ...(Array.isArray(b.queueTrackIds) ? { queueTrackIds: b.queueTrackIds.filter((id): id is string => typeof id === 'string').slice(0, 500) } : {}),
      ...(Number.isInteger(b.queueIndex) && b.queueIndex! >= 0 && b.queueTrackIds?.[b.queueIndex!] === b.trackId
        && b.queueIndex! < 500 ? { queueIndex: b.queueIndex } : {}),
      updatedAt: Date.now(),
      ...(typeof b.deviceName === 'string' ? { deviceName: b.deviceName.slice(0, 120) } : {}),
    };
    handoffSnapshot = snapshot;
    kvSet(db, 'lan.handoff', snapshot);
    events.emit({ type: 'handoff', snapshot });
    return { ok: true, snapshot };
  });

  app.get('/api/remote/state', async () => ({
    state: remoteState,
    clients: s.discordBot?.isConnectedToVoice() ? 1 : 0,
  }));

  app.post<{ Body: Partial<RemoteState> & { position?: number; duration?: number } }>('/api/remote/state', async (req, reply) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) {
      return reply.code(400).send({ error: 'Некорректное состояние плеера' });
    }
    const rawPos = typeof b.positionSec === 'number' ? b.positionSec : b.position;
    const rawDur = typeof b.durationSec === 'number' ? b.durationSec : b.duration;
    const queue = Array.isArray(b.queue)
      ? b.queue
          .filter((item): item is RemoteQueueItem =>
            !!item && typeof item === 'object' && typeof (item as RemoteQueueItem).trackId === 'string' && (item as RemoteQueueItem).trackId.length > 0)
          .slice(0, 50)
          .map((item) => ({
            trackId: item.trackId.slice(0, 160),
            title: typeof item.title === 'string' ? item.title.slice(0, 200) : '',
            artist: typeof item.artist === 'string' ? item.artist.slice(0, 200) : '',
            duration: typeof item.duration === 'number' && Number.isFinite(item.duration) ? Math.max(0, item.duration) : 0,
          }))
      : remoteState.queue;
    remoteState = {
      trackId: b.trackId === null ? null : typeof b.trackId === 'string' ? b.trackId : remoteState.trackId,
      ...(typeof b.title === 'string' ? { title: b.title.slice(0, 300) } : remoteState.title !== undefined ? { title: remoteState.title } : {}),
      ...(typeof b.artist === 'string' ? { artist: b.artist.slice(0, 300) } : remoteState.artist !== undefined ? { artist: remoteState.artist } : {}),
      ...(b.coverUrl === null || typeof b.coverUrl === 'string' ? { coverUrl: b.coverUrl } : remoteState.coverUrl !== undefined ? { coverUrl: remoteState.coverUrl } : {}),
      playing: typeof b.playing === 'boolean' ? b.playing : remoteState.playing,
      positionSec: typeof rawPos === 'number' && Number.isFinite(rawPos) && rawPos >= 0 ? rawPos : remoteState.positionSec,
      durationSec: typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur >= 0 ? rawDur : remoteState.durationSec,
      volume: typeof b.volume === 'number' && Number.isFinite(b.volume) ? Math.max(0, Math.min(1, b.volume)) : remoteState.volume,
      ...(typeof b.muted === 'boolean' ? { muted: b.muted } : remoteState.muted !== undefined ? { muted: remoteState.muted } : {}),
      ...(typeof b.shuffle === 'boolean' ? { shuffle: b.shuffle } : remoteState.shuffle !== undefined ? { shuffle: remoteState.shuffle } : {}),
      ...(typeof b.repeat === 'string' ? { repeat: b.repeat.slice(0, 32) } : remoteState.repeat !== undefined ? { repeat: remoteState.repeat } : {}),
      ...(typeof b.contextType === 'string' ? { contextType: b.contextType.slice(0, 64) } : remoteState.contextType !== undefined ? { contextType: remoteState.contextType } : {}),
      ...(typeof b.contextLabel === 'string' ? { contextLabel: b.contextLabel.slice(0, 200) } : remoteState.contextLabel !== undefined ? { contextLabel: remoteState.contextLabel } : {}),
      ...(typeof b.waveSource === 'string' ? { waveSource: b.waveSource.slice(0, 32) } : remoteState.waveSource !== undefined ? { waveSource: remoteState.waveSource } : {}),
      ...(queue !== undefined ? { queue } : {}),
      ...(typeof b.queueIndex === 'number' && Number.isInteger(b.queueIndex) && b.queueIndex >= 0 ? { queueIndex: b.queueIndex } : remoteState.queueIndex !== undefined ? { queueIndex: remoteState.queueIndex } : {}),
      ...(b.bpm === null || (typeof b.bpm === 'number' && Number.isFinite(b.bpm)) ? { bpm: b.bpm } : remoteState.bpm !== undefined ? { bpm: remoteState.bpm } : {}),
      ...(typeof b.transitionActive === 'boolean' ? { transitionActive: b.transitionActive } : remoteState.transitionActive !== undefined ? { transitionActive: remoteState.transitionActive } : {}),
      ...(typeof b.transitionMethod === 'string' ? { transitionMethod: b.transitionMethod.slice(0, 64) } : remoteState.transitionMethod !== undefined ? { transitionMethod: remoteState.transitionMethod } : {}),
      clientActive: true,
      updatedAt: Date.now(),
    };
    events.emit({ type: 'remote-state', state: remoteState });
    return { ok: true, state: remoteState, clients: s.discordBot?.isConnectedToVoice() ? 1 : 0 };
  });

  app.post<{ Body: { command?: string; value?: unknown } }>('/api/remote/command', async (req, reply) => {
    const cmd = typeof req.body?.command === 'string' ? req.body.command.trim() : '';
    if (!cmd || cmd.length > 64) {
      return reply.code(400).send({ error: 'Укажите команду управления (command)' });
    }
    const value = req.body?.value;
    const result = await s.onRemoteCommand?.(cmd, value);
    events.emit({ type: 'remote', command: cmd, value });
    return { ok: true, command: cmd, value, ...(result !== undefined ? { result } : {}) };
  });
}
