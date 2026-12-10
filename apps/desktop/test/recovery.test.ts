import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PlaybackRecovery, readPlaybackRecovery, recoverySnapshot, soundSettings, audioPreferences, audioOutputSettings } from '../../desktop-tauri/lib/recovery.mjs';

const folders: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});
function profile() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-recovery-')); folders.push(folder);
  return path.join(folder, 'playback-recovery.json');
}
const snapshot = () => ({ queue: [{ trackId: 'a', entryId: 'first' }, { trackId: 'b', entryId: 'second' }],
  index: 1, position: 42.5, settings: { volume: .6, playback: { speed: 1.1, semitones: -2 } }, device: 'Speakers',
  loop: [{ trackId: 'a', entryId: 'first' }], context: { type: 'playlist', id: 'saved', label: 'Моя музыка' },
  station: { kind: 'yandex', yandexSessionId: 'session', seed: { title: 'Song', artist: '' } } });

it('offers the last complete queue, native position, loop and station after an unclean exit', async () => {
  const file = profile(), recovery = new PlaybackRecovery(file);
  expect(recovery.begin()).toBeNull();
  await recovery.checkpointAsync(snapshot());
  expect(new PlaybackRecovery(file).begin()).toEqual(snapshot());
  // Dismissing the offer must not repeat it if this launch later crashes while idle.
  await recovery.checkpointAsync(null);
  expect(new PlaybackRecovery(file).begin()).toBeNull();
});

it('does not offer playback after a graceful shutdown', async () => {
  const file = profile(), recovery = new PlaybackRecovery(file);
  recovery.begin(); await recovery.checkpointAsync(snapshot()); await recovery.clean();
  expect(new PlaybackRecovery(file).begin()).toBeNull();
});

it('leaves the previous atomic checkpoint intact when publication fails', async () => {
  const file = profile(), recovery = new PlaybackRecovery(file);
  recovery.begin(); await recovery.checkpointAsync(snapshot());
  const before = fs.readFileSync(file, 'utf8');
  vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Error('disk failure'));
  await expect(recovery.checkpointAsync({ ...snapshot(), position: 50 })).rejects.toThrow('disk failure');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect(fs.readdirSync(path.dirname(file))).toEqual(['playback-recovery.json']);
  expect(new PlaybackRecovery(file).begin()?.position).toBe(42.5);
});

it('ignores damaged files and validates positions, queue bounds and sound settings', () => {
  const file = profile(); fs.writeFileSync(file, '{');
  expect(new PlaybackRecovery(file).begin()).toBeNull();
  for (const bad of [{ index: -1 }, { position: NaN }, { queue: [{ trackId: '../file' }] }, { loop: new Array(10001).fill(snapshot().queue[0]) }])
    expect(recoverySnapshot({ ...snapshot(), ...bad })).toBeNull();
  expect(soundSettings({ volume: Infinity, preDb: -100, playback: { speed: 2, semitones: 0 }, tone: { gains: [] }, path: 'private.pcm' })).toEqual({});
  expect(recoverySnapshot({ ...snapshot(), accessToken: 'secret', queue: [{ ...snapshot().queue[0], path: 'private.pcm' }], index: 0 }))
    .toEqual({ ...snapshot(), queue: [snapshot().queue[0]], index: 0 });
});

it('retains the complete validated sound panel without native-only fields', () => {
  const tone = { enabled: true, gains: [1, 2, 3, 4, 5, 6, -1, -2, -3, 0], preampDb: -2, autoHeadroom: true, balance: -.3, mono: true, reverbMix: .2 };
  const values = { tone, preDb: -8, volume: .7, playback: { speed: .9, semitones: 3 } };
  expect(soundSettings({ ...values, gainDb: 12, sampleRate: 48000, position: 15 })).toEqual(values);
});

it('preserves playlist and Yandex attribution on both queue and repeated entries', () => {
  const entry = { trackId: 'a', entryId: 'first', origin: 'yandex', sourcePlaylistId: 'playlist', playlistEntryId: 12,
    yandexId: 'recording', yandexSessionId: 'session', yandexBatchId: null,
    transitionContext: { playlistId: 'playlist', fromItemId: 11, toItemId: 12 }, fromEntryId: 'previous' };
  const raw = { ...snapshot(), queue: [entry], index: 0, loop: [entry] };
  expect(recoverySnapshot(raw)).toEqual(raw);
  const bad = { ...entry, origin: 'other', sourcePlaylistId: '../file'.repeat(1000), playlistEntryId: -1,
    yandexId: {}, yandexSessionId: 'x'.repeat(4097), yandexBatchId: 42 };
  expect(recoverySnapshot({ ...raw, queue: [bad] })?.queue[0]).toEqual({ trackId: entry.trackId, entryId: entry.entryId,
    transitionContext: entry.transitionContext, fromEntryId: entry.fromEntryId });
});

it('keeps the previous readable checkpoint when unusually large attribution exceeds the file bound', async () => {
  const file = profile(), recovery = new PlaybackRecovery(file);
  recovery.begin(); await recovery.checkpointAsync(snapshot());
  const queue = Array.from({ length: 9000 }, (_, i) => ({ trackId: `t${i}`, entryId: `e${i}`, yandexSessionId: 'я'.repeat(4096) }));
  await expect(recovery.checkpointAsync({ ...snapshot(), queue, index: 0 })).rejects.toThrow('32 МБ');
  await expect(recovery.checkpointAsync({ ...snapshot(), position: NaN })).rejects.toThrow('Некорректная');
  expect(new PlaybackRecovery(file).begin()).toEqual(snapshot());
});

it('persists the listener slider separately from mute and transient fade volume', () => {
  const preferences = audioPreferences({ volume: .14, userVolume: .7, muted: false });
  expect(preferences).toEqual({ volume: .7, muted: false });
  expect(audioOutputSettings(preferences)).toEqual({ volume: .7, userVolume: .7, muted: false });
  const muted = audioPreferences({ volume: 0, userVolume: .7, muted: true });
  expect(muted).toEqual({ volume: .7, muted: true });
  expect(audioOutputSettings(muted)).toEqual({ volume: 0, userVolume: .7, muted: true });
  expect(soundSettings({ volume: .14, userVolume: .7, muted: false })).toEqual({ volume: .14, userVolume: .7, muted: false });
  expect(audioPreferences({ volume: .4, userVolume: NaN, muted: 'true' })).toEqual({ volume: .4 });
});

it('coalesces concurrent async checkpoints and writes the latest snapshot', async () => {
  const file = profile(), recovery = new PlaybackRecovery(file);
  recovery.begin();
  const s1 = { ...snapshot(), position: 1 };
  const s2 = { ...snapshot(), position: 2 };
  const s3 = { ...snapshot(), position: 3 };
  await Promise.all([recovery.checkpointAsync(s1), recovery.checkpointAsync(s2), recovery.checkpointAsync(s3)]);
  expect(new PlaybackRecovery(file).begin()).toEqual(s3);
});

it('migrates a complete v1 checkpoint on startup', () => {
  const file = profile();
  const legacy = JSON.stringify({ version: 1, clean: false, snapshot: snapshot() });
  fs.writeFileSync(file, legacy);
  expect(readPlaybackRecovery(file)).toEqual(snapshot());
  expect(fs.readFileSync(file, 'utf8')).toBe(legacy);
  expect(new PlaybackRecovery(file).begin()).toEqual(snapshot());
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 2, clean: false, snapshot: snapshot() });
  expect(new PlaybackRecovery(file).begin()).toEqual(snapshot());
});

it('journals position, track index and runtime fields without reopening the queue manifest', async () => {
  const file = profile(), recovery = new PlaybackRecovery(file);
  recovery.begin();
  const first = snapshot();
  await recovery.checkpointAsync(first, 'queue-1');
  const manifest = fs.readFileSync(file, 'utf8');
  const latest = { ...first, index: 0, position: 97.25, station: undefined, context: undefined, settings: { volume: .2 } };
  const open = vi.spyOn(fs.promises, 'open');
  await recovery.checkpointAsync(latest, 'queue-1');
  await recovery.checkpointAsync(latest, 'queue-1');
  expect(open.mock.calls.map(([name]) => name)).toEqual([`${recovery.positionFile}.tmp`]);
  expect(fs.readFileSync(file, 'utf8')).toBe(manifest);
  expect(fs.statSync(recovery.positionFile).size).toBeLessThan(512);
  const current = {
    queue: first.queue, loop: first.loop, index: 0, position: 97.25, settings: { volume: .2 }, device: first.device,
  };
  const temporary = `${recovery.positionFile}.tmp`;
  fs.writeFileSync(temporary, 'checkpoint about to be published');
  expect(readPlaybackRecovery(file)).toStrictEqual(current);
  expect(fs.readFileSync(temporary, 'utf8')).toBe('checkpoint about to be published');
  expect(new PlaybackRecovery(file).begin()).toStrictEqual(current);
  expect(fs.existsSync(temporary)).toBe(false);

  const standalone = profile();
  fs.writeFileSync(standalone, JSON.stringify({ version: 1, clean: false, snapshot: current }));
  expect(readPlaybackRecovery(standalone)).toStrictEqual(current);
});

it('falls back to the last complete position on a journal failure and ignores a different manifest revision', async () => {
  const file = profile(), recovery = new PlaybackRecovery(file);
  recovery.begin();
  const first = snapshot();
  await recovery.checkpointAsync(first, 'queue-1');
  const latest = { ...first, position: 77.5 };
  await recovery.checkpointAsync(latest, 'queue-1');
  vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Error('position publication failed'));
  await expect(recovery.checkpointAsync({ ...first, position: 90 }, 'queue-1')).rejects.toThrow('position publication failed');
  expect(new PlaybackRecovery(file).begin()).toEqual(latest);

  const edited = { ...first, queue: [first.queue[1], { trackId: 'c', entryId: 'third' }], index: 0, position: 5 };
  await recovery.checkpointAsync(edited, 'queue-2');
  expect(JSON.parse(fs.readFileSync(recovery.positionFile, 'utf8')).position).toBe(77.5);
  expect(new PlaybackRecovery(file).begin()).toEqual(edited);

  await recovery.checkpointAsync({ ...edited, position: 41 }, 'queue-2');
  fs.writeFileSync(recovery.positionFile, '{');
  expect(new PlaybackRecovery(file).begin()).toEqual(edited);
});

it.each(['stop', 'clean'])('cannot resurrect an in-flight checkpoint after %s', async mode => {
  const file = profile(), recovery = new PlaybackRecovery(file);
  recovery.begin();
  const first = snapshot();
  await recovery.checkpointAsync(first, 'queue-1');
  let writing!: () => void, release!: () => void;
  const atRename = new Promise<void>(resolve => { writing = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const rename = fs.promises.rename;
  vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
    writing();
    await wait;
    await rename(from, to);
  });
  const before = recovery.checkpointAsync({ ...first, position: 40 }, 'queue-1');
  await atRename;
  const cleared = mode === 'clean' ? recovery.clean() : recovery.checkpointAsync(null);
  const late = mode === 'clean' ? recovery.checkpointAsync({ ...first, position: 99 }, 'queue-1') : undefined;
  release();
  await Promise.all([before, cleared, late]);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ clean: mode === 'clean', snapshot: null });
  expect(fs.existsSync(recovery.positionFile)).toBe(false);
  expect(new PlaybackRecovery(file).begin()).toBeNull();
});
