import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { CHUNK_FRAMES, DEFAULT_AUTOMIX_SETTINGS, planRequestedTransition, planTransition } from '@automix/core';
import { describe, expect, it, vi } from 'vitest';
import { EventHub } from '../../server/src/events.ts';
import { DesktopPlayback } from '../../desktop-tauri/lib/desktop-playback.ts';
import { createPlaybackHost } from '../../desktop-tauri/playback.ts';

describe('Wave 2 DesktopPlayback mixnow & snapshot', () => {
  it('invokes /api/automix/mix-now with style regardless of mixOnNext and arms immediately even before EOF', async () => {
    let completeA = false;
    let host: DesktopPlayback;
    const mixNowCalls: any[] = [];
    const commands: any[] = [];
    const snapshots: any[] = [];

    const audio = {
      process: {},
      start: vi.fn(async () => ({ sampleRate: 48000, queueFrames: 2048 })),
      feedFile: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      command: vi.fn(async (value: any) => {
        commands.push(value);
        if (value.cmd === 'start') {
          queueMicrotask(() => host.onEvent({
            type: 'tick',
            clock: 0,
            paused: false,
            main: value.deck,
            decks: [0, 1].map(deck => ({
              token: deck === value.deck ? value.token : null,
              playing: deck === value.deck,
              position: value.frame,
              totalFrames: 180 * 48000,
              starved: false,
              ratio: 1,
              bufferedAhead: CHUNK_FRAMES,
            })),
            transition: null,
            limiterDb: 0,
            peak: 0,
          }));
        }
      }),
    };

    const track = (id: string) => ({ id, duration: 180, mixingAllowed: true, analysis: null });
    const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (pathname === '/internal/desktop/pcm-source') {
        const done = body.trackId === 'b' || completeA;
        return Response.json({
          sourceId: body.trackId,
          path: `${body.trackId}.f32`,
          finalPath: `${body.trackId}.f32`,
          partPath: '',
          format: 'f32le',
          totalFrames: (done ? 180 : 60) * 48000,
          availableFrames: done ? 180 * 48000 : 10 * 48000,
          complete: done,
          track: {
            trackId: body.trackId,
            title: `Track ${body.trackId.toUpperCase()}`,
            artist: 'Artist',
            album: 'Night Mix',
            duration: 180,
            coverUrl: `https://cdn.example.com/${body.trackId}.jpg`,
            mixingAllowed: true,
          },
        });
      }
      if (pathname === '/api/settings') {
        return Response.json({ automix: { ...DEFAULT_AUTOMIX_SETTINGS, mixOnNext: false } });
      }
      if (pathname === '/api/automix/plan') {
        return Response.json({ plan: planTransition(track('a'), track('b'), DEFAULT_AUTOMIX_SETTINGS), pending: [] });
      }
      if (pathname === '/api/automix/mix-now') {
        mixNowCalls.push(body);
        const plan = planRequestedTransition(track(body.from), track(body.to), body.position, DEFAULT_AUTOMIX_SETTINGS);
        plan.debug = {
          ...plan.debug,
          djLab: { style: body.style ?? 'club-echo-drop', name: 'Клубный echo-drop', category: 'upgraded' },
        };
        return Response.json({ plan });
      }
      return Response.json({});
    };

    host = new DesktopPlayback(audio, {
      backend: () => ({ origin: 'http://127.0.0.1', accessToken: '', pcmToken: 'secret' }),
      ready: vi.fn(),
      track: vi.fn(),
      snapshot: snap => snapshots.push(snap),
      fetch: fetcher as typeof fetch,
    });

    try {
      await host.startSource({ trackId: 'a', entryId: 'entry-a' }, { sampleRate: 48000, position: 12, volume: 0.8 });
      await host.prepareQueue(1, [{ trackId: 'b', entryId: 'entry-b' }], 'a');
      await vi.waitFor(() => expect(host.state().nextTrack?.plan).toBeDefined());
      // Not complete yet, so normal plan is not armed yet.
      expect(commands.filter(c => c.cmd === 'arm')).toHaveLength(0);

      await host.command('mixnow', { style: 'club-echo-drop' });

      expect(mixNowCalls).toHaveLength(1);
      expect(mixNowCalls[0]).toMatchObject({ from: 'a', to: 'b', catchUp: true, style: 'club-echo-drop' });
      expect(mixNowCalls[0].position).toBeGreaterThanOrEqual(12);
      expect(mixNowCalls[0].position).toBeLessThanOrEqual(13);

      const armCmd = commands.findLast(c => c.cmd === 'arm');
      expect(armCmd).toBeDefined();
      expect(armCmd.transition.planId).toBe(host.state().nextTrack?.plan?.id);

      // Simulate active transition tick -> snapshot exposes activeDjStyle & transition info
      host.onEvent({
        type: 'tick',
        clock: 1,
        paused: false,
        main: 0,
        decks: [
          { token: host.state().currentTrack ? (commands.find(c => c.cmd === 'start').token) : null, playing: true, position: 14 * 48000, totalFrames: 180 * 48000, starved: false, ratio: 1, bufferedAhead: CHUNK_FRAMES },
          { token: armCmd.transition.toToken, playing: true, position: 0, totalFrames: 180 * 48000, starved: false, ratio: 1, bufferedAhead: CHUNK_FRAMES },
        ],
        transition: { active: true, planId: armCmd.transition.planId, t: 24000, late: false },
        limiterDb: 0,
        peak: 0,
      });

      const snap = host.snapshot();
      expect(snap).toMatchObject({
        trackId: 'a',
        title: 'Track A',
        artist: 'Artist',
        album: 'Night Mix',
        coverUrl: 'https://cdn.example.com/a.jpg',
        playing: true,
        volume: 0.8,
        activeDjStyle: 'Клубный echo-drop',
        transition: {
          active: true,
          styleId: 'club-echo-drop',
          styleName: 'Клубный echo-drop',
          toTrackId: 'b',
        },
      });
      expect(snapshots.length).toBeGreaterThan(0);
    } finally {
      await host.stop();
    }
  });
});

const mocks = vi.hoisted(() => ({
  playbackCommand: vi.fn(async () => ({ active: true, playing: true, currentTrack: { trackId: 'track-1' } })),
  playbackState: vi.fn(() => ({ active: true, playing: true, currentTrack: { trackId: 'track-1' } })),
  playbackSnapshot: vi.fn(() => ({
    trackId: 'track-1',
    title: 'Song One',
    artist: 'Artist One',
    album: 'Album One',
    coverUrl: '/api/tracks/track-1/cover',
    duration: 210,
    position: 42,
    playing: true,
    active: true,
    volume: 0.75,
    muted: false,
    repeat: 'off',
    activeDjStyle: null,
    transition: null,
  })),
  playbackSettings: vi.fn(async () => {}),
  applyDislikes: vi.fn(async () => {}),
  onSnapshot: null as ((s: any) => void) | null,
}));

vi.mock('../../desktop-tauri/lib/rust-audio.mjs', () => ({
  RustAudio: class {
    process = {};
    stop = async () => {};
    command = async () => {};
    devices = async () => [];
  },
}));

vi.mock('../../desktop-tauri/lib/windows-media.mjs', () => ({
  WindowsMedia: class {
    start() {}
    track() {}
    audioEvent() {}
    reset() {}
    async stop() {}
  },
}));

describe('Wave 2 playback host: like/dislike transport, remote commands, discord-rpc & remote state sync', () => {
  it('handles like/dislike toggle, remote commands, and /api/desktop/discord-rpc', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-wave2-host-'));
    const app = Fastify();
    const events = new EventHub();
    const reactions = new Map<string, number>();
    let remoteState: any = null;
    const receivedEvents: any[] = [];
    events.on(ev => receivedEvents.push(ev));

    app.post<{ Params: { id: string }; Body: { value: number } }>('/api/tracks/:id/reaction', async (req) => {
      if (req.body.value === 0) reactions.delete(req.params.id);
      else reactions.set(req.params.id, req.body.value);
      events.emit({ type: 'library', reason: 'reaction', trackId: req.params.id });
      return { ok: true, value: req.body.value };
    });

    app.post('/api/remote/state', async (req) => {
      remoteState = req.body;
      return { ok: true, state: remoteState };
    });

    const mockServices: any = {
      events,
      lib: {
        dislikedTrackIds: () => [...reactions.entries()].filter(([, v]) => v === -1).map(([id]) => id),
        trackDTO: (id: string) => ({ id, reaction: reactions.get(id) ?? 0 }),
        get: (id: string) => ({ id, album: 'Album One' }),
        sources: () => [{ meta: JSON.stringify({ coverUrl: 'https://cdn.example.com/1.jpg' }) }],
      },
    };

    const cmdSpy = vi.spyOn(DesktopPlayback.prototype, 'command').mockImplementation(mocks.playbackCommand as any);
    const stateSpy = vi.spyOn(DesktopPlayback.prototype, 'state').mockImplementation(mocks.playbackState as any);
    const snapSpy = vi.spyOn(DesktopPlayback.prototype, 'snapshot').mockImplementation(mocks.playbackSnapshot as any);
    const settingsSpy = vi.spyOn(DesktopPlayback.prototype, 'settings').mockImplementation(mocks.playbackSettings as any);
    const dislikeSpy = vi.spyOn(DesktopPlayback.prototype, 'applyDislikes').mockImplementation(mocks.applyDislikes as any);

    const host = await createPlaybackHost(
      app,
      dir,
      dir,
      () => ({ origin: 'http://127.0.0.1', accessToken: '', pcmToken: 'pcm' }),
      mockServices,
    );

    try {
      // Transport like toggles 0 -> 1 -> 0
      host.transport('like');
      await vi.waitFor(() => expect(reactions.get('track-1')).toBe(1));
      expect(receivedEvents.some(e => e.type === 'library' && e.trackId === 'track-1')).toBe(true);

      host.transport('like');
      await vi.waitFor(() => expect(reactions.has('track-1')).toBe(false));

      // Transport dislike sets -1 and calls applyDislikes
      host.transport('dislike');
      await vi.waitFor(() => expect(reactions.get('track-1')).toBe(-1));
      await vi.waitFor(() => expect(mocks.applyDislikes).toHaveBeenCalledWith(['track-1']));

      // Transport mixnow forwards directly
      host.transport('mixnow', { style: 'double-drop' });
      expect(mocks.playbackCommand).toHaveBeenCalledWith('mixnow', { style: 'double-drop' });

      // Remote command bridge
      expect(typeof mockServices.onRemoteCommand).toBe('function');
      await mockServices.onRemoteCommand('play');
      expect(mocks.playbackCommand).toHaveBeenCalledWith('play');

      await mockServices.onRemoteCommand('pause');
      expect(mocks.playbackCommand).toHaveBeenCalledWith('pause');

      await mockServices.onRemoteCommand('toggle');
      expect(mocks.playbackCommand).toHaveBeenCalledWith('pause'); // playing is true -> pause

      await mockServices.onRemoteCommand('next');
      expect(mocks.playbackCommand).toHaveBeenCalledWith('nexttrack');

      await mockServices.onRemoteCommand('prev');
      expect(mocks.playbackCommand).toHaveBeenCalledWith('previoustrack');

      await mockServices.onRemoteCommand('mixnow', { style: 'club-vinyl-brake' });
      expect(mocks.playbackCommand).toHaveBeenCalledWith('mixnow', { style: 'club-vinyl-brake' });

      await mockServices.onRemoteCommand('seek', 85);
      expect(mocks.playbackCommand).toHaveBeenCalledWith('seekto', 85);

      await mockServices.onRemoteCommand('like');
      expect(reactions.get('track-1')).toBe(1);

      await mockServices.onRemoteCommand('dislike');
      expect(reactions.get('track-1')).toBe(-1);

      // Remote state was synced in-process
      await vi.waitFor(() => expect(remoteState).toMatchObject({
        trackId: 'track-1',
        title: 'Song One',
        artist: 'Artist One',
        playing: true,
        positionSec: 42,
        durationSec: 210,
        volume: 0.75,
      }));

      // Discord RPC endpoint
      const rpcRes = await app.inject({
        method: 'POST',
        url: '/api/desktop/discord-rpc',
        payload: { enabled: true },
      });
      expect(rpcRes.statusCode).toBe(200);
      expect(rpcRes.json()).toEqual({ ok: true, enabled: true, discordRpc: true });

      const settingsRes = await app.inject({ method: 'GET', url: '/api/desktop/settings' });
      expect(settingsRes.json().discordRpc).toBe(true);
    } finally {
      cmdSpy.mockRestore();
      stateSpy.mockRestore();
      snapSpy.mockRestore();
      settingsSpy.mockRestore();
      dislikeSpy.mockRestore();
      await host.close();
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
