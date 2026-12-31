import { describe, expect, it, vi } from 'vitest';
import { YandexProvider } from '../src/providers/yandex.ts';
import { YandexCatalog } from '../src/providers/yandex-catalog.ts';
import type { ProviderStore } from '../src/providers/base.ts';
import type { Library, TrackRow } from '../src/library.ts';
import type { AppConfig } from '../src/config.ts';

function makeTrack(id: number, title = `Track ${id}`) {
  return {
    id: String(id),
    title,
    durationMs: 180_000,
    available: true,
    artists: [{ id: 1, name: 'Artist' }],
    albums: [{ id: 100 + id, title: 'Album', coverUri: 'avatars.yandex.net/get-music-content/1/%%' }],
  };
}

function makeProvider(libOverrides: Partial<Library> = {}) {
  const library = {
    all: () => [],
    sources: () => [],
    tracksBySource: () => [],
    get: () => null,
    addRemote: vi.fn(() => ({ id: 'local-1' })),
    ...libOverrides,
  } as unknown as Library;
  const provider = new YandexProvider(
    { load: () => ({ secret: { token: 'fixture-token' } }), clear: () => {} } as unknown as ProviderStore,
    library,
    { dataDir: 'unused', ffmpeg: '', ffprobe: '' } as AppConfig,
  );
  provider.metadataOnlyImport = true;
  return { provider, library };
}

describe('Yandex wave, feedback, and catalog improvements', () => {

  it('rejects a mismatched recording before any metadata reaches the library', async () => {
    const { provider, library } = makeProvider();
    const api = provider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    vi.spyOn(api, 'call').mockResolvedValue([makeTrack(8)]);
    await expect(provider.importLikedMetadata('7:108')).rejects.toThrow();
    expect(library.addRemote).not.toHaveBeenCalled();
  });

  it('stages automatic likes hidden until the owning importer commits them', async () => {
    const { provider, library } = makeProvider();
    const api = provider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    const fetch = vi.spyOn(api, 'call').mockResolvedValue([makeTrack(7)]);
    const values = await Promise.all([provider.importLikedMetadata('7:107'), provider.importLikedMetadata('7:107')]);
    expect(values).toEqual(['local-1', 'local-1']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(library.addRemote).toHaveBeenCalledWith(expect.objectContaining({ saved: false, externalId: '7:107' }));
    await expect(provider.importLikedMetadata('7:20')).rejects.toThrow('издание');
    expect(library.addRemote).toHaveBeenCalledTimes(1);
  });
  it('scans for title matches only when the Wave can use a local recording', async () => {
    const local = { id: 'existing', artist: 'Artist', title: 'Track 1', duration: 180, status: 'ok' } as TrackRow;
    const all = vi.fn(() => [local]);
    const { provider } = makeProvider({ all, get: id => id === local.id ? local : null });
    vi.spyOn(provider as unknown as { call: (...args: unknown[]) => Promise<unknown> }, 'call')
      .mockResolvedValue({ radioSessionId: 'sid', sequence: [{ track: makeTrack(1) }] });

    expect((await provider.wave(null, [], { count: 1 })).items[0].trackId).toBe('local-1');
    expect(all).not.toHaveBeenCalled();
    provider.metadataOnlyImport = false;
    expect((await provider.wave(null, [], { count: 1 })).items[0].trackId).toBe(local.id);
    expect(all).toHaveBeenCalledTimes(1);
  });

  it('previews recommendations without importing or modifying the active Wave buffer', async () => {
    const { provider, library } = makeProvider();
    const internals = provider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    const call = vi.spyOn(internals, 'call').mockResolvedValue({
      radioSessionId: 'sid-current', batchId: 'batch-1',
      sequence: [makeTrack(1), makeTrack(2), makeTrack(3)].map((track) => ({ track })),
    });
    await provider.wave(null, [], { count: 1 });
    vi.mocked(library.addRemote).mockClear();
    call.mockResolvedValueOnce({
      radioSessionId: 'sid-preview',
      sequence: [makeTrack(6), makeTrack(6), { ...makeTrack(7), available: false }].map((track) => ({ track })),
    });
    const preview = await provider.wavePreview(['settingMood:calm']);
    expect(preview).toEqual([expect.objectContaining({
      externalId: '6:106', coverUrl: expect.stringContaining('avatars.yandex.net'), artists: [{ id: '1', name: 'Artist' }],
    })]);
    expect(call.mock.calls[1][2]).toMatchObject({ seeds: ['user:onyourwave', 'settingMood:calm'] });
    expect(library.addRemote).not.toHaveBeenCalled();
    const next = await provider.wave('sid-current', ['1:101'], { count: 1, exclude: ['1:101'] });
    expect(next.items[0].yandexId).toBe('2:102');
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('merges primarySeed with user yandexSeeds and invalidates session on resetWaveSession', async () => {
    const { provider } = makeProvider();
    const internals = provider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    vi.spyOn(internals, 'call').mockImplementation(async (method, path, body) => {
      calls.push({ method: String(method), path: String(path), body });
      if (path === '/rotor/session/new') {
        return {
          radioSessionId: calls.length === 1 ? 'sid-1' : 'sid-2',
          batchId: 'batch-1',
          sequence: [{ track: makeTrack(1) }, { track: makeTrack(2) }],
        };
      }
      return { sequence: [{ track: makeTrack(3) }], batchId: 'batch-2' };
    });

    const first = await provider.wave(null, [], {
      primarySeed: 'artist:42',
      seeds: ['settingMood:calm', 'settingLanguage:russian'],
      count: 1,
    });
    expect(first.sessionId).toBe('sid-1');
    expect(calls[0].body).toMatchObject({
      seeds: ['artist:42', 'settingMood:calm', 'settingLanguage:russian'],
    });

    provider.resetWaveSession();

    const second = await provider.wave('sid-1', [], { count: 1, seeds: ['settingMood:happy'] });
    expect(second.sessionId).toBe('sid-2');
    expect(calls.filter((c) => c.path === '/rotor/session/new')).toHaveLength(2);
    expect(calls.some((c) => c.path.includes('/rotor/session/sid-1/tracks'))).toBe(false);
  });

  it('buffers unused wave sequence tail to avoid redundant /rotor/session/.../tracks calls', async () => {
    const { provider } = makeProvider();
    const internals = provider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    let tracksRequests = 0;
    vi.spyOn(internals, 'call').mockImplementation(async (_method, path) => {
      if (path === '/rotor/session/new') {
        return {
          radioSessionId: 'sid-buf',
          batchId: 'b-1',
          sequence: [makeTrack(1), makeTrack(2), makeTrack(3), makeTrack(4), makeTrack(5)].map((track) => ({ track })),
        };
      }
      tracksRequests++;
      return { sequence: [], batchId: 'b-2' };
    });

    const first = await provider.wave(null, [], { count: 2 });
    expect(first.items.slice(0, 2).map((i) => i.yandexId)).toEqual(['1:101', '2:102']);

    const second = await provider.wave('sid-buf', ['1:101', '2:102'], { count: 2, exclude: ['1:101', '2:102'] });
    expect(second.items.map((i) => i.yandexId)).toEqual(['3:103', '4:104', '5:105']);
    expect(tracksRequests).toBe(0);
  });

  it('reuses play-id from trackStarted in scrobblePlayAudio and resolves duration via baseId fallback', async () => {
    const { provider } = makeProvider({
      tracksBySource: vi.fn((_p: string, extId: string) => (extId === '777' ? [{ id: 't-777', duration: 215 }] : [])) as unknown as Library['tracksBySource'],
    });
    const internals = provider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    const payloads: Array<{ path: string; body: Record<string, string> }> = [];
    vi.spyOn(internals, 'call').mockImplementation(async (_m, path, body) => {
      payloads.push({ path: String(path), body: (body ?? {}) as Record<string, string> });
      return {};
    });

    await provider.feedback('sid-x', 'b-x', { type: 'trackStarted', trackId: '777:999', from: 'desktop-radio-user-onyourwave' });
    await provider.feedback('sid-x', 'b-x', { type: 'trackFinished', trackId: '777:999', totalPlayedSeconds: 215, from: 'desktop-radio-user-onyourwave' });
    await vi.waitFor(() => expect(payloads.some((p) => p.path === '/play-audio')).toBe(true));

    const playAudio = payloads.find((p) => p.path === '/play-audio')!;
    expect(playAudio.body.from).toBe('desktop-radio-user-onyourwave');
    expect(playAudio.body['track-length-seconds']).toBe('215');
    expect(playAudio.body['play-id']).toMatch(/^[a-f0-9-]{36}$/i);
  });

  it('batches likes() /tracks requests in chunks of 100', async () => {
    const all = vi.fn(() => []);
    const { provider } = makeProvider({ all });
    const internals = provider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    const trackBatches: number[] = [];
    vi.spyOn(internals, 'call').mockImplementation(async (_m, path, body) => {
      if (path === '/account/status') return { account: { uid: 1 } };
      if (String(path).includes('/likes/tracks')) {
        return { library: { tracks: Array.from({ length: 250 }, (_, i) => ({ id: String(i + 1) })) } };
      }
      if (path === '/tracks') {
        const ids = String((body as Record<string, string>)['track-ids']).split(',');
        trackBatches.push(ids.length);
        return ids.map((id) => makeTrack(Number(id)));
      }
      return {};
    });

    const items = await provider.likes();
    expect(items).toHaveLength(250);
    expect(trackBatches).toEqual([100, 100, 50]);
    expect(all).not.toHaveBeenCalled();
  });

  it('skips /tracks/{id}/lyrics HTTP call when meta.lyricsInfo reports no lyrics available', async () => {
    const { provider } = makeProvider({
      tracksBySource: vi.fn(() => [{ id: 't-1' }]) as unknown as Library['tracksBySource'],
      sources: vi.fn(() => [{
        kind: 'remote',
        provider: 'yandex',
        meta: JSON.stringify({ lyricsInfo: { hasAvailableSyncLyrics: false, hasAvailableTextLyrics: false } }),
      }]) as unknown as Library['sources'],
    });
    const internals = provider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    const spy = vi.spyOn(internals, 'call');
    const res = await provider.lyrics('12345:678', new AbortController().signal);
    expect(res).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('batches >100 missing playlist tracks and exposes similarTracks + stations in YandexCatalog', async () => {
    const lib = { all: () => [], sources: () => [] } as unknown as Library;
    const batches: number[] = [];
    const api = vi.fn(async (_m: 'GET' | 'POST', path: string, body?: unknown) => {
      if (path === '/users/1/playlists/3') {
        return {
          uid: 1,
          kind: 3,
          title: 'Big Playlist',
          tracks: Array.from({ length: 220 }, (_, i) => ({ id: String(i + 1) })),
        };
      }
      if (path === '/tracks') {
        const ids = String((body as Record<string, string>)['track-ids']).split(',');
        batches.push(ids.length);
        return ids.map((id) => makeTrack(Number(id)));
      }
      if (path === '/tracks/55/similar') {
        return { similarTracks: [makeTrack(56, 'Similar Song')] };
      }
      if (path === '/rotor/stations/dashboard') {
        return { stations: [{ station: { id: { type: 'mood', tag: 'happy' }, name: 'Радостное', icon: { imageUrl: 'avatars.yandex.net/1/%%' } } }] };
      }
      return {};
    });

    const catalog = new YandexCatalog(api as unknown as ConstructorParameters<typeof YandexCatalog>[0], () => true, lib, 'https://api.music.yandex.net');
    const pl = await catalog.playlistPage('1', '3');
    expect(pl.tracks).toHaveLength(220);
    expect(batches).toEqual([100, 100, 20]);

    const sim = await catalog.similarTracks('55');
    expect(sim.tracks.map((t) => t.title)).toEqual(['Similar Song']);

    const st = await catalog.stations();
    expect(st.stations).toEqual([{
      id: 'mood:happy',
      tag: 'happy',
      name: 'Радостное',
      imageUrl: 'https://avatars.yandex.net/1/400x400',
    }]);
  });
});

it('warms a single matching rotor without importing, consuming feedback or sharing across settings', async () => {
  const { provider, library } = makeProvider();
  const api = vi.spyOn(provider as unknown as { call: (...args: unknown[]) => Promise<unknown> }, 'call')
    .mockResolvedValue({ radioSessionId: 'sid', sequence: [{ track: makeTrack(42) }] });
  await provider.wave(null, [], { warmOnly: true });
  expect(library.addRemote).not.toHaveBeenCalled();
  await provider.wave(null, [], { count: 1 });
  expect(api).toHaveBeenCalledTimes(1);
  await provider.wave(null, [], { warmOnly: true });
  await provider.wave(null, [], { count: 1, seeds: ['settingMood:happy'] });
  expect(api).toHaveBeenCalledTimes(3);
  provider.resetWaveSession();
  await provider.wave(null, [], { count: 1 });
  expect(api).toHaveBeenCalledTimes(4);
});

it('reuses the first saved-session response only for the same continuation', async () => {
  const { provider } = makeProvider();
  const api = vi.spyOn(provider as unknown as { call: (...args: unknown[]) => Promise<unknown> }, 'call')
    .mockResolvedValue({ batchId: 'batch2', sequence: [{ track: makeTrack(42) }] });
  await provider.wave('saved', ['1'], { warmOnly: true, batchId: 'batch1' });
  const result = await provider.wave('saved', ['1'], { count: 1, batchId: 'batch1' });
  expect(result.sessionId).toBe('saved');
  expect(api).toHaveBeenCalledTimes(1);
  expect(api.mock.calls[0][1]).toBe('/rotor/session/saved/tracks');
});

describe('native Wave cursor and ownership', () => {
  const rows = (...ids: number[]) => ids.map(id => ({ track: makeTrack(id) }));
  const apiFor = (provider: YandexProvider) =>
    vi.spyOn(provider as unknown as { call: (...args: unknown[]) => Promise<unknown> }, 'call');

  it('serves even a short cached tail immediately with its own batch, before a failing request', async () => {
    const { provider } = makeProvider();
    const api = apiFor(provider)
      .mockResolvedValueOnce({ radioSessionId: 's', batchId: 'a', sequence: rows(1, 2, 3, 4) })
      .mockRejectedValue(new Error('fixture 503'));
    await provider.wave(null, [], { count: 2, exclude: [] });
    const short = await provider.wave('s', ['1', '2'], { count: 3, exclude: ['1', '2'], batchId: 'a' });
    expect(short.batchId).toBe('a');
    expect(short.items.map(item => item.yandexId)).toEqual(['3:103', '4:104']);
    expect(api).toHaveBeenCalledTimes(1);
    await expect(provider.wave('s', [], { count: 3, exclude: [] })).rejects.toThrow('503');
  });

  it('counts only the requested ready rows as consumed, including known recordings', async () => {
    const { provider } = makeProvider({ tracksBySource: (_p, id) => [{ provider: 'yandex', id }] as TrackRow[] });
    const api = apiFor(provider)
      .mockResolvedValueOnce({ radioSessionId: 's', batchId: 'a', sequence: rows(1, 2, 3, 1, 4, 5) })
      .mockResolvedValue({ sequence: [] });
    await provider.wave(null, [], { count: 2 });
    const short = await provider.wave('s', [], { count: 3, exclude: ['1:101', '2:102'] });
    expect(short.items.map(item => item.yandexId)).toEqual(['3:103', '4:104', '5:105']);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('looks past a full excluded page without rescanning it for three more hops', async () => {
    const { provider } = makeProvider();
    const excluded = Array.from({ length: 100 }, (_, i) => i + 1);
    const api = apiFor(provider)
      .mockResolvedValueOnce({ radioSessionId: 's', batchId: 'a', sequence: rows(...excluded) })
      .mockResolvedValue({ batchId: 'b', sequence: rows(101, 102, 103) });
    const next = await provider.wave(null, [], { count: 3, exclude: excluded.map(String) });
    expect(next.items.map(item => item.yandexId)).toEqual(['101:201', '102:202', '103:203']);
    expect(next.batchId).toBe('b');
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('never represents a failed continuation as a successful empty response', async () => {
    const { provider } = makeProvider();
    const limited = Object.assign(new Error('fixture rate limit'), { status: 429 });
    const api = apiFor(provider)
      .mockResolvedValueOnce({ radioSessionId: 's', batchId: 'a', sequence: rows(1, 2) })
      .mockRejectedValue(limited);
    await expect(provider.wave(null, [], { exclude: ['1', '2'] })).rejects.toBe(limited);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it.each(['cold', 'warm', 'continued'] as const)('drops a late %s response after a filter reset', async kind => {
    const { provider, library } = makeProvider();
    let release!: (value: unknown) => void;
    const wait = new Promise(resolve => { release = resolve; });
    const api = apiFor(provider).mockReturnValueOnce(wait)
      .mockResolvedValue({ radioSessionId: 'new', batchId: 'new-batch', sequence: rows(10) });
    const caller = new AbortController();
    const stale = provider.wave(kind === 'continued' ? 'old' : null, [], {
      warmOnly: kind === 'warm', count: 1, signal: caller.signal,
    });
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    provider.resetWaveSession();
    release({ radioSessionId: 'old', batchId: 'old-batch', sequence: rows(1, 2, 3) });
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' });
    expect((api.mock.calls[0][5] as AbortSignal).aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(library.addRemote).not.toHaveBeenCalled();
    const current = await provider.wave(null, [], { count: 1, seeds: ['settingMood:happy'] });
    expect(current.sessionId).toBe('new');
    expect(current.items[0].yandexId).toBe('10:110');
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('does not send pending or queued playback feedback from the previous account', async () => {
    const { provider } = makeProvider();
    const mutable = provider as unknown as { resetReactionConnection(): void };
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const api = apiFor(provider).mockResolvedValueOnce({ radioSessionId: 'a', sequence: rows(1) })
      .mockResolvedValueOnce({}).mockReturnValueOnce(wait)
      .mockResolvedValue({ radioSessionId: 'b', sequence: rows(2) });
    await provider.wave(null, [], { count: 1 });
    await provider.feedback('a', null, { type: 'trackStarted', trackId: '1' });
    const ending = provider.feedback('a', null, { type: 'trackFinished', trackId: '1', totalPlayedSeconds: 100 });
    mutable.resetReactionConnection();
    release();
    await ending;
    await provider.feedback('a', null, { type: 'trackStarted', trackId: '1' });
    expect(api).toHaveBeenCalledTimes(3);
    await provider.wave(null, [], { count: 1 });
    provider.resetWaveSession(); // A change of filters is not a change of account.
    await provider.feedback('b', null, { type: 'trackFinished', trackId: '2', totalPlayedSeconds: 100 });
    expect(api.mock.calls.slice(3).map(call => call[1])).toEqual([
      '/rotor/session/new', '/rotor/session/b/feedback', '/play-audio',
    ]);
  });
});

it('rejects a delayed account verification after disconnect without saving it', async () => {
  const save = vi.fn(), clear = vi.fn();
  const provider = new YandexProvider(
    { save, clear, load: () => ({ secret: {} }) } as unknown as ProviderStore,
    {} as Library,
    { dataDir: 'unused', ffmpeg: '', ffprobe: '' } as AppConfig,
  );
  let release!: (result: unknown) => void;
  const wait = new Promise(resolve => { release = resolve; });
  vi.spyOn(provider as unknown as { call: (...args: unknown[]) => Promise<unknown> }, 'call').mockReturnValueOnce(wait);
  const pending = provider.connect({}, { token: 'fixture' });
  await provider.disconnect();
  release({ account: { uid: 1 } });
  await expect(pending).rejects.toThrow();
  expect(save).not.toHaveBeenCalled();
  expect(clear).toHaveBeenCalledOnce();
});

it.each(['dns', 'tls', 'offline', 'connection', 'timeout'])('separates %s from an API refusal without logging the URL', async networkCode => {
  vi.stubEnv('YANDEX_API_BASE', 'http://127.0.0.1:1');
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
    Object.assign(new Error('fixture private parameters'), { networkCode }));
  try {
    const { provider } = makeProvider();
    const request = provider.wave(null, [], { count: 1 });
    await expect(request).rejects.toMatchObject({ providerCode: networkCode });
    await expect(request).rejects.not.toThrow('private parameters');
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    fetch.mockRestore();
  }
});

describe('Yandex Wave filter transport', () => {
  const data = { settingRestrictions: { mood: { name: 'Mood', possibleValues: [
    { name: 'Light', serializedSeed: 'settingMood:light' },
    { name: 'Not a setting', serializedSeed: 'track:1' },
  ] } } };
  const spy = (p: YandexProvider) => vi.spyOn(p as unknown as { call: (...args: unknown[]) => Promise<unknown> }, 'call');
  it('shares the filter read but cancellation belongs to each screen', async () => {
    const { provider } = makeProvider();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const api = spy(provider).mockImplementation(async () => { await waiting; return data; });
    const caller = new AbortController();
    const cancelled = provider.waveSettings(caller.signal).catch(e => e);
    const others = Array.from({ length: 16 }, () => provider.waveSettings());
    await vi.waitFor(() => expect(api).toHaveBeenCalled());
    caller.abort();
    release();
    const values = await Promise.all(others);
    expect(api).toHaveBeenCalledOnce();
    expect(await cancelled).toMatchObject({ name: 'AbortError' });
    expect(values.every(v => v.groups[0].values.length === 1)).toBe(true);
    expect((api.mock.calls[0][5] as AbortSignal).aborted).toBe(false);
    await provider.waveSettings();
    expect(api).toHaveBeenCalledOnce();
  });

  it.each(['last subscriber', 'account disconnected'])('retires a delayed filter response after %s', async how => {
    const { provider } = makeProvider();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const api = spy(provider).mockImplementationOnce(async () => { await waiting; return data; })
      .mockResolvedValue({ settingRestrictions: {} });
    const caller = new AbortController();
    const read = provider.waveSettings(caller.signal).catch(e => e);
    await vi.waitFor(() => expect(api).toHaveBeenCalledOnce());
    if (how === 'last subscriber') caller.abort();
    else await provider.disconnect();
    release();
    expect(await read).toMatchObject({ name: 'AbortError' });
    expect((api.mock.calls[0][5] as AbortSignal).aborted).toBe(true);
    expect((await provider.waveSettings()).groups).toEqual([]);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('does not cache an invalid envelope or duplicate setting options', async () => {
    const { provider } = makeProvider();
    const api = spy(provider).mockResolvedValueOnce({}).mockResolvedValueOnce({ settingRestrictions: {
      broken: null, valid: { possibleValues: [null, ...data.settingRestrictions.mood.possibleValues,
        data.settingRestrictions.mood.possibleValues[0]] },
    } });
    await expect(provider.waveSettings()).rejects.toMatchObject({ providerCode: 'invalid_response' });
    expect(await provider.waveSettings()).toEqual({ groups: [
      { id: 'valid', name: 'valid', values: [{ name: 'Light', seed: 'settingMood:light' }] },
    ] });
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('respects Retry-After on filters independently of the rotor', async () => {
    vi.stubEnv('YANDEX_API_BASE', 'http://127.0.0.1:1');
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '15' } }))
      .mockResolvedValueOnce(Response.json({ result: { radioSessionId: 's', batchId: 'b', sequence: [{ track: makeTrack(17) }] } }))
      .mockResolvedValueOnce(Response.json({ result: data }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10000);
    try {
      const { provider } = makeProvider();
      await expect(provider.waveSettings()).rejects.toMatchObject({ status: 429, retryAfterSeconds: 15 });
      clock.mockReturnValue(13000);
      await expect(provider.waveSettings()).rejects.toMatchObject({ status: 429, retryAfterSeconds: 12 });
      expect(fetch).toHaveBeenCalledOnce();
      expect((await provider.wave(null, [], { count: 1 })).items).toHaveLength(1);
      clock.mockReturnValue(25001);
      expect((await provider.waveSettings()).groups).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally { clock.mockRestore(); fetch.mockRestore(); vi.unstubAllEnvs(); }
  });
});
