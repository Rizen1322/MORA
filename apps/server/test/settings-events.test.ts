import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { backupSettings } from '../src/library-backup.ts';

it('notifies other clients only after settings are accepted and saved', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-settings-events-'));
  const app = await createApp({ dataDir: dir, port: 0, stemsPython: null, accessToken: null }, { startWorkers: false });
  const saved: boolean[] = [];
  const off = app.services.events.on(event => {
    if (event.type === 'settings') {
      const row = app.services.db.prepare("SELECT value FROM kv WHERE key='settings'").get() as { value: string };
      saved.push(JSON.parse(row.value).automix.enabled);
    }
  });
  try {
    expect((await app.app.inject({ method: 'PUT', url: '/api/settings', payload: { automix: { enabled: false } } })).statusCode).toBe(200);
    expect(saved).toEqual([false]);
    expect((await app.app.inject({ method: 'PUT', url: '/api/settings', payload: { wave: { yandexSeeds: ['unsupported'] } } })).statusCode).not.toBe(200);
    expect(saved).toEqual([false]);
  } finally { off(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('saves the restored-audio toggle and warms or clears the catalog only on change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-uncensored-settings-'));
  const app = await createApp({ dataDir: dir, port: 0, stemsPython: null, accessToken: null }, { startWorkers: false });
  const warm = vi.spyOn(app.services.providers.yandex, 'warmUncensored').mockImplementation(() => {});
  const reset = vi.spyOn(app.services.providers.yandex, 'resetUncensored').mockImplementation(() => {});
  const put = (payload: Record<string, unknown>) => app.app.inject({ method: 'PUT', url: '/api/settings', payload });
  try {
    expect((await app.app.inject('/api/settings')).json().yandex.uncensored).toBe(false);
    const on = await put({ yandex: { uncensored: true } });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json().yandex.uncensored).toBe(true);
    expect(warm).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
    const unchanged = await put({ yandex: { uncensored: true } });
    expect(unchanged.json().yandex.uncensored).toBe(true);
    expect(warm).toHaveBeenCalledTimes(1);
    const off = await put({ yandex: { uncensored: false } });
    expect(off.json().yandex.uncensored).toBe(false);
    expect(reset).toHaveBeenCalledTimes(1);
    const status = await app.app.inject('/api/providers/yandex/uncensored');
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json()).toMatchObject({ enabled: false, ready: false, entries: 0 });
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('preserves independent track list preferences through partial edits and backup export', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-track-list-settings-'));
  const app = await createApp({ dataDir: dir, port: 0, stemsPython: null, accessToken: null }, { startWorkers: false });
  const put = (ui: Record<string, unknown>) => app.app.inject({ method: 'PUT', url: '/api/settings', payload: { ui } });
  try {
    const defaults = (await app.app.inject('/api/settings')).json();
    expect(defaults.ui).toMatchObject({ compactTrackRows: false, showTrackArtwork: true, showTrackDuration: true });
    expect((await put({ compactTrackRows: true, showTrackArtwork: false })).statusCode).toBe(200);
    expect((await put({ showTrackDuration: false, compactTrackRows: 'false' })).statusCode).toBe(200);
    const saved = (await app.app.inject('/api/settings')).json();
    const expected = { compactTrackRows: true, showTrackArtwork: false, showTrackDuration: false };
    expect(saved.ui).toMatchObject(expected);
    expect(backupSettings(saved).ui).toMatchObject(expected);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('preserves per-screen native appearance and keeps essential player blocks visible', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-native-appearance-'));
  const app = await createApp({ dataDir: dir, port: 0, stemsPython: null, accessToken: null }, { startWorkers: false });
  const put = (ui: Record<string, unknown>) => app.app.inject({ method: 'PUT', url: '/api/settings', payload: { ui } });
  try {
    const defaults = (await app.app.inject('/api/settings')).json().ui.nativeAppearance;
    expect(defaults.player.order).toEqual(['artwork', 'track', 'seek', 'transport', 'volume']);
    expect((await put({ nativeAppearance: {
      home: { order: ['liked', 'liked', 'unknown'], hidden: ['greeting', 'artwork'], font: 'rounded', accent: 'blue' },
      player: { order: ['transport', 'seek'], hidden: ['seek', 'transport', 'volume'], font: 'serif', accent: 'violet' },
    } })).statusCode).toBe(200);
    expect((await put({ nativeAppearance: { home: { accent: 'rose' } } })).statusCode).toBe(200);
    expect((await put({ theme: 'light' })).statusCode).toBe(200);
    const saved = (await app.app.inject('/api/settings')).json();
    const { home, player } = saved.ui.nativeAppearance;
    expect(home.order[0]).toBe('liked');
    expect(home.order).toHaveLength(defaults.home.order.length);
    expect(home).toMatchObject({ hidden: ['greeting'], font: 'rounded', accent: 'rose' });
    expect(player).toEqual({ order: ['transport', 'seek', 'artwork', 'track', 'volume'], hidden: ['volume'], font: 'serif', accent: 'violet' });
    expect(backupSettings(saved).ui.nativeAppearance).toEqual({ home, player });
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('merges partial native EQ edits without resetting other tone or playback settings', async () => {  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-native-eq-'));
  const app = await createApp({ dataDir: dir, port: 0, stemsPython: null, accessToken: null }, { startWorkers: false });
  const put = (payload: Record<string, unknown>) => app.app.inject({ method: 'PUT', url: '/api/settings', payload });
  try {
    const initial = (await app.app.inject('/api/settings')).json();
    const sound = { ...initial.sound, tone: { ...initial.sound.tone, enabled: true, balance: .25, mono: true, reverbMix: .2 },
      playback: { speed: .9, semitones: 2 }, presets: [{ name: 'Saved', gains: Array(10).fill(1) }] };
    expect((await put({ sound })).statusCode).toBe(200);
    const off = await put({ sound: { tone: { enabled: false } } });
    expect(off.statusCode).toBe(200);
    expect(off.json().sound).toMatchObject({ ...sound, tone: { ...sound.tone, enabled: false } });
    const gains = Array(10).fill(0); gains[2] = 3.5;
    const eq = await put({ sound: { tone: { gains } } });
    expect(eq.statusCode).toBe(200);
    expect(eq.json().sound).toMatchObject({ ...sound, tone: { ...sound.tone, enabled: false, gains } });
    expect((await app.app.inject('/api/settings')).json().sound.tone.gains).toEqual(gains);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
