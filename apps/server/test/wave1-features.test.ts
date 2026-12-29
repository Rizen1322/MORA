import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ANALYZER_VERSION, DEFAULT_AUTOMIX_SETTINGS, PLANNER_VERSION } from '@automix/core';
import { createApp } from '../src/app.ts';
import { q } from '../src/db.ts';
import { MixExportManager } from '../src/routes/mix-export.ts';
import type { LanSyncBundle } from '../src/routes/lan-sync.ts';
import { creativeTrack } from '../../../packages/core/test/creative-fixtures.ts';

function writeStereoSineWav(filePath: string, durationSec = 1.2, freq = 440, sampleRate = 44100): void {
  const frames = Math.round(durationSec * sampleRate);
  const dataBytes = frames * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 4);
    buf.writeInt16LE(sample, 44 + i * 4 + 2);
  }
  fs.writeFileSync(filePath, buf);
}

describe('Wave 1 server features', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-wave1-'));
  const dataDir = path.join(rootDir, 'data');
  const watchDir = path.join(rootDir, 'watch');
  fs.mkdirSync(watchDir, { recursive: true });
  let app: Awaited<ReturnType<typeof createApp>>;

  beforeAll(async () => {
    app = await createApp({ dataDir, port: 0, accessToken: null, stemsPython: null }, { startWorkers: false });
    if (!app.services.ffmpegVersion) {
      app.services.ff.probe = async (file: string) => {
        const buf = fs.readFileSync(file);
        const dataBytes = buf.readUInt32LE(40);
        return { duration: dataBytes / (44100 * 4), codec: 'pcm_s16le', sampleRate: 44100, channels: 2, bitrate: 1411200, hasAudio: true };
      };
      app.services.ff.decode = ((input: string) => {
        const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: () => void };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.stdin = new PassThrough();
        proc.kill = () => {};
        queueMicrotask(() => {
          const raw = fs.readFileSync(input).subarray(44);
          const samples = raw.length >> 1;
          const f32 = Buffer.allocUnsafe(samples * 4);
          for (let i = 0; i < samples; i++) f32.writeFloatLE(raw.readInt16LE(i * 2) / 32768, i * 4);
          proc.stdout.end(f32);
          proc.emit('close', 0);
        });
        return proc;
      }) as unknown as typeof app.services.ff.decode;
    }
  });

  afterAll(async () => {
    await app?.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('sanitizes and persists extended AppSettings and exposes DJ styles/profiles', async () => {
    const stylesRes = await app.app.inject('/api/automix/dj-styles');
    expect(stylesRes.statusCode).toBe(200);
    const stylesJson = stylesRes.json();
    expect(stylesJson.styles).toHaveLength(26);
    expect(stylesJson.styles.map((style: { id: string }) => style.id)).toEqual(expect.arrayContaining(['dry-phrase-cut', 'pickup-answer-cut', 'beat-gate-vocal-first', 'beat-gate-beat-first']));
    expect(stylesJson.profiles.map((p: { id: string }) => p.id)).toEqual(['chill', 'balanced', 'club', 'chaos']);

    const put = await app.app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: {
        automix: { djProfile: 'club', disabledDjStyles: ['beat-gate-cut', 'backspin-slam', 'nonexistent-style'] },
        ui: { theme: 'amoled' },
        downloads: { keepLikes: 999, maxCacheGb: 12.5 },
        desktop: { discordRpc: true, globalHotkeys: false, discordShowPaused: false },
      },
    });
    expect(put.statusCode).toBe(200);
    const saved = put.json();
    expect(saved.automix.djProfile).toBe('club');
    expect(saved.automix.disabledDjStyles).toEqual(['beat-gate-cut']);
    expect(saved.ui.theme).toBe('amoled');
    expect(saved.downloads.keepLikes).toBe(200);
    expect(saved.downloads.maxCacheGb).toBe(12.5);
    expect(saved.desktop).toEqual({
      discordRpc: true, globalHotkeys: false, autoUpdateOnLaunch: false,
      discordShowPaused: false, discordShowStyle: true, discordShowTimestamps: true,
      discordShowGithub: true,
    });

    // Legacy 'emerald' theme normalizes to 'dark'; reset automix settings back to defaults
    const legacy = await app.app.inject({ method: 'PUT', url: '/api/settings', payload: { ui: { theme: 'emerald' as never }, automix: DEFAULT_AUTOMIX_SETTINGS } });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().ui.theme).toBe('dark');
  });

  it('supports style override in GET /api/automix/plan and POST /api/automix/mix-now', async () => {
    const { db } = app.services;
    const now = Date.now();
    const ta = creativeTrack('plan-a', 124);
    const tb = creativeTrack('plan-b', 124);
    for (const [id, tr] of [['plan-a', ta], ['plan-b', tb]] as const) {
      q(db, 'INSERT INTO tracks(id, content_hash, title, artist, duration, provider, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, `hash-${id}`, id, 'DJ Test', tr.duration, 'local', now, now);
      q(db, "INSERT INTO analysis(content_hash, version, status, data, summary, updated_at) VALUES (?, ?, 'done', ?, ?, ?)")
        .run(`hash-${id}`, ANALYZER_VERSION, JSON.stringify(tr.analysis), JSON.stringify({ bpm: 124, camelot: '8A', energy: 0.7, rhythm: 0.9, lufs: -14 }), now);
    }

    const planRes = await app.app.inject('/api/automix/plan?from=plan-a&to=plan-b&style=space-reverb-wash');
    expect(planRes.statusCode, planRes.body).toBe(200);
    expect(planRes.json().plan.debug.djLab.style).toBe('space-reverb-wash');

    const badStyle = await app.app.inject('/api/automix/plan?from=plan-a&to=plan-b&style=invalid-style');
    expect(badStyle.statusCode).toBe(400);

    const mixNow = await app.app.inject({
      method: 'POST',
      url: '/api/automix/mix-now',
      payload: { fromId: 'plan-a', toId: 'plan-b', position: 64, style: 'spotify-4bar-s-drop' },
    });
    expect(mixNow.statusCode, mixNow.body).toBe(200);
    expect(mixNow.json().plan.debug.djLab.style).toBe('spotify-4bar-s-drop');
    expect(mixNow.json().plan.fromTrackId).toBe('plan-a');
    expect(mixNow.json().plan.toTrackId).toBe('plan-b');
  });

  it('sorts playlist harmonically with arc mode and emits playlist event', async () => {
    const { db } = app.services;
    const now = Date.now();
    const specs = [
      ['sort-1', 100, '8A', 0.25],
      ['sort-2', 128, '8A', 0.9],
      ['sort-3', 102, '8A', 0.3],
      ['sort-4', 124, '9A', 0.7],
    ] as const;
    for (const [id, bpm, camelot, energy] of specs) {
      q(db, 'INSERT INTO tracks(id, content_hash, title, artist, duration, provider, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, `hash-${id}`, id, `Artist ${id}`, 180, 'local', now, now);
      q(db, "INSERT INTO analysis(content_hash, version, status, summary, updated_at) VALUES (?, ?, 'done', ?, ?)")
        .run(`hash-${id}`, ANALYZER_VERSION, JSON.stringify({ bpm, camelot, energy, rhythm: 0.8, lufs: -15 }), now);
    }
    const pl = (await app.app.inject({ method: 'POST', url: '/api/playlists', payload: { name: 'Mix Set', trackIds: specs.map(s => s[0]) } })).json();
    const eventsSeen: unknown[] = [];
    const off = app.services.events.on((e) => { if (e.type === 'playlists') eventsSeen.push(e); });
    const sortRes = await app.app.inject({ method: 'POST', url: `/api/playlists/${pl.id}/sort-harmonic`, payload: { mode: 'arc' } });
    off();
    expect(sortRes.statusCode, sortRes.body).toBe(200);
    expect(sortRes.json().count).toBe(4);
    expect(sortRes.json().orderedIds).toHaveLength(4);
    expect(eventsSeen.some((e: any) => e.playlistId === pl.id)).toBe(true);
  });

  it('provides smart presets, audio smart rules, enriched stats, fuzzy duplicates + merge, and analysis status/batch', async () => {
    const { db } = app.services;
    const now = Date.now();
    const presetsRes = await app.app.inject('/api/smart-playlists/presets');
    expect(presetsRes.statusCode).toBe(200);
    expect(presetsRes.json().presets).toHaveLength(4);

    // Fuzzy duplicate pair: same artist + title, duration within 2s, FLAC vs MP3
    q(db, 'INSERT INTO tracks(id, content_hash, title, artist, duration, codec, bitrate, sample_rate, provider, play_count, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('dup-mp3', 'hash-dup-mp3'.padEnd(64, '0'), 'Midnight City!', 'M83', 241, 'mp3', 192000, 44100, 'local', 1, now, now);
    q(db, 'INSERT INTO tracks(id, content_hash, title, artist, duration, codec, bitrate, sample_rate, provider, play_count, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('dup-flac', 'hash-dup-flac'.padEnd(64, '1'), 'Midnight City', 'M83', 242.5, 'flac', 950000, 44100, 'local', 2, now, now);
    q(db, "INSERT INTO analysis(content_hash, version, status, summary, updated_at) VALUES (?, ?, 'done', ?, ?)")
      .run('hash-dup-flac'.padEnd(64, '1'), ANALYZER_VERSION, JSON.stringify({ bpm: 145, camelot: '10B', energy: 0.8, rhythm: 0.75, lufs: -12 }), now);

    const smart = await app.app.inject({
      method: 'POST',
      url: '/api/smart-playlists',
      payload: { name: 'High BPM', rules: { bpmMin: 140, bpmMax: 160, camelot: ['10B'], minRhythm: 0.5, lufsMin: -20, lufsMax: -8 } },
    });
    expect(smart.statusCode, smart.body).toBe(200);
    const smartTracks = (await app.app.inject(`/api/smart-playlists/${smart.json().id}`)).json().tracks;
    expect(smartTracks).toContain('dup-flac');
    expect(smartTracks).not.toContain('dup-mp3');

    const dupsRes = await app.app.inject('/api/library/duplicates');
    expect(dupsRes.statusCode).toBe(200);
    const fuzzy = dupsRes.json().fuzzyGroups.find((g: { recommendedKeepId: string }) => g.recommendedKeepId === 'dup-flac');
    expect(fuzzy).toBeDefined();

    const mergeRes = await app.app.inject({
      method: 'POST',
      url: '/api/library/duplicates/merge',
      payload: { keepId: 'dup-flac', removeIds: ['dup-mp3'] },
    });
    expect(mergeRes.statusCode, mergeRes.body).toBe(200);
    expect(mergeRes.json().keep).toBe('dup-flac');
    expect(app.services.lib.get('dup-flac')?.play_count).toBe(3);

    // Log a transition rating to verify transitionStats
    const logId = app.services.automix.log({
      plan: {
        id: 'stat-plan-1',
        version: PLANNER_VERSION,
        fromTrackId: 'plan-a',
        toTrackId: 'plan-b',
        method: 'beatmatch_blend',
        aExit: 100,
        bEntry: 0,
        duration: 8,
        gap: 0,
        swapAt: 4,
        gainA: 0,
        gainB: 0,
        tempoB: [[0, 1], [8, 1]],
        beatAlign: undefined,
        automation: [],
        confidence: 0.9,
        reasons: [],
        debug: { djLab: { style: 'club-beatmatch-blend' } },
      },
      outcome: {},
    });
    app.services.automix.rate(logId, 'good', null);

    const statsRes = await app.app.inject('/api/library/statistics');
    expect(statsRes.statusCode).toBe(200);
    const stats = statsRes.json();
    expect(Array.isArray(stats.bpmHistogram)).toBe(true);
    expect(Array.isArray(stats.keyDistribution)).toBe(true);
    expect(stats.dailyPlays).toHaveLength(30);
    expect(stats.transitionStats).toMatchObject({ total: 1, ratedGood: 1, ratedBad: 0 });

    const anStatus = await app.app.inject('/api/analysis/status');
    expect(anStatus.statusCode).toBe(200);
    expect(anStatus.json()).toMatchObject({ workers: expect.any(Number), total: expect.any(Number), done: expect.any(Number) });

    const batchRes = await app.app.inject({ method: 'POST', url: '/api/analysis/batch', payload: { mode: 'missing' } });
    expect(batchRes.statusCode).toBe(200);
    expect(batchRes.json().ok).toBe(true);
  });

  it('cancels the pending PCM read and removes its output when closing the exporter', async () => {
    const file = path.join(rootDir, 'cancel.wav');
    writeStereoSineWav(file, 1, 150);
    const row = await app.services.lib.importFile(file, path.basename(file), 'linked');
    const exporter = new MixExportManager(app.services);
    let active = false;
    const read = vi.spyOn(app.services.pcm, 'read').mockImplementation(async (...args) => {
      active = true;
      const signal: AbortSignal | undefined = args[4];
      await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
      active = false;
      throw new Error('cancelled');
    });
    try {
      const job = exporter.start('test', 'cancel', [{ trackId: row.track.id, entryId: 1 }], 'wav');
      expect(active).toBe(true);
      await exporter.close();
      expect(active).toBe(false);
      expect(fs.existsSync(job.dir)).toBe(false);
    } finally { read.mockRestore(); }
  });

  it('exports the next track after an inaccurate end cue and keeps a Cyrillic filename', async () => {
    const ids: string[] = [];
    for (const hz of [220, 330]) {
      const file = path.join(rootDir, `tone-${hz}.wav`);
      writeStereoSineWav(file, 1, hz);
      ids.push((await app.services.lib.importFile(file, path.basename(file), 'linked')).track.id);
    }
    const playlist = await app.app.inject({ method: 'POST', url: '/api/playlists', payload: { name: 'Микс', trackIds: ids } });
    const pair = app.services.automix.plan(ids[0], ids[1]);
    const plan = vi.spyOn(app.services.automix, 'plan').mockReturnValue({ ...pair, plan: { ...pair.plan, aExit: 30 } });
    const start = await app.app.inject({ method: 'POST', url: `/api/playlists/${playlist.json().id}/export-mix`, payload: { format: 'wav' } });
    const url = `/api/mix-exports/${start.json().jobId}`;
    try {
      const state = await vi.waitFor(async () => {
        const job = (await app.app.inject(url)).json();
        expect(job.status).not.toBe('running');
        return job;
      }, { timeout: 30000 });
      expect(state.status, state.error).toBe('done');
      expect(state.chapters[1].startSec).toBeCloseTo(1, 1);
      expect(state.chapters[1].endSec).toBeCloseTo(2, 1);
      const dl = await app.app.inject(url + '/download');
      expect(dl.statusCode).toBe(200);
      expect(dl.headers['content-disposition']).toContain("filename*=UTF-8''" + encodeURIComponent('Микс.wav'));
      expect(dl.rawPayload.subarray(44 + 44100 * 6).some(b => b !== 0)).toBe(true);
    } finally {
      plan.mockRestore();
      await app.app.inject({ method: 'DELETE', url });
    }
  });

  it('watches folders, exports offline mix WAV + TXT/CUE tracklists, and handles LAN sync/handoff/remote auth', async () => {
    const wav1 = path.join(watchDir, 'Artist A - Track One.wav');
    const wav2 = path.join(watchDir, 'Artist B - Track Two.wav');
    writeStereoSineWav(wav1, 8.0, 220);
    writeStereoSineWav(wav2, 8.0, 330);

    const addWatch = await app.app.inject({ method: 'POST', url: '/api/watch-folders', payload: { path: watchDir } });
    expect(addWatch.statusCode, addWatch.body).toBe(200);
    expect(addWatch.json().scan.added, addWatch.body).toBe(2);

    const listWatch = await app.app.inject('/api/watch-folders');
    expect(listWatch.json().folders).toHaveLength(1);
    const folderId = listWatch.json().folders[0].id;
    const rescan = await app.app.inject({ method: 'POST', url: `/api/watch-folders/${folderId}/scan` });
    expect(rescan.statusCode).toBe(200);
    expect(rescan.json().scanned).toBe(2);

    // Offline Multi-Track Mix Export using the 2 real WAV tracks
    const trackIds = app.services.lib.all()
      .filter((t) => t.title === 'Track One' || t.title === 'Track Two')
      .map((t) => t.id);
    expect(trackIds).toHaveLength(2);
    const pl = (await app.app.inject({ method: 'POST', url: '/api/playlists', payload: { name: 'Export Mix', trackIds } })).json();

    const exportStart = await app.app.inject({ method: 'POST', url: `/api/playlists/${pl.id}/export-mix`, payload: { format: 'wav' } });
    expect(exportStart.statusCode, exportStart.body).toBe(200);
    const { jobId } = exportStart.json();

    let state: any = null;
    for (let i = 0; i < 100; i++) {
      state = (await app.app.inject(`/api/mix-exports/${jobId}`)).json();
      if (state.status === 'done' || state.status === 'error') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(state?.status, state?.error).toBe('done');
    expect(state.chapters).toHaveLength(2);

    const dl = await app.app.inject(`/api/mix-exports/${jobId}/download`);
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toContain('attachment');
    expect(dl.rawPayload.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(dl.rawPayload.readUInt32LE(4) + 8).toBe(dl.rawPayload.length);
    expect(dl.rawPayload.readUInt32LE(40) + 44).toBe(dl.rawPayload.length);

    const txt = await app.app.inject(`/api/mix-exports/${jobId}/tracklist?format=txt`);
    expect(txt.statusCode).toBe(200);
    expect(txt.body).toContain('Export Mix');

    const cue = await app.app.inject(`/api/mix-exports/${jobId}/tracklist?format=cue`);
    expect(cue.statusCode).toBe(200);
    expect(cue.body).toContain('TRACK 01 AUDIO');

    const delExport = await app.app.inject({ method: 'DELETE', url: `/api/mix-exports/${jobId}` });
    expect(delExport.statusCode).toBe(200);

    // LAN Info, Sync Bundle, Handoff, Remote Control, and LAN Host Guard
    const lanInfo = (await app.app.inject('/api/lan/info')).json();
    expect(typeof lanInfo.token).toBe('string');
    expect(lanInfo.token.length).toBeGreaterThanOrEqual(16);
    expect(JSON.parse(lanInfo.qrPayload).token).toBe(lanInfo.token);

    // Authenticated LAN caller on non-loopback host reaches LAN/remote/handoff/cover endpoints
    const lanBundle = await app.app.inject({
      method: 'GET',
      url: '/api/lan/sync-bundle',
      headers: { host: '192.168.1.50:4850', 'x-access-token': lanInfo.token },
    });
    expect(lanBundle.statusCode).toBe(200);
    expect(lanBundle.json().playlists.length).toBeGreaterThanOrEqual(1);

    const sync = (payload: LanSyncBundle) => app.app.inject({ method: 'POST', url: '/api/lan/sync-bundle', payload });
    const readBundle = async () => (await app.app.inject('/api/lan/sync-bundle?analysis=0')).json();
    const localPlaylist = lanBundle.json().playlists[0];
    const update = {
      ...localPlaylist, updatedAt: localPlaylist.updatedAt + 1,
      tracks: [{ trackId: 'not-transferred-yet', position: 0, addedAt: localPlaylist.updatedAt }],
    };
    expect((await sync({ playlists: [update] })).json().merged.deferredPlaylists).toBe(1);
    expect((await readBundle()).playlists.find((p: { id: string }) => p.id === update.id)).toEqual(localPlaylist);
    update.tracks[0].trackId = trackIds[1];
    expect((await sync({ playlists: [update] })).json().merged.playlists).toBe(1);
    expect((await app.app.inject(`/api/playlists/${update.id}`)).json().entries.map((e: { trackId: string }) => e.trackId)).toEqual([trackIds[1]]);

    await app.app.inject({ method: 'DELETE', url: `/api/playlists/${update.id}` });
    expect((await readBundle()).playlistDeletions).toContainEqual({ id: update.id, updatedAt: expect.any(Number) });
    await sync({ playlists: [update] });
    expect((await app.app.inject(`/api/playlists/${update.id}`)).statusCode).toBe(404);
    const deletedAt = update.updatedAt + 2;
    await sync({ playlists: [{ ...update, updatedAt: deletedAt - 1 }, { ...update, id: 'peer-playlist', updatedAt: deletedAt - 1 }],
      playlistDeletions: [{ id: 'peer-playlist', updatedAt: deletedAt }] });
    expect((await app.app.inject('/api/playlists/peer-playlist')).statusCode).toBe(404);

    const react = (value: number) => app.app.inject({ method: 'POST', url: `/api/tracks/${trackIds[0]}/reaction`, payload: { value } });
    await react(1);
    const lastLike = (await readBundle()).reactions.find((r: { trackId: string }) => r.trackId === trackIds[0]);
    await react(0);
    await sync({ reactions: [lastLike] });
    expect((await readBundle()).reactions.find((r: { trackId: string }) => r.trackId === trackIds[0]).value).toBe(0);

    // Unauthenticated non-loopback caller is still blocked with 421
    const unauthLan = await app.app.inject({
      method: 'GET',
      url: '/api/lan/sync-bundle',
      headers: { host: '192.168.1.50:4850' },
    });
    expect(unauthLan.statusCode).toBe(421);

    // Handoff + Remote Command + onRemoteCommand hook
    const commandsReceived: unknown[] = [];
    app.services.onRemoteCommand = (command, value) => { commandsReceived.push({ command, value }); };
    const handoffPost = await app.app.inject({
      method: 'POST',
      url: '/api/handoff',
      headers: { host: '192.168.1.50:4850' },
      query: { token: lanInfo.token },
      payload: { trackId: trackIds[0], positionSec: 0.5, playing: true },
    });
    expect(handoffPost.statusCode).toBe(200);
    expect((await app.app.inject('/api/handoff')).json().snapshot.trackId).toBe(trackIds[0]);

    const cmdRes = await app.app.inject({
      method: 'POST',
      url: '/api/remote/command',
      payload: { command: 'seek', value: 42 },
    });
    expect(cmdRes.statusCode).toBe(200);
    expect(commandsReceived).toEqual([{ command: 'seek', value: 42 }]);

    await app.app.inject({ method: 'DELETE', url: `/api/watch-folders/${folderId}` });
  });
});
