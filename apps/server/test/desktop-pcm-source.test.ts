import Fastify from 'fastify';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import type { Services } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { FfmpegTools } from '../src/ffmpeg.ts';
import { PcmCache } from '../src/pcmCache.ts';
import { registerPlaybackRoutes } from '../src/routes/playback.ts';

it('only returns native cache paths to the desktop capability holder', async () => {
  const app = Fastify();
  const source = { sourceId: 'key_48000', path: 'private.part', finalPath: 'private.f32', partPath: 'private.part',
    format: 'f32le', totalFrames: 100, availableFrames: 32, complete: false };
  let mediaId = 'a';
  const pcm = { status: vi.fn(() => null), open: vi.fn(() => ({})), pin: vi.fn(), nativeSource: vi.fn(async () => source) };
  const cfg = { desktopPlaybackToken: 'host-secret', accessToken: 'browser-secret' };
  const services = { cfg, pcm, lib: { media: () => ({ id: mediaId, title: 'A', artist: 'Artist', provider: 'local', content_hash: 'hash', duration: 1 }), mixingPolicy: new Map([['local', true]]) },
    providers: { caps: () => ({ playback: true, caching: 'persistent' }) }, publicMusic: { pcmKey: () => 'key' },
    analysis: { prioritize: vi.fn(), get: () => null }, automix: {}, wave: {}, db: { prepare: () => ({ get: () => undefined }) } } as unknown as Services;
  registerPlaybackRoutes(app, services);
  const payload = { trackId: 'a', sampleRate: 48000, start: 0, frames: 32 };
  try {
    for (const headers of [{}, { 'x-mora-desktop-token': 'wrong' }, { cookie: 'token=host-secret' }, { authorization: 'Bearer browser-secret' }]) {
      const r = await app.inject({ method: 'POST', url: '/internal/desktop/pcm-source', headers, payload });
      expect(r.statusCode).toBe(403);
      expect(r.body).not.toContain('private');
    }
    const headers = { 'x-mora-desktop-token': 'host-secret' };
    const ok = await app.inject({ method: 'POST', url: '/internal/desktop/pcm-source', headers, payload });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ...source, track: { binding: false } });
    mediaId = 'other';
    const bound = await app.inject({ method: 'POST', url: '/internal/desktop/pcm-source', headers, payload });
    expect(bound.json().track.binding).toBe(true);
    expect(pcm.nativeSource).toHaveBeenCalledTimes(2);
    const invalid = await app.inject({ method: 'POST', url: '/internal/desktop/pcm-source', headers, payload: { ...payload, frames: 32769 } });
    expect(invalid.statusCode).toBe(400);
    cfg.desktopPlaybackToken = '';
    const disabled = await app.inject({ method: 'POST', url: '/internal/desktop/pcm-source', headers, payload });
    expect(disabled.statusCode).toBe(403);
  } finally { await app.close(); }
});

it('drops only the disconnected desktop reader while another client waits for the same frames', async () => {
  const app = Fastify();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-native-wait-'));
  const cfg = loadConfig({ dataDir: dir, desktopPlaybackToken: 'host-secret', pcmCacheFormat: 's16le' });
  const pcm = new PcmCache(cfg, new FfmpegTools(cfg.ffmpeg, cfg.ffprobe));
  const entry = pcm.open('shared', 48000, signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), 1);
  registerPlaybackRoutes(app, {
    cfg, pcm, lib: { media: () => ({ id: 'a', title: 'A', provider: 'local', content_hash: 'shared', duration: 1 }), mixingPolicy: new Map() },
    providers: { caps: () => ({ playback: true, caching: 'persistent' }) }, publicMusic: { pcmKey: () => 'shared' },
    analysis: { prioritize: vi.fn(), get: () => null }, db: { prepare: () => ({ get: () => undefined }) },
  } as unknown as Services);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = (signal?: AbortSignal) => fetch(base + '/internal/desktop/pcm-source', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-mora-desktop-token': 'host-secret' },
    body: JSON.stringify({ trackId: 'a', sampleRate: 48000, frames: 2 }), signal,
  });
  const cancelled = new AbortController();
  const first = request(cancelled.signal), second = request();
  try {
    await vi.waitFor(() => expect(entry.waiters.size).toBe(2));
    cancelled.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(entry.waiters.size).toBe(1));
    expect(entry.readers).toBe(1);
    expect(entry.abort.signal.aborted).toBe(false);
    entry.bytes = 8;
    for (const wake of entry.waiters) wake();
    const response = await second;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ availableFrames: 2, complete: false });
    expect(entry.readers).toBe(0);
    expect(entry.waiters.size).toBe(0);
  } finally {
    pcm.shutdown();
    await Promise.allSettled([first, second]);
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('reports progressive and renamed cache files, format and decoder errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-native-source-'));
  const cfg = loadConfig({ dataDir: dir, pcmCacheFormat: 's16le' });
  const cache = new PcmCache(cfg, new FfmpegTools(cfg.ffmpeg, cfg.ffprobe));
  const part = path.join(dir, 'a.part'), file = path.join(dir, 'a.s16h');
  const entry = { key: 'a_48000', part, file, bytes: 8, done: false, error: null as string | null,
    estimatedFrames: 10, lastUse: 0, readers: 0, waiters: new Set<() => void>() };
  const source = () => cache.nativeSource(entry as unknown as ReturnType<PcmCache['open']>, 0, 2);
  try {
    fs.writeFileSync(part, Buffer.alloc(8));
    expect(await source()).toMatchObject({ path: part, partPath: part, finalPath: file, format: 's16h', availableFrames: 2, totalFrames: 10, complete: false });
    fs.renameSync(part, file); entry.done = true;
    expect(await source()).toMatchObject({ path: file, totalFrames: 2, complete: true });
    entry.error = 'decoder failed';
    await expect(source()).rejects.toThrow('decoder failed');
    expect(entry.readers).toBe(0);
  } finally { cache.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it.runIf(process.platform === 'win32')('publishes only whole frames from the decoder file and cleans up interrupted generations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-native-direct-'));
  const cfg = loadConfig({ dataDir: dir, desktopPlaybackToken: 'host-secret' });
  const ff = new FfmpegTools(cfg.ffmpeg, cfg.ffprobe);
  const piped = vi.spyOn(ff, 'decode');
  const direct = vi.spyOn(ff, 'decodeToFile').mockImplementation((gate, _options, output) => {
    const script = `
      const fs = require('node:fs');
      fs.writeSync(1, Buffer.alloc(13, 7));
      const timer = setInterval(() => {
        if (!fs.existsSync(process.argv[1])) return;
        clearInterval(timer);
        fs.writeSync(1, Buffer.alloc(3, 7));
      }, 10);
    `;
    return spawn(process.execPath, ['-e', script, gate], { stdio: ['ignore', output, 'pipe'], windowsHide: true }) as ChildProcessByStdio<null, null, Readable>;
  });
  const cache = new PcmCache(cfg, ff);
  const gate = path.join(dir, 'release');
  try {
    const abandoned = cache.open('track', 48000, async () => gate, 5);
    expect(await cache.nativeSource(abandoned, 0, 1, 1500)).toMatchObject({ path: abandoned.part, availableFrames: 1, complete: false });
    expect(cache.status('track', 48000)?.bytes).toBe(8);
    cache.cancel('track', 48000);
    await expect(cache.nativeSource(abandoned)).rejects.toThrow('отменено');

    const replacement = cache.open('track', 48000, async () => gate, 5);
    expect(replacement.part).not.toBe(abandoned.part);
    expect((await cache.read(replacement, 0, 1, 1500)).data).toEqual(Buffer.alloc(8, 7));
    fs.writeFileSync(gate, '');
    expect(await cache.nativeSource(replacement, 0, 3, 1500)).toMatchObject({ path: replacement.file, availableFrames: 2, totalFrames: 2, complete: true });
    expect((await cache.read(replacement, 1, 1)).data).toEqual(Buffer.alloc(8, 7));
    expect(fs.existsSync(replacement.part)).toBe(false);
    await vi.waitFor(() => expect(fs.existsSync(abandoned.part)).toBe(false));
    expect(direct).toHaveBeenCalledTimes(2);
    expect(piped).not.toHaveBeenCalled();
  } finally { cache.shutdown(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});
