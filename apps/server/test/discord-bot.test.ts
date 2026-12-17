import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'discord.js';
import { createApp } from '../src/app.ts';
import { parseTimeToSec } from '../src/discord-bot/commands.ts';
import { float32ToInt16Pcm } from '../src/discord-bot/pcm-stream.ts';
import { buildNowPlayingMessage, buildQueueMessage, formatDuration, formatProgressBar } from '../src/discord-bot/player-ui.ts';

describe('discord-bot pure helpers', () => {
  it('converts float32le PCM to int16le with gain and soft clipping', () => {
    const src = Buffer.alloc(16);
    src.writeFloatLE(0.5, 0);
    src.writeFloatLE(-0.5, 4);
    src.writeFloatLE(2.0, 8);
    src.writeFloatLE(-2.0, 12);

    const out = float32ToInt16Pcm(src, 1.0);
    expect(out.length).toBe(8);
    expect(out.readInt16LE(0)).toBe(16384);
    expect(out.readInt16LE(2)).toBe(-16383);
    expect(out.readInt16LE(4)).toBe(32767);
    expect(out.readInt16LE(6)).toBe(-32767);

    const scaled = float32ToInt16Pcm(src, 0.5);
    expect(scaled.readInt16LE(0)).toBe(8192);
  });

  it('parses seek timestamps and formats durations and progress bars', () => {
    expect(parseTimeToSec('45')).toBe(45);
    expect(parseTimeToSec('90s')).toBe(90);
    expect(parseTimeToSec('1:30')).toBe(90);
    expect(parseTimeToSec('1:02:05')).toBe(3725);
    expect(parseTimeToSec('1:99')).toBeNull();
    expect(parseTimeToSec('abc')).toBeNull();

    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(90)).toBe('1:30');
    expect(formatDuration(3725)).toBe('1:02:05');

    const bar = formatProgressBar(50, 100, 10);
    expect(bar).toContain('🔘');
    expect([...bar].length).toBe(10);
  });

  it('builds Now Playing and Queue Discord UI components', () => {
    const np = buildNowPlayingMessage({
      trackId: 't1',
      title: 'Midnight City',
      artist: 'M83',
      playing: true,
      positionSec: 45,
      durationSec: 243,
      volume: 100,
      shuffle: true,
      repeat: 'all',
      liked: true,
      bpm: 105,
      contextLabel: 'Моя волна',
      mode: 'sync',
      queue: [
        { trackId: 't1', title: 'Midnight City', artist: 'M83', duration: 243 },
        { trackId: 't2', title: 'Wait', artist: 'M83', duration: 343 },
      ],
      queueIndex: 0,
    });
    expect(np.embeds).toHaveLength(1);
    expect(np.embeds[0].data.title).toBe('Midnight City');
    expect(np.components).toHaveLength(3); // 2 button rows + 1 queue jump select menu

    const qMsg = buildQueueMessage(
      [
        { trackId: 't1', title: 'Track 1', artist: 'Artist 1', duration: 180 },
        { trackId: 't2', title: 'Track 2', artist: 'Artist 2', duration: 200 },
      ],
      0,
      1,
      'Моя волна',
    );
    expect(qMsg.embeds[0].data.title).toContain('Моя волна');
    expect(qMsg.embeds[0].data.description).toContain('Track 2');
  });
});

describe('discord-bot server routes and 2-way remote state sync', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-discord-bot-'));
  let a: Awaited<ReturnType<typeof createApp>>;

  beforeAll(async () => {
    a = await createApp({ dataDir: dir, port: 0, stemsPython: null, accessToken: null }, { startWorkers: false });
  });

  afterAll(async () => {
    await a.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['ECONNRESET', 2], ['UND_ERR_CONNECT_TIMEOUT', 2], ['TokenInvalid', 1], ['CERT_HAS_EXPIRED', 1],
  ] as const)('limits Discord API failover for %s', async (code, attempts) => {
    const bot = a.services.discordBot!;
    const endpoints: string[] = [];
    const login = vi.spyOn(Client.prototype, 'login').mockImplementation(async function (this: Client) {
      endpoints.push(this.rest.options.api);
      throw Object.assign(new Error('login failed'), { code });
    });
    try {
      await bot.updateConfig({ token: 'test-only', enabled: false });
      await bot.start();
      expect(endpoints).toEqual(['https://discord.com/api', 'https://ptb.discord.com/api'].slice(0, attempts));
      expect(bot.getStatus().state).toBe('error');
    } finally {
      await bot.stop();
      await bot.updateConfig({ clearToken: true });
      login.mockRestore();
    }
  });

  it('persists config with redacted token and updates volume', async () => {
    const init = await a.app.inject('/api/discord-bot/status');
    expect(init.statusCode).toBe(200);
    expect(init.json().status.state).toBe('off');
    expect(init.json().config.hasToken).toBe(false);

    const saved = await a.app.inject({
      method: 'POST',
      url: '/api/discord-bot/config',
      payload: {
        token: 'SECRET-BOT-TOKEN-VALUE',
        guildId: '123456789012345678',
        syncWithMora: false,
        muteLocalInDiscord: true,
        stay247: true,
        volume: 85,
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain('SECRET-BOT-TOKEN-VALUE');
    const body = saved.json();
    expect(body.config.hasToken).toBe(true);
    expect(body.config.tokenSource).toBe('saved');
    expect(body.config.syncWithMora).toBe(false);
    expect(body.config.muteLocalInDiscord).toBe(true);
    expect(body.config.stay247).toBe(true);
    expect(body.status.volume).toBe(85);

    const vol = await a.app.inject({
      method: 'POST',
      url: '/api/discord-bot/volume',
      payload: { volume: 120 },
    });
    expect(vol.statusCode).toBe(200);
    expect(vol.json().volume).toBe(120);

    const cleared = await a.app.inject({
      method: 'POST',
      url: '/api/discord-bot/config',
      payload: { clearToken: true },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().config.hasToken).toBe(false);
  });

  it('accepts extended remote state and emits remote-state event', async () => {
    const events: unknown[] = [];
    const unsub = a.services.events.on((e) => {
      if (e.type === 'remote-state') events.push(e.state);
    });

    const res = await a.app.inject({
      method: 'POST',
      url: '/api/remote/state',
      payload: {
        trackId: 'track-123',
        title: 'Test Track',
        artist: 'Test Artist',
        playing: true,
        position: 42.5,
        duration: 210,
        volume: 0.8,
        contextType: 'wave',
        contextLabel: 'Моя волна',
        bpm: 128,
        queue: [{ trackId: 'track-123', title: 'Test Track', artist: 'Test Artist', duration: 210 }],
      },
    });
    unsub();

    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.state.trackId).toBe('track-123');
    expect(json.state.positionSec).toBe(42.5);
    expect(json.state.durationSec).toBe(210);
    expect(json.state.contextLabel).toBe('Моя волна');
    expect(json.state.bpm).toBe(128);
    expect(events).toHaveLength(1);
  });
});
