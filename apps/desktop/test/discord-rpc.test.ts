import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  DiscordRpc,
  OP_CLOSE,
  OP_FRAME,
  OP_HANDSHAKE,
  OP_PING,
  OP_PONG,
  buildActivity,
  decodeIpcFrames,
  decodeRoomJoinSecret,
  encodeIpcFrame,
  encodeRoomJoinSecret,
} from '../../desktop-tauri/lib/discord-rpc.mjs';

const decodedPayloads = (sock: { writes: Buffer[] }) =>
  decodeIpcFrames(Buffer.concat(sock.writes)).frames.map(f => f.payload as any);
const activityPayloads = (sock: { writes: Buffer[] }) =>
  decodedPayloads(sock).filter(p => p && typeof p === 'object' && p.cmd === 'SET_ACTIVITY');

class FakePipeSocket extends EventEmitter {
  writes: Buffer[] = [];
  destroyed = false;

  write(chunk: Buffer | string) {
    this.writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

describe('Discord IPC framing & buildActivity', () => {
  it('encodes and decodes UInt32LE opcode, UTF-8 byte length, and JSON payload', () => {
    const payload = { cmd: 'SET_ACTIVITY', title: 'Привет, мир!' };
    const frame = encodeIpcFrame(OP_FRAME, payload);
    const expectedJson = JSON.stringify(payload);
    const expectedLen = Buffer.byteLength(expectedJson, 'utf8');

    expect(frame.readUInt32LE(0)).toBe(OP_FRAME);
    expect(frame.readUInt32LE(4)).toBe(expectedLen);
    expect(frame.subarray(8).toString('utf8')).toBe(expectedJson);

    // Partial chunk decoding followed by remainder
    const part1 = frame.subarray(0, 10);
    const part2 = frame.subarray(10);
    const first = decodeIpcFrames(part1);
    expect(first.frames).toEqual([]);
    const second = decodeIpcFrames(Buffer.concat([first.rest, part2]));
    expect(second.frames).toEqual([{ opcode: OP_FRAME, payload }]);
    expect(second.rest.length).toBe(0);
  });

  it('returns null activity when no track is active', () => {
    expect(buildActivity(null)).toBeNull();
    expect(buildActivity({ trackId: null, title: '', artist: '' })).toBeNull();
  });

  it('builds activity with timestamps when playing, HTTPS cover, and Russian DJ transition style', () => {
    const activity = buildActivity({
      trackId: 't1',
      title: 'Ночной рейв',
      artist: 'MORA DJ',
      album: 'Club Session',
      coverUrl: 'https://cdn.example.com/cover.jpg',
      duration: 180,
      position: 45,
      playing: true,
      activeDjStyle: 'club-echo-drop',
      transition: { active: true, styleId: 'club-echo-drop' },
      now: 1_700_000_000_000,
    });

    expect(activity).toMatchObject({
      type: 2,
      details: 'Ночной рейв',
      state: 'MORA DJ',
      timestamps: { start: 1_700_000_000 - 45, end: 1_700_000_000 - 45 + 180 },
      assets: {
        large_image: 'https://cdn.example.com/cover.jpg',
        large_text: 'MORA AutoMix · Клубный echo-drop',
        small_image: 'mora_mix',
        small_text: 'Сведение: Клубный echo-drop',
      },
      instance: false,
    });
  });

  it('falls back to mora_logo for local cover URLs and omits timestamps while paused', () => {
    const activity = buildActivity({
      trackId: 't2',
      title: 'Local Track',
      artist: 'Artist',
      coverUrl: '/api/tracks/t2/cover',
      duration: 200,
      position: 30,
      playing: false,
      transition: null,
    });

    expect(activity).not.toBeNull();
    expect(activity!.timestamps).toBeUndefined();
    expect(activity!.assets.large_image).toBe('mora_logo');
    expect(activity!.assets.small_image).toBe('pause');
    expect(activity!.assets.small_text).toBe('На паузе');
  });

  it('stays disconnected while disabled, handshakes on enable, sends activity on READY, and handles unavailable pipes', async () => {
    const pipesTried: string[] = [];
    let activeSocket: FakePipeSocket | null = null;
    const rpc = new DiscordRpc({
      clientId: '123456789012345678',
      platform: 'win32',
      enabled: false,
      reconnectMinMs: 5000,
      connect: (pipePath: string) => {
        pipesTried.push(pipePath);
        const sock = new FakePipeSocket();
        if (pipePath.endsWith('discord-ipc-2')) {
          activeSocket = sock;
          queueMicrotask(() => sock.emit('connect'));
        } else {
          queueMicrotask(() => sock.emit('error', new Error('ENOENT')));
        }
        return sock as any;
      },
    });

    rpc.update({ trackId: 't1', title: 'Track', artist: 'Artist', duration: 120, position: 10, playing: true });
    expect(pipesTried).toHaveLength(0);

    rpc.setEnabled(true);
    await vi.waitFor(() => expect(activeSocket).not.toBeNull());
    await vi.waitFor(() => expect(activeSocket!.writes.length).toBeGreaterThanOrEqual(1));
    expect(pipesTried).toEqual([
      '\\\\.\\pipe\\discord-ipc-0',
      '\\\\.\\pipe\\discord-ipc-1',
      '\\\\.\\pipe\\discord-ipc-2',
    ]);

    const handshake = decodeIpcFrames(activeSocket!.writes[0]);
    expect(handshake.frames[0].opcode).toBe(OP_HANDSHAKE);
    expect(handshake.frames[0].payload).toMatchObject({ v: 1 });

    // Server replies READY -> client sends SUBSCRIBE ACTIVITY_JOIN + SET_ACTIVITY
    activeSocket!.emit('data', encodeIpcFrame(OP_FRAME, { evt: 'READY' }));
    const ping = { nonce: 'keepalive' };
    activeSocket!.emit('data', encodeIpcFrame(OP_PING, ping));
    expect(decodeIpcFrames(Buffer.concat(activeSocket!.writes)).frames).toContainEqual({ opcode: OP_PONG, payload: ping });
    await vi.waitFor(() => expect(activityPayloads(activeSocket!).length).toBe(1));
    expect(decodedPayloads(activeSocket!).some(p => p.cmd === 'SUBSCRIBE' && p.evt === 'ACTIVITY_JOIN')).toBe(true);
    expect(activityPayloads(activeSocket!)[0].args.activity.details).toBe('Track');

    await rpc.close();
    const allFrames = decodeIpcFrames(Buffer.concat(activeSocket!.writes)).frames;
    expect(allFrames.some(f => f.opcode === OP_CLOSE)).toBe(true);
  });

  it('backs off cleanly without throwing when Discord is not running', async () => {
    const log = vi.fn();
    const rpc = new DiscordRpc({
      clientId: '123456789012345678',
      platform: 'win32',
      enabled: true,
      log,
      connect: () => {
        const sock = new FakePipeSocket();
        queueMicrotask(() => sock.emit('error', new Error('ENOENT')));
        return sock as any;
      },
    });
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    await rpc.close();
  });

  it('reports an invalid application ID and reconnects when the user replaces it', async () => {
    const sockets: FakePipeSocket[] = [];
    const rpc = new DiscordRpc({
      clientId: '123456789012345678',
      platform: 'win32',
      enabled: true,
      connect: () => {
        const socket = new FakePipeSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.emit('connect'));
        return socket as any;
      },
    });
    try {
      await vi.waitFor(() => expect(sockets[0]?.writes).toHaveLength(1));
      sockets[0].emit('data', encodeIpcFrame(OP_CLOSE, { code: 4000, message: 'Invalid Client ID' }));
      expect(rpc.status()).toEqual({ state: 'error', error: 'Discord отклонил Application ID' });
      rpc.update({ trackId: 'song', title: 'Track' });
      expect(sockets).toHaveLength(1);
      rpc.setClientId('234567890123456789');
      await vi.waitFor(() => expect(sockets[1]?.writes).toHaveLength(1));
      expect(decodeIpcFrames(sockets[1].writes[0]).frames[0].payload).toMatchObject({ client_id: '234567890123456789' });
      sockets[1].emit('data', encodeIpcFrame(OP_FRAME, { evt: 'READY' }));
      expect(rpc.status()).toEqual({ state: 'connected', error: null });
      expect(activityPayloads(sockets[1])).toHaveLength(1);
    } finally { await rpc.close(); }
  });

  it('shows pause state even during an active transition and clears timestamps when paused', () => {
    const activity = buildActivity({
      trackId: 't3',
      title: 'Track A',
      artist: 'Artist A',
      duration: 200,
      position: 185,
      playing: false,
      transition: { active: true, styleId: 'club-echo-drop' },
      now: 1_700_000_000_000,
    });
    expect(activity).not.toBeNull();
    expect(activity!.timestamps).toBeUndefined();
    expect(activity!.state).toBe('Artist A · На паузе');
    expect(activity!.assets.small_image).toBe('pause');
    expect(activity!.assets.small_text).toBe('На паузе');
  });

  it('avoids redundant SET_ACTIVITY writes on stable playback ticks and coalesces rapid pause/track updates', async () => {
    vi.useFakeTimers();
    let socket: FakePipeSocket | null = null;
    let fakeNow = 1_700_000_000_000;
    const rpc = new DiscordRpc({
      clientId: '123456789012345678',
      platform: 'win32',
      enabled: true,
      minUpdateIntervalMs: 4000,
      now: () => fakeNow,
      connect: () => {
        socket = new FakePipeSocket();
        queueMicrotask(() => socket!.emit('connect'));
        return socket as any;
      },
    });
    try {
      await vi.waitFor(() => expect(socket?.writes.length).toBe(1));
      rpc.update({ trackId: 't1', title: 'Track 1', artist: 'Artist 1', duration: 180, position: 10.2, playing: true, now: fakeNow });
      socket!.emit('data', encodeIpcFrame(OP_FRAME, { evt: 'READY' }));
      expect(activityPayloads(socket!)).toHaveLength(1); // initial SET_ACTIVITY

      // Simulated periodic playback ticks: wall clock advances in lockstep with position (+0.4s, +2.0s)
      fakeNow += 400;
      rpc.update({ trackId: 't1', title: 'Track 1', artist: 'Artist 1', duration: 180, position: 10.6, playing: true, now: fakeNow });
      fakeNow += 2000;
      rpc.update({ trackId: 't1', title: 'Track 1', artist: 'Artist 1', duration: 180, position: 12.6, playing: true, now: fakeNow });
      expect(activityPayloads(socket!)).toHaveLength(1);

      // Pause arrives within minUpdateIntervalMs: scheduled via trailing timer, not dropped
      fakeNow += 500;
      rpc.update({ trackId: 't1', title: 'Track 1', artist: 'Artist 1', duration: 180, position: 13.1, playing: false, now: fakeNow });
      expect(activityPayloads(socket!)).toHaveLength(1);

      fakeNow += 1500;
      await vi.advanceTimersByTimeAsync(1500);
      const activities = activityPayloads(socket!);
      expect(activities).toHaveLength(2);
      const pauseFrame = activities[1];
      expect(pauseFrame.args.activity.assets.small_image).toBe('pause');
      expect(pauseFrame.args.activity.timestamps).toBeUndefined();
    } finally {
      vi.useRealTimers();
      await rpc.close();
    }
  });

  it('retries SET_ACTIVITY after Discord returns an ERROR frame', async () => {
    vi.useFakeTimers();
    let socket: FakePipeSocket | null = null;
    const rpc = new DiscordRpc({
      clientId: '123456789012345678',
      platform: 'win32',
      enabled: true,
      minUpdateIntervalMs: 1000,
      connect: () => {
        socket = new FakePipeSocket();
        queueMicrotask(() => socket!.emit('connect'));
        return socket as any;
      },
    });
    try {
      await vi.waitFor(() => expect(socket?.writes.length).toBe(1));
      rpc.update({ trackId: 't1', title: 'Track 1', artist: 'Artist 1', duration: 120, position: 5, playing: true });
      socket!.emit('data', encodeIpcFrame(OP_FRAME, { evt: 'READY' }));
      expect(activityPayloads(socket!)).toHaveLength(1);

      socket!.emit('data', encodeIpcFrame(OP_FRAME, { cmd: 'SET_ACTIVITY', evt: 'ERROR', data: { message: 'rate limit' } }));
      expect(rpc.status().error).toBe('Discord отклонил публикацию статуса');

      await vi.advanceTimersByTimeAsync(5000);
      expect(activityPayloads(socket!)).toHaveLength(2);

      socket!.emit('data', encodeIpcFrame(OP_FRAME, { cmd: 'SET_ACTIVITY', data: {} }));
      expect(rpc.status().error).toBeNull();
    } finally {
      vi.useRealTimers();
      await rpc.close();
    }
  });

  it('scales timestamps by playback speed and extrapolates deferred flushes using capturedAt', () => {
    const scaled = buildActivity({
      trackId: 't-speed',
      title: 'Fast Track',
      artist: 'Artist',
      duration: 180,
      position: 30,
      speed: 1.5,
      playing: true,
      now: 1_700_000_000_000,
    });
    // Remaining/total wall-clock span is scaled by 1/1.5: pos=30 -> 20s elapsed, dur=180 -> 120s total.
    expect(scaled!.timestamps).toEqual({
      start: 1_700_000_000 - 20,
      end: 1_700_000_000 - 20 + 120,
    });

    const deferred = buildActivity({
      trackId: 't-defer',
      title: 'Deferred Track',
      artist: 'Artist',
      duration: 200,
      position: 10,
      speed: 1,
      playing: true,
      capturedAt: 1_700_000_000_000,
      now: 1_700_000_015_000, // flushed 15s after capture -> effective position 25s -> same original start!
    });
    expect(deferred!.timestamps).toEqual({
      start: 1_700_000_000 - 10,
      end: 1_700_000_000 - 10 + 200,
    });
  });

  it('flushes track changes after short contentCoalesceMs instead of waiting minUpdateIntervalMs', async () => {
    vi.useFakeTimers();
    let socket: FakePipeSocket | null = null;
    let fakeNow = 1_700_000_000_000;
    const rpc = new DiscordRpc({
      clientId: '123456789012345678',
      platform: 'win32',
      enabled: true,
      minUpdateIntervalMs: 4000,
      contentCoalesceMs: 200,
      now: () => fakeNow,
      connect: () => {
        socket = new FakePipeSocket();
        queueMicrotask(() => socket!.emit('connect'));
        return socket as any;
      },
    });
    try {
      await vi.waitFor(() => expect(socket?.writes.length).toBe(1));
      rpc.update({ trackId: 't1', title: 'Track 1', artist: 'Artist 1', duration: 180, position: 0, playing: true, now: fakeNow });
      socket!.emit('data', encodeIpcFrame(OP_FRAME, { evt: 'READY' }));
      expect(activityPayloads(socket!)).toHaveLength(1);

      // Track 2 starts 500ms later (well inside 4000ms minUpdateIntervalMs)
      fakeNow += 500;
      rpc.update({ trackId: 't2', title: 'Track 2', artist: 'Artist 2', duration: 240, position: 0, playing: true, now: fakeNow });
      expect(activityPayloads(socket!)).toHaveLength(1);

      // Advances only 250ms (far less than 4000ms) -> flushed promptly with accurate timestamps
      fakeNow += 250;
      await vi.advanceTimersByTimeAsync(250);
      const activities = activityPayloads(socket!);
      expect(activities).toHaveLength(2);
      const frame = activities[1];
      expect(frame.args.activity.details).toBe('Track 2');
      // 0.25s elapsed since t2 started at fakeNow-250 -> start stays aligned cleanly
      expect(frame.args.activity.timestamps).toEqual({
        start: Math.floor((1_700_000_000_750 - 250) / 1000),
        end: Math.floor((1_700_000_000_750 - 250) / 1000) + 240,
      });
    } finally {
      vi.useRealTimers();
      await rpc.close();
    }
  });

  it('applies HTTP-synced UTC clock offset so other clients do not see local clock skew', async () => {
    const skewed = buildActivity({
      trackId: 't-skew',
      title: 'Skewed Track',
      artist: 'Artist',
      duration: 200,
      position: 5,
      playing: true,
      capturedAt: 1_700_000_000_000,
      now: 1_700_000_010_000, // 10s elapsed locally -> effective pos = 15s
      clockOffsetMs: 60_000, // local PC clock is 60s behind real UTC
    });
    expect(skewed!.timestamps).toEqual({
      start: 1_700_000_010 + 60 - 15,
      end: 1_700_000_010 + 60 - 15 + 200,
    });

    let socket: FakePipeSocket | null = null;
    const localBehindMs = 1_700_000_000_000;
    const realUtcMs = localBehindMs + 60_000;
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('first endpoint blocked'))
      .mockResolvedValueOnce({
        headers: { get: (name: string) => (name.toLowerCase() === 'date' ? new Date(realUtcMs).toUTCString() : null) },
      });

    const rpc = new DiscordRpc({
      clientId: '123456789012345678',
      platform: 'win32',
      enabled: true,
      now: () => localBehindMs,
      fetch: fetchMock,
      clockSyncUrls: ['https://blocked.test/gateway', 'https://fallback.test/'],
      connect: () => {
        socket = new FakePipeSocket();
        queueMicrotask(() => socket!.emit('connect'));
        return socket as any;
      },
    });
    try {
      await vi.waitFor(() => expect(socket?.writes.length).toBe(1));
      rpc.update({ trackId: 't-utc', title: 'Track UTC', artist: 'Artist', duration: 180, position: 5, playing: true, now: localBehindMs });
      socket!.emit('data', encodeIpcFrame(OP_FRAME, { evt: 'READY' }));
      await vi.waitFor(() => expect(activityPayloads(socket!).length).toBe(2));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const syncedFrame = activityPayloads(socket!)[1];
      expect(syncedFrame.args.activity.timestamps).toEqual({
        start: Math.floor(realUtcMs / 1000) - 5,
        end: Math.floor(realUtcMs / 1000) - 5 + 180,
      });
    } finally {
      await rpc.close();
    }
  });

  it('respects showStyle, showPaused, and showTimestamps display flags', () => {
    expect(buildActivity({
      trackId: 't-paused',
      title: 'Paused',
      artist: 'Artist',
      playing: false,
      showPaused: false,
    })).toBeNull();

    const hiddenStyleAndTime = buildActivity({
      trackId: 't-style',
      title: 'Track',
      artist: 'Artist',
      album: 'Album',
      duration: 200,
      position: 20,
      playing: true,
      showStyle: false,
      showTimestamps: false,
      transition: { active: true, styleId: 'club-echo-drop' },
    });
    expect(hiddenStyleAndTime?.assets.large_text).toBe('Album');
    expect(hiddenStyleAndTime?.assets.small_text).toBe('Слушает в MORA');
    expect(hiddenStyleAndTime?.timestamps).toBeUndefined();
  });

  it('encodes/decodes Discord room join secrets cleanly and rejects invalid secrets', () => {
    const defSecret = encodeRoomJoinSecret('wdh3tg', 'https://mora-listen-relay.morarelay.workers.dev');
    expect(defSecret).toBe('mora:v1:WDH3TG');
    expect(decodeRoomJoinSecret(defSecret)).toEqual({ code: 'WDH3TG', relayUrl: null });

    const customSecret = encodeRoomJoinSecret('AB12CD', 'https://custom-relay.example.com/');
    expect(customSecret).toMatch(/^mora:v1:AB12CD:/);
    expect(decodeRoomJoinSecret(customSecret)).toEqual({ code: 'AB12CD', relayUrl: 'https://custom-relay.example.com' });

    expect(encodeRoomJoinSecret('bad!', '')).toBeNull();
    expect(decodeRoomJoinSecret('garbage')).toBeNull();
  });

  it('attaches Spotify-style "Слушать вместе" button on open rooms without leaking room code text in details', () => {
    const lobby = buildActivity({
      trackId: null,
      title: '',
      artist: '',
      room: { code: 'WDH3TG', memberCount: 2, maxMembers: 16, open: true, hostName: 'Аяз' },
    });
    expect(lobby).toMatchObject({
      type: 2,
      details: 'Хост: Аяз',
      buttons: [
        { label: 'Слушать вместе', url: 'https://mora-listen-relay.morarelay.workers.dev/join/WDH3TG' },
      ],
    });
    expect((lobby as any).secrets).toBeUndefined();

    const playingInOpenRoom = buildActivity({
      trackId: 't1',
      title: 'Am I Dreaming',
      artist: 'Metro Boomin',
      album: 'Spider-Verse',
      playing: true,
      room: { code: 'QC9LLF', memberCount: 2, maxMembers: 16, open: true },
    });
    expect(playingInOpenRoom?.details).toBe('Am I Dreaming');
    expect(playingInOpenRoom?.assets.large_text).toBe('Spider-Verse');
    expect(playingInOpenRoom?.assets.large_text).not.toContain('Комната');
    expect((playingInOpenRoom as any).buttons).toEqual([
      { label: 'Слушать вместе', url: 'https://mora-listen-relay.morarelay.workers.dev/join/QC9LLF' },
    ]);

    const closedRoom = buildActivity({
      trackId: 't1',
      title: 'Track',
      artist: 'Artist',
      playing: true,
      room: { code: 'LOCKED', memberCount: 3, maxMembers: 8, open: false },
    });
    expect((closedRoom as any).buttons).toBeUndefined();
    expect((closedRoom as any).secrets).toBeUndefined();
  });

  it('subscribes to ACTIVITY_JOIN, forwards DISPATCH invites, and falls back if Discord rejects buttons', async () => {
    let socket: FakePipeSocket | null = null;
    const onJoinRoom = vi.fn();
    const rpc = new DiscordRpc({
      clientId: '123456789012345678',
      platform: 'win32',
      enabled: true,
      onJoinRoom,
      connect: () => {
        socket = new FakePipeSocket();
        queueMicrotask(() => socket!.emit('connect'));
        return socket as any;
      },
    });
    try {
      await vi.waitFor(() => expect(socket?.writes.length).toBe(1));
      rpc.update({
        trackId: 't1',
        title: 'Room Track',
        artist: 'Artist',
        playing: true,
        room: { code: 'JOIN99', memberCount: 1, maxMembers: 16, open: true },
      });
      socket!.emit('data', encodeIpcFrame(OP_FRAME, { evt: 'READY' }));
      expect(decodedPayloads(socket!).some(p => p.cmd === 'SUBSCRIBE' && p.evt === 'ACTIVITY_JOIN')).toBe(true);
      const initial = activityPayloads(socket!)[0];
      expect(initial.args.activity.buttons).toEqual([
        { label: 'Слушать вместе', url: 'https://mora-listen-relay.morarelay.workers.dev/join/JOIN99' },
      ]);

      // Simulate Discord rejecting buttons/secrets -> auto-fallback retries cleanly without them
      socket!.emit('data', encodeIpcFrame(OP_FRAME, { cmd: 'SET_ACTIVITY', evt: 'ERROR', data: { message: 'buttons not allowed' } }));
      const activities = activityPayloads(socket!);
      expect(activities).toHaveLength(2);
      expect(activities[1].args.activity.buttons).toBeUndefined();
      expect(activities[1].args.activity.details).toBe('Room Track');

      // Incoming Discord ACTIVITY_JOIN dispatch invokes onJoinRoom
      const secret = encodeRoomJoinSecret('ROOM42', 'https://relay.custom.test');
      socket!.emit('data', encodeIpcFrame(OP_FRAME, { cmd: 'DISPATCH', evt: 'ACTIVITY_JOIN', data: { secret } }));
      expect(onJoinRoom).toHaveBeenCalledWith({ code: 'ROOM42', relayUrl: 'https://relay.custom.test' });
    } finally {
      await rpc.close();
    }
  });

  it('adds MORA GitHub promo button only when Listen Together is inactive and showGithub is enabled', () => {
    const soloDefault = buildActivity({
      trackId: 't1',
      title: 'Track',
      artist: 'Artist',
      playing: true,
    });
    expect((soloDefault as any).buttons).toEqual([
      { label: 'MORA на GitHub', url: 'https://github.com/Rizen1322/MORA' },
    ]);

    const soloDisabled = buildActivity({
      trackId: 't1',
      title: 'Track',
      artist: 'Artist',
      playing: true,
      showGithub: false,
    });
    expect((soloDisabled as any).buttons).toBeUndefined();
  });
});
