import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_AUTOMIX_SETTINGS, planTransition } from '@automix/core';
import { planToArmed } from '@automix/core/engine/arm.ts';
import { PlayerController } from '../src/audio/controller.ts';
import { api, type Track } from '../src/lib/api.ts';
import type { NativeMix, NativeMixState } from '../src/lib/native-mix.ts';

vi.mock('../src/audio/engine.worklet.ts?worker&url', () => ({ default: '/engine.js' }));
vi.mock('../src/lib/api.ts', async (original) => {
  const actual = await original<typeof import('../src/lib/api.ts')>();
  return { ...actual, api: { queue: vi.fn(), plan: vi.fn(), prepare: vi.fn(), focus: vi.fn(), saveQueue: vi.fn(), startPlay: vi.fn(), endPlay: vi.fn(), waveNext: vi.fn(), yandexWave: vi.fn(), yandexFeedback: vi.fn() } };
});

const seconds = 20, frames = seconds * 48000;
const state = (patch: Partial<NativeMixState> = {}): NativeMixState => ({ active: true, playing: true, index: 0, position: 0, duration: seconds, ...patch });
let timer: (() => void) | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.plan).mockImplementation(async (from, to) => ({ cached: false, pending: [], plan: planTransition(
    { id: from, duration: seconds, mixingAllowed: true, analysis: null }, { id: to, duration: seconds, mixingAllowed: true, analysis: null }, DEFAULT_AUTOMIX_SETTINGS) }));
  vi.mocked(api.prepare).mockResolvedValue({ totalFrames: frames, complete: true, analysis: 'done' });
  vi.mocked(api.focus).mockResolvedValue(undefined);
  vi.mocked(api.saveQueue).mockResolvedValue(undefined);
  vi.mocked(api.startPlay).mockResolvedValue({ id: 1 });
  vi.mocked(api.endPlay).mockResolvedValue(undefined);
  // Each request returns the next 32768 frames of a decoded track.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const start = Number(new URL(url, 'http://x').searchParams.get('start'));
    const count = Math.min(32768, frames - start);
    return { ok: true, headers: new Headers({ 'X-PCM-Format': 'f32le', 'X-Complete': '1', 'X-Total-Frames': String(frames) }),
      arrayBuffer: async () => new ArrayBuffer(count * 8) };
  }));
  vi.stubGlobal('document', { hidden: false, addEventListener: vi.fn() });
  vi.stubGlobal('navigator', {});
});
afterEach(() => { timer?.(); vi.unstubAllGlobals(); });
it('starts through native source preparation and sends Pause while it is downloading', async () => {
  let finish!: (s: NativeMixState) => void;
  const startSource = vi.fn(() => new Promise<NativeMixState>(resolve => { finish = resolve; }));
  const mix = { upload: vi.fn(), start: vi.fn(), startSource, update: vi.fn(), prepareQueue: vi.fn(), settings: vi.fn(), stop: vi.fn(),
    state: vi.fn(async () => state()), command: vi.fn(async () => state()) };
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mix, mixActive: true } });
  const controller = new PlayerController(id => ({ id, title: id, duration: seconds, status: 'ok', analysis: {} } as Track), vi.fn());
  const h = controller as unknown as { nativeTimer: ReturnType<typeof setInterval>; saveTimer: ReturnType<typeof setTimeout> | null; nativeSyncing: Promise<void> | null };
  timer = () => { clearInterval(h.nativeTimer);if (h.saveTimer) clearTimeout(h.saveTimer); };
  controller.state = { ...controller.state, queue: [{ trackId: 'a', entryId: 'entry-a', origin: 'user' }] };
  const starting = controller.startAt(0, 4);
  await vi.waitFor(() => expect(startSource).toHaveBeenCalledOnce());
  controller.toggle();expect(mix.command).toHaveBeenCalledWith('pause', undefined);
  controller.toggle();expect(mix.command).toHaveBeenCalledWith('play', undefined);
  expect(startSource).toHaveBeenCalledOnce();
  controller.toggle();expect(mix.command.mock.calls.map(call => call[0])).toEqual(['pause', 'play', 'pause']);
  finish(state({ playing: false, position: 4, currentTrack: { trackId: 'a', entryId: 'entry-a', title: 'a', artist: '', totalFrames: frames, gainDb: 0 } }));
  await starting;await h.nativeSyncing;
  expect(controller.state.status).toBe('paused');
  expect(startSource.mock.calls[0][0]).toMatchObject({ trackId: 'a', entryId: 'entry-a' });
  expect(api.prepare).not.toHaveBeenCalled();expect(mix.upload).not.toHaveBeenCalled();expect(mix.start).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
it('hydrates a reloaded page from the audible native track and controls it without restarting audio', async () => {
  const entries = ['a', 'b', 'c', 'd', 'e', 'f'].map(trackId => ({ trackId, entryId: `entry-${trackId}`, origin: 'user' as const }));
  vi.mocked(api.queue).mockResolvedValue({ items: entries, index: 1, position: 4, context: null, repeat: 'off', shuffle: false });
  const currentTrack = { title: 'e', artist: '', trackId: 'e', entryId: 'entry-e', file: 500004, totalFrames: 48000 * 120, gainDb: 0 };
  const mix = { upload: vi.fn(), start: vi.fn(), update: vi.fn(), prepareQueue: vi.fn(), settings: vi.fn(), stop: vi.fn(),
    state: vi.fn(async () => state({ index: 4, position: 37, duration: 120, entryId: 'entry-e', currentTrack, blend: null })), command: vi.fn(async () => state()) };
  let ready!: () => void;
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mixActive: true, mix, ready: new Promise<void>(resolve => { ready = resolve; }) } });
  const tracks = new Map(entries.map(e => [e.trackId, { id: e.trackId, title: e.trackId, duration: 120, status: 'ok' } as Track]));
  const controller = new PlayerController(id => tracks.get(id), vi.fn());
  const h = controller as unknown as { nativeTimer: ReturnType<typeof setInterval>; saveTimer: ReturnType<typeof setTimeout> | null };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };
  const restoring = controller.restore();
  await Promise.resolve();
  expect(mix.state).not.toHaveBeenCalled();
  ready(); await restoring;
  expect(controller.state).toMatchObject({ index: 4, position: 37, duration: 120, status: 'playing' });
  expect(h.nativeTimer).toBeTruthy();
  controller.pause(); await controller.resume();
  expect(mix.command.mock.calls.map(c => c[0])).toEqual(['pause', 'play']);
  expect(mix.upload).not.toHaveBeenCalled(); expect(mix.start).not.toHaveBeenCalled(); expect(mix.prepareQueue).not.toHaveBeenCalled();
});
it('polls a paused native player less often and refreshes immediately when it returns to view', async () => {
  vi.useFakeTimers();
  const doc = { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal('document', doc);
  const read = vi.fn(async () => state({ playing: false }));
  vi.stubGlobal('window', { moraNativePlayback: { route: 'native', mix: { state: read } } });
  const player = new PlayerController(() => undefined, vi.fn());
  const h = player as unknown as { nativeAt: number; nativeTimer: ReturnType<typeof setTimeout>; nativePoll(): void };
  try {
    h.nativeAt = 0;
    player.state = { ...player.state, status: 'paused' };
    h.nativePoll();
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledOnce();
    const visibility = doc.addEventListener.mock.calls.find(([event]) => event === 'visibilitychange')![1];
    doc.hidden = true;
    visibility();
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledOnce();
    doc.hidden = false;
    visibility();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { clearTimeout(h.nativeTimer); vi.useRealTimers(); }
});
it('does not apply an old native restore after a newer playback intent', async () => {
  const entry = { trackId: 'old', entryId: 'entry-old', origin: 'user' as const };
  vi.mocked(api.queue).mockResolvedValue({ items: [entry], index: 0, position: 4, context: null, repeat: 'off', shuffle: false });
  let resolve!: (value: NativeMixState) => void;
  const mix = { state: vi.fn(() => new Promise<NativeMixState>(r => { resolve = r; })) };
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mix, ready: Promise.resolve() } });
  const controller = new PlayerController(id => ({ id, duration: 120 } as Track), vi.fn());
  const h = controller as unknown as { nativeTimer: ReturnType<typeof setInterval>; saveTimer: ReturnType<typeof setTimeout> | null };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };
  const restoring = controller.restore();
  await vi.waitFor(() => expect(mix.state).toHaveBeenCalledOnce());
  controller.pause();
  resolve(state({ entryId: entry.entryId })); await restoring;
  expect(controller.state.status).toBe('paused'); expect(controller.state.queue).toEqual([]);
});
it('adopts native playback even before the first queue snapshot was persisted', async () => {
  vi.mocked(api.queue).mockResolvedValue(null);
  const currentTrack = { title: 'e', artist: '', trackId: 'e', entryId: 'entry-e', file: 500004, totalFrames: 48000 * 120, gainDb: 0 };
  const mix = { state: vi.fn(async () => state({ index: 4, position: 37, duration: 120, entryId: 'entry-e', currentTrack })) };
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mix, ready: Promise.resolve() } });
  const controller = new PlayerController(id => ({ id, duration: 120 } as Track), vi.fn());
  const h = controller as unknown as { nativeTimer: ReturnType<typeof setInterval>; saveTimer: ReturnType<typeof setTimeout> | null };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };
  await controller.restore();
  expect(controller.state).toMatchObject({ index: 0, position: 37, duration: 120, status: 'playing' });
  expect(controller.state.queue[0].entryId).toBe('entry-e');
});
it('hands off the full album once and follows native progress beyond the third track without page PCM preparation', async () => {
  const mix = { upload: vi.fn(async () => {}), start: vi.fn(async () => state()), update: vi.fn(async () => state()),
    prepareQueue: vi.fn(async () => state()), settings: vi.fn(async () => {}), stop: vi.fn(), state: vi.fn(async () => state()), command: vi.fn(async () => state()) } satisfies NativeMix;
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mix } });
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const tracks = new Map(ids.map(id => [id, { id, title: id, artist: '', duration: seconds, status: 'ok', analysis: {} } as Track]));
  const notify = vi.fn();
  const controller = new PlayerController(id => tracks.get(id), notify);
  const h = controller as unknown as { nativeSyncing: Promise<void> | null; nativeTimer: ReturnType<typeof setInterval>; onNativeState(s: NativeMixState): void; saveTimer: ReturnType<typeof setTimeout> | null };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };
  await controller.playTracks(ids, 0, { type: 'album', label: 'album' });
  await h.nativeSyncing;
  expect(mix.prepareQueue).toHaveBeenCalledOnce();
  expect(mix.prepareQueue.mock.calls[0][1].map(e => e.trackId)).toEqual(ids.slice(1));
  expect(api.prepare).toHaveBeenCalledTimes(1);
  expect(notify).not.toHaveBeenCalled();
  expect(api.focus).toHaveBeenLastCalledWith({ current: null, next: [], candidates: [] });
  expect(mix.update).not.toHaveBeenCalled();
  const entries = controller.state.queue;
  const plan = planTransition({ id: 'd', duration: seconds, mixingAllowed: true, analysis: null },
    { id: 'e', duration: seconds, mixingAllowed: true, analysis: null }, DEFAULT_AUTOMIX_SETTINGS);
  const currentTrack = { title: 'e', artist: '', totalFrames: frames, gainDb: 0, file: 500004, entryId: entries[4].entryId,
    plan, transition: { ...planToArmed(plan, 48000, 'A', 'B'), entryFrame: 5 * 48000, durationFrames: 4 * 48000, swapFrame: 2 * 48000 } };
  h.onNativeState(state({ index: 4, position: 0, duration: 19, blend: null, entryId: entries[4].entryId, currentTrack }));
  expect(controller.state.transition).toBeNull(); // A skip/seek must not keep the previous cover via a phantom overlap.
  expect(controller.state.duration).toBe(19);
  h.onNativeState(state({ index: 4, position: 6, duration: 19, blend: { index: 4, progress: .7 }, entryId: entries[4].entryId, currentTrack }));
  expect(controller.state.transition).toMatchObject({ active: true, progress: .7 });
  h.onNativeState(state({ index: 4, position: 8, duration: 19, blend: null, entryId: entries[4].entryId, currentTrack }));
  expect(controller.state.transition).toBeNull();
  await h.nativeSyncing;
  expect(controller.state.index).toBe(4);
  expect(controller.state.position).toBe(8);
  expect(mix.prepareQueue).toHaveBeenCalledOnce();
  expect(api.prepare).toHaveBeenCalledTimes(1);
});

it('hands stable playlist edges to background preparation and removes them in shuffle', async () => {
  const mix = { upload: vi.fn(async () => {}), start: vi.fn(async () => state()), update: vi.fn(async () => state()),
    prepareQueue: vi.fn(async () => state()), settings: vi.fn(async () => {}), stop: vi.fn(), state: vi.fn(async () => state()), command: vi.fn(async () => state()) } satisfies NativeMix;
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mix } });
  const ids = ['a', 'b', 'a'];
  const tracks = new Map(ids.map(id => [id, { id, title: id, duration: seconds, status: 'ok', analysis: {} } as Track]));
  const controller = new PlayerController(id => tracks.get(id), vi.fn());
  const h = controller as unknown as { nativeSyncing: Promise<void> | null; nativeTimer: ReturnType<typeof setInterval>; saveTimer: ReturnType<typeof setTimeout> | null };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };
  await controller.playTracks(ids, 0, { type: 'playlist', id: 'p', label: 'p' }, [101, 102, 103]);
  await h.nativeSyncing;
  expect(mix.prepareQueue.mock.calls[0][1].map(e => e.transitionContext)).toEqual([
    { playlistId: 'p', fromItemId: 101, toItemId: 102 }, { playlistId: 'p', fromItemId: 102, toItemId: 103 },
  ]);
  controller.toggleShuffle();
  await h.nativeSyncing;
  expect(mix.prepareQueue.mock.calls.at(-1)![1].every(e => e.transitionContext === undefined)).toBe(true);
});

it('plays the queue natively: uploads tracks with their blends ahead and follows the audible track', async () => {
  const mix = { upload: vi.fn(async () => {}), start: vi.fn(async () => state()), update: vi.fn(async () => state()), settings: vi.fn(async () => {}),
    stop: vi.fn(), state: vi.fn(async () => state()), command: vi.fn(async () => state()) } satisfies NativeMix;
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mix } });
  const tracks = new Map(['a', 'b', 'c', 'd'].map((id) => [id, { id, title: id, artist: '', duration: seconds, status: 'ok', analysis: {} } as Track]));
  const controller = new PlayerController((id) => tracks.get(id), vi.fn());
  const h = controller as unknown as { nativeSyncing: Promise<void> | null; nativeTimer: ReturnType<typeof setInterval>; onNativeState(s: NativeMixState): void; saveTimer: ReturnType<typeof setTimeout> | null };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };

  await controller.playTracks(['a', 'b', 'c', 'd'], 0, { type: 'queue', label: 'Очередь' });
  expect(mix.start).toHaveBeenCalledOnce();
  expect(mix.start.mock.calls[0][0]).toMatchObject({ index: 0, position: 0, tracks: [{ title: 'a', totalFrames: frames }] });
  expect(controller.state.status).toBe('playing');
  await h.nativeSyncing;
  // Two tracks ahead, each with the planned blend from its predecessor.
  expect(mix.update.mock.calls.map(([from, added]) => [from, added.map(t => t.title)])).toEqual([[1, ['b']], [2, ['c']]]);
  expect(mix.update.mock.calls[0][1][0].transition).toMatchObject({ fromToken: 'A', toToken: 'B' });
  // The playing and upcoming tracks get playback/next analysis priority, not the background one.
  expect(vi.mocked(api.prepare).mock.calls.map(c => c[2])).toEqual(['current', 'next', 'next']);
  const blend = mix.update.mock.calls[0][1][0].transition!;
  h.onNativeState(state({ index: 0, position: blend.triggerFrame / 48000 - 2, entryId: controller.state.queue[0].entryId }));
  expect(controller.state.nextPlan?.toTrackId).toBe('b');
  expect(controller.state.transition).toMatchObject({ active: false, startsIn: expect.closeTo(2, 3) });
  h.onNativeState(state({ index: 0, position: blend.triggerFrame / 48000 + .1, entryId: controller.state.queue[0].entryId }));
  expect(controller.state.transition?.active).toBe(true);
  // Analysis finishing later plans the blend again.
  controller.onAnalysisDone('b');
  await h.nativeSyncing;
  expect(mix.update.mock.calls.slice(-2).map(([from, added]) => [from, added.map(t => t.title)])).toEqual([[1, ['b']], [2, ['c']]]);

  const entries = controller.state.queue;
  h.onNativeState(state({ index: 1, position: 2, entryId: entries[1].entryId }));
  expect(controller.state.index).toBe(1);
  expect(api.endPlay).toHaveBeenCalledWith(1, expect.any(Number), 'transition', undefined);
  await h.nativeSyncing;
  expect(mix.update.mock.calls.at(-1)?.[0]).toBe(3);
  expect(mix.update.mock.calls.at(-1)?.[1].map(t => t.title)).toEqual(['d']);

  await controller.nextTrack();
  expect(mix.command).toHaveBeenCalledWith('nexttrack', undefined);
  controller.pause();
  expect(mix.command).toHaveBeenLastCalledWith('pause', undefined);
  expect(controller.state.status).toBe('paused');
});

it('progressively hands twelve future radio entries to native before relying on page polling', async () => {
  let next = 0;
  vi.mocked(api.waveNext).mockImplementation(async () => ({ picks: Array.from({ length: 4 }, () => ({ id: 'wave-' + ++next, reasons: [] })) } as any));
  const mix = { startSource: vi.fn(async (entry: any) => state({ currentTrack: { ...entry, title: entry.trackId, artist: '', totalFrames: frames, gainDb: 0 } })), prepareQueue: vi.fn(async () => state()), upload: vi.fn(), start: vi.fn(), update: vi.fn(),
    settings: vi.fn(), stop: vi.fn(), state: vi.fn(async () => state()), command: vi.fn(async () => state()) };
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mix, mixActive: true } });
  const controller = new PlayerController(id => ({ id, title: id, duration: 180, status: 'ok', analysis: {} } as Track), vi.fn());
  const h = controller as unknown as { nativeTimer: ReturnType<typeof setInterval>; saveTimer: ReturnType<typeof setTimeout> | null; nativeSyncing: Promise<void> | null };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };
  await controller.playTracks(['first'], 0, { type: 'wave' });
  await h.nativeSyncing;
  expect(mix.prepareQueue).toHaveBeenCalled();
  await vi.waitFor(() => expect(mix.prepareQueue.mock.calls.at(-1)![1]).toHaveLength(12));
  await h.nativeSyncing;
  expect(mix.prepareQueue.mock.calls[0][1].length).toBeLessThan(12);
  expect(api.waveNext).toHaveBeenCalledTimes(3);
});

it.each(['empty', 'failed'])('hands the ready iPhone tail off while radio refill is pending (%s)', async outcome => {
  let finish!: () => void;
  vi.mocked(api.waveNext).mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => outcome === 'failed' ? reject(Error('slow provider failed')) : resolve({ picks: [] } as any);
  }));
  const prepareQueue = vi.fn<NonNullable<NativeMix['prepareQueue']>>(async () => state());
  vi.stubGlobal('window', { moraNativePlayback: { mix: { prepareQueue } } });
  const notify = vi.fn();
  const controller = new PlayerController(id => ({ id, duration: 180, status: 'ok' } as Track), notify);
  Object.assign(controller.state, { queue: ['a', 'b', 'c'].map(id => ({ trackId: id, entryId: 'entry-' + id, origin: 'wave' })),
    index: 0, status: 'playing', context: { type: 'wave' } });
  const h = controller as any;
  h.nativeAt = 0;
  const syncing = h.nativeSync();
  let refillError: string | null | undefined;
  try {
    await vi.waitFor(() => expect(prepareQueue).toHaveBeenCalledOnce());
    expect(api.waveNext).toHaveBeenCalledOnce();
    expect(controller.state.waveLoading).toBe(true);
    expect(prepareQueue.mock.calls[0][1].map((entry: any) => entry.trackId)).toEqual(['b', 'c']);
  } finally {
    finish(); await syncing; await h.waveRequest;
    refillError = controller.state.waveRefillError;
    h.resetWaveBuffer(); if (h.saveTimer) clearTimeout(h.saveTimer);
  }
  if (outcome === 'failed') {
    expect(refillError).toContain('Продолжение задерживается');
    expect(notify).toHaveBeenCalledOnce();
  }
});

it.each([true, false])('requests only the first Yandex recording for an iPhone native start=%s', async native => {
  vi.stubGlobal('window', native ? { moraNativePlayback: { mix: {} } } : {});
  vi.mocked(api.yandexWave).mockResolvedValue({ sessionId: 'session', batchId: 'batch',
    items: [{ trackId: 'first', yandexId: '1', title: 'First', artist: '' }] });
  const notify = vi.fn(), refresh = vi.fn(async () => {});
  const controller = new PlayerController(id => ({ id, duration: 180, status: 'ok' } as Track), notify, refresh);
  const h = controller as any;
  h.ensureEngine = vi.fn(async () => {});
  h.startAt = vi.fn(async () => {});
  h.topUpWave = vi.fn(async () => {});
  await controller.startWave('yandex');
  expect(api.yandexWave).toHaveBeenCalledWith(null, native ? { count: 1 } : undefined);
  expect(refresh).toHaveBeenCalledOnce();
  expect(h.startAt).toHaveBeenCalledWith(0, 0);
  expect(notify).not.toHaveBeenCalled();
});

it.each([false, true])('removes only dropped future entry IDs, preserving current/repeat and concurrent edits=%s', async edit => {
  let finish!: (value: NativeMixState) => void;
  const prepareQueue = vi.fn<NonNullable<NativeMix['prepareQueue']>>().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(state());
  vi.stubGlobal('window', { moraNativePlayback: { mix: { prepareQueue } } });
  const controller = new PlayerController(id => ({ id, duration: 180, status: 'ok' } as Track), vi.fn());
  const entries = ['past', 'current', 'drop', 'keep', 'c'].map(entryId => ({ entryId, trackId: ['drop', 'keep'].includes(entryId) ? 'b' : entryId, origin: 'user' as const }));
  Object.assign(controller.state, { queue: entries, index: 1, repeat: 'all', context: { type: 'playlist', id: 'playlist' } });
  const h = controller as any;
  h.nativeAt = 1;
  try {
    const syncing = h.nativeSync();
    if (edit) controller.addToQueue(['d']);
    finish(state({ dropped: ['past', 'current', 'drop'] }));
    await syncing;
    expect(controller.state.queue.slice(0, 4).map(entry => entry.entryId)).toEqual(['past', 'current', 'keep', 'c']);
    expect(controller.state).toMatchObject({ index: 1, repeat: 'all' });
    expect(controller.state.queue[controller.state.index]).toBe(entries[1]);
    if (edit) expect(prepareQueue.mock.calls.at(-1)![1].map(entry => entry.trackId)).toEqual(['b', 'c', 'd']);
    const calls = prepareQueue.mock.calls.length;
    await h.nativeSync();
    expect(prepareQueue).toHaveBeenCalledTimes(calls);
  } finally { if (h.saveTimer) clearTimeout(h.saveTimer); }
});

it('distinguishes native refreshes from explicit edits, including an edit during handoff', async () => {
  const prepareQueue = vi.fn<NonNullable<NativeMix['prepareQueue']>>(async () => state());
  const mix = { upload: vi.fn(async () => {}), start: vi.fn(async () => state()), update: vi.fn(async () => state()),
    prepareQueue, settings: vi.fn(async () => {}), stop: vi.fn(), state: vi.fn(async () => state()), command: vi.fn(async () => state()) } satisfies NativeMix;
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mix } });
  const controller = new PlayerController(id => ({ id, title: id, duration: seconds, status: 'ok', analysis: {} } as Track), vi.fn());
  const h = controller as unknown as { nativeSyncing: Promise<void> | null; nativeTimer: ReturnType<typeof setInterval>; saveTimer: ReturnType<typeof setTimeout> | null };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };
  await controller.playTracks(['a', 'b', 'c'], 0, { type: 'album', label: 'album' });
  await h.nativeSyncing;
  const ownership = controller.queueVersion;
  controller.onSettingsChanged(-14); await h.nativeSyncing;
  expect(prepareQueue.mock.calls.at(-1)?.[5]).toBe(false);
  controller.clearUpcoming(); await h.nativeSyncing;
  expect(prepareQueue.mock.calls.at(-1)?.[1]).toEqual([]);
  expect(prepareQueue.mock.calls.at(-1)?.[5]).toBe(true);
  expect(controller.queueVersion).toBe(ownership); // Catalog continuation still owns this edited queue.
  controller.addToQueue(['b', 'c']); await h.nativeSyncing;
  expect(prepareQueue.mock.calls.at(-1)?.[1].map(e => e.trackId)).toEqual(['b', 'c']);
  expect(prepareQueue.mock.calls.at(-1)?.[5]).toBe(false); // An append must not let a stale page truncate the native tail.
  controller.cycleRepeat(); await h.nativeSyncing;
  controller.cycleRepeat(); await h.nativeSyncing;
  expect(prepareQueue.mock.calls.at(-1)?.[1]).toEqual([]);
  expect(prepareQueue.mock.calls.at(-1)?.[3]).toHaveLength(1);
  expect(prepareQueue.mock.calls.at(-1)?.[5]).toBe(true);
  controller.cycleRepeat(); await h.nativeSyncing;
  let finish!: (s: NativeMixState) => void;
  prepareQueue.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  controller.onSettingsChanged(-12);
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  controller.clearUpcoming();
  finish(state()); await h.nativeSyncing;
  expect(prepareQueue.mock.calls.at(-1)?.[1]).toEqual([]);
  expect(prepareQueue.mock.calls.at(-1)?.[5]).toBe(true);
});

it('adopts native progress beyond a restored partial queue before refreshing its future', async () => {
  const entries = ['a', 'b'].map(trackId => ({ trackId, entryId: 'entry-' + trackId, origin: 'user' as const }));
  vi.mocked(api.queue).mockResolvedValue({ items: entries, index: 0, position: 0, context: null, repeat: 'off', shuffle: false });
  const track = (id: string) => ({ title: id, artist: '', trackId: id, entryId: 'entry-' + id, file: 500000, totalFrames: frames, gainDb: 0 });
  const prepareQueue = vi.fn<NonNullable<NativeMix['prepareQueue']>>(async () => state());
  const mix = { prepareQueue, state: vi.fn(async () => state({ entryId: 'entry-a', currentTrack: track('a'), nextTrack: track('b') })) };
  vi.stubGlobal('window', { moraNativePlayback: { route: 'webkit', mixActive: true, mix, ready: Promise.resolve() } });
  const controller = new PlayerController(id => ({ id, title: id, duration: seconds, status: 'ok' } as Track), vi.fn());
  const h = controller as unknown as { nativeTimer: ReturnType<typeof setInterval>; saveTimer: ReturnType<typeof setTimeout> | null;
    nativeSyncing: Promise<void> | null; onNativeState(s: NativeMixState): void };
  timer = () => { clearInterval(h.nativeTimer); if (h.saveTimer) clearTimeout(h.saveTimer); };
  await controller.restore();
  expect(prepareQueue).not.toHaveBeenCalled();
  h.onNativeState(state({ index: 3, entryId: 'entry-d', currentTrack: track('d'), nextTrack: track('e') }));
  await h.nativeSyncing;
  expect(controller.state.queue[controller.state.index].trackId).toBe('d');
  expect(controller.state.queue.map(e => e.trackId)).toEqual(['a', 'b', 'd', 'e']);
  controller.onSettingsChanged(-14); await h.nativeSyncing;
  for (const call of prepareQueue.mock.calls) {
    expect(call[0]).toBe(4);
    expect(call[1].map(e => e.trackId)).toEqual(['e']);
    expect(call[2]).toBe('d');
    expect(call[5]).toBe(false);
  }
  expect(prepareQueue).toHaveBeenCalledTimes(2);
});
