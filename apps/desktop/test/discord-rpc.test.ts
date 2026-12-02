import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  DiscordRpc,
  OP_CLOSE,
  OP_FRAME,
  OP_HANDSHAKE,
  buildActivity,
  decodeIpcFrames,
  encodeIpcFrame,
} from '../src/discord-rpc.mjs';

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

    // Server replies READY -> client sends SET_ACTIVITY
    activeSocket!.emit('data', encodeIpcFrame(OP_FRAME, { evt: 'READY' }));
    await vi.waitFor(() => expect(activeSocket!.writes.length).toBeGreaterThanOrEqual(2));
    const setActivity = decodeIpcFrames(activeSocket!.writes[1]);
    expect(setActivity.frames[0].opcode).toBe(OP_FRAME);
    expect((setActivity.frames[0].payload as any).cmd).toBe('SET_ACTIVITY');
    expect((setActivity.frames[0].payload as any).args.activity.details).toBe('Track');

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
      expect(decodeIpcFrames(sockets[1].writes[1]).frames[0].payload).toMatchObject({ cmd: 'SET_ACTIVITY' });
    } finally { await rpc.close(); }
  });
});
