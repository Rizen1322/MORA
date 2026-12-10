import { expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventHub } from '../../server/src/events.ts';
import { DesktopAnalyser, DesktopAudioContext } from '../../web/src/audio/desktop-engine.ts';
import type { DesktopBridge } from '../../web/src/lib/desktop.ts';
import { createPlaybackHost } from '../playback.ts';
import { DEFAULT_AUTOMIX_SETTINGS } from '@automix/core';

const capture = vi.hoisted(() => ({ emit: (_event: unknown) => {}, command: vi.fn() }));
vi.mock('../lib/rust-audio.mjs', () => ({ RustAudio: class {
  process: object | null = null;
  constructor(_file: string, emit: (e: unknown) => void) { capture.emit = emit; }
  start = async () => { this.process = {}; return { sampleRate: 48000, queueFrames: 2048 }; };
  stop = async () => { this.process = null; };
  feedFile = async () => {};
  command = async (value: Record<string, unknown>) => {
    capture.command(value);
    if (value.cmd !== 'start') return;
    queueMicrotask(() => capture.emit({ type: 'tick', clock: 0, paused: value.paused === true, main: value.deck,
      decks: [0, 1].map(deck => ({ token: deck === value.deck ? value.token : null, playing: deck === value.deck,
        position: value.frame, totalFrames: 480000, starved: false, ratio: 1, bufferedAhead: 32768 })),
      transition: null, limiterDb: 0, peak: 0 }));
  };
} }));

it('keeps the spectrum stream alive across waveform backpressure', async () => {
  capture.command.mockClear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-audio-events-'));
  const app = Fastify();
  const host = await createPlaybackHost(app, dir, dir, () => ({ origin: 'http://127.0.0.1', accessToken: '', pcmToken: '' }),
    { events: new EventHub(), lib: { dislikedTrackIds: () => [] } } as any);
  const abort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/desktop/audio-events`, { signal: abort.signal });
    reader = response.body!.getReader();
    await reader.read(); // connection comment
    const started = await app.inject({ method: 'POST', url: '/api/desktop/audio-start', payload: {} });
    expect(started.statusCode).toBe(200);
    expect(capture.command).toHaveBeenCalledWith({ cmd: 'waveform', enabled: true });
    const samples = Array.from({ length: 2048 }, (_, i) => .37 * Math.sin(2 * Math.PI * 32 * i / 2048));
    // Native stdout can deliver multiple waveform packets in one event-loop turn.
    for (let i = 0; i < 20; i++) capture.emit({ type: 'waveform', samples });
    let text = '';
    while (!text.includes('\n\n')) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      text += new TextDecoder().decode(chunk.value);
    }
    const event = JSON.parse(text.split('\n\n').find(line => line.startsWith('data: '))!.slice(6));
    expect(event.type).toBe('waveform');
    const analyser = new DesktopAnalyser(new DesktopAudioContext(48000, 2048, {} as DesktopBridge));
    analyser.feed(event.samples);
    const bins = new Uint8Array(1024);
    analyser.getByteFrequencyData(bins);
    expect(bins[32]).toBeGreaterThan(100);
    await new Promise(resolve => setTimeout(resolve, 25));
    capture.emit({ type: 'test-connected' });
    while (!text.includes('test-connected')) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      text += new TextDecoder().decode(chunk.value);
    }
    abort.abort();
    await vi.waitFor(() => expect(capture.command).toHaveBeenCalledWith({ cmd: 'waveform', enabled: false }));
  } finally {
    abort.abort();
    await reader?.cancel().catch(() => {});
    await host.close();
    app.server.closeAllConnections();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('publishes the latest pause to LAN after an in-flight play update', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-remote-state-'));
  const app = Fastify();
  const playing: boolean[] = [];
  let release!: () => void;
  const playingInFlight = new Promise<void>(resolve => { release = resolve; });
  app.post<{ Body: { trackId: string | null; playing: boolean } }>('/api/remote/state', async request => {
    if (request.body.trackId === 'track') {
      playing.push(request.body.playing);
      if (request.body.playing) await playingInFlight;
    }
    return { ok: true };
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    if (new URL(url).pathname !== '/internal/desktop/pcm-source') return Response.json({});
    return Response.json({ sourceId: 'pcm', path: 'stub', finalPath: 'stub', format: 's16h',
      complete: true, totalFrames: 480000, availableFrames: 480000,
      track: { trackId: 'track', title: 'Track', artist: '', duration: 10, mixingAllowed: false } });
  }));
  const host = await createPlaybackHost(app, dir, dir, () => ({ origin: 'http://127.0.0.1', accessToken: '', pcmToken: '' }),
    { events: new EventHub(), lib: { dislikedTrackIds: () => [] } } as any);
  const mix = (operation: string, payload: unknown[]) => app.inject({ method: 'POST', url: `/api/desktop/native-mix/${operation}`, payload });
  try {
    expect((await mix('startSource', [{ trackId: 'track', entryId: 'entry' }, { sampleRate: 48000, position: 0 }])).statusCode).toBe(200);
    await vi.waitFor(() => expect(playing).toEqual([true]));
    expect((await mix('command', ['pause'])).json().playing).toBe(false);
    release();
    await vi.waitFor(() => expect(playing).toEqual([true, false]));
  } finally {
    release();
    await host.close();
    await app.close();
    vi.unstubAllGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('restores a sought position with the durable queue, then removes the checkpoint on Stop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-queue-checkpoint-'));
  const file = path.join(dir, 'playback-recovery.json');
  const journal = path.join(dir, 'playback-recovery-position.json');
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/api/settings') return Response.json({ automix: DEFAULT_AUTOMIX_SETTINGS });
    if (endpoint !== '/internal/desktop/pcm-source') return Response.json({}, { status: 404 });
    const { trackId } = JSON.parse(String(init?.body));
    return Response.json({ sourceId: trackId, path: 'stub', finalPath: 'stub', format: 's16h',
      complete: true, totalFrames: 480000, availableFrames: 480000,
      track: { trackId, title: 'Track', artist: '', duration: 10, mixingAllowed: false } });
  }));
  async function launch() {
    const app = Fastify();
    const host = await createPlaybackHost(app, dir, dir, () => ({ origin: 'http://127.0.0.1', accessToken: '', pcmToken: '' }),
      { events: new EventHub(), lib: { dislikedTrackIds: () => [] } } as any);
    const mix = (operation: string, payload: unknown[] = []) =>
      app.inject({ method: 'POST', url: `/api/desktop/native-mix/${operation}`, payload }).then(response => response.json());
    const close = async (preserve = false) => { await host.close(preserve); await app.close(); };
    return { app, mix, close };
  }
  let session = await launch();
  try {
    const first = { trackId: 'track', entryId: 'entry' };
    const manifest = [first, { trackId: 'tail', entryId: 'tail-entry' }];
    const started = await session.mix('startSource', [first, { sampleRate: 48000, position: 0 }]);
    await session.mix('prepareQueue', [1, [], first.trackId, [], true, manifest, started.queueToken]);
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(file, 'utf8')).snapshot?.queue).toEqual(manifest));
    const before = fs.readFileSync(file, 'utf8');
    await session.mix('command', ['seekto', 4.25]);
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(journal, 'utf8')).position).toBe(4.25));
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    await session.close(true);

    session = await launch();
    const restored = await session.app.inject({ method: 'POST', url: '/api/desktop/recovery', payload: { restore: true } });
    expect(restored.statusCode).toBe(200);
    expect(await session.mix('state')).toMatchObject({ queue: manifest, position: 4.25 });
    await session.mix('stop');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).snapshot).toBeNull();
    expect(fs.existsSync(journal)).toBe(false);
  } finally {
    await session.close();
    vi.unstubAllGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
