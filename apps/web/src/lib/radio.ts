import { create } from 'zustand';
import { api, type PublicTrack, type Track } from './api.ts';
import type { PlayContext, QueueEntry } from '../audio/controller.ts';
import { controller, useApp } from '../store/app.ts';
import { publicPlayer } from '../store/catalog.ts';
import { asCatalog } from './public-tracks.ts';
import { artistsOf, normalizeMusic, radioIdentity, rankRadio, tasteSeeds } from './radio-taste.ts';
import { artistSeeds, continuationFilter, continuationLabel, continuationSeeds, wantsContinuation } from './continue-radio.ts';

export const useRadio = create(() => ({ active: false, loading: false, error: null as string | null }));
let session: { seen: Set<string>; loading: boolean; retryAt: number; owner: number; cursor: number; abort: AbortController; artist?: string; anchor?: Seed } | null = null;
let startRequest = 0, seedCursor = 0;
const SEEN_LIMIT = 2000;
let startAbort: AbortController | null = null, startIntent = 0;
const library = () => [...useApp.getState().tracks.values()];
const tuning = () => useApp.getState().settings?.wave ?? { mood: 'normal' as const, diversity: 'balanced' as const, mode: 'normal' as const };
async function candidates(ids: string[], signal: AbortSignal): Promise<PublicTrack[]> {
  const results = await Promise.allSettled([...new Set(ids)].slice(0, 3).map(id => api.publicRadio(id, signal)));
  signal.throwIfAborted();
  return results.flatMap(r => r.status === 'fulfilled' ? r.value.items : []);
}
async function resolveSeed(seed: { title: string; artist: string }, signal: AbortSignal) {
  return (await api.publicSearch('ytmusic', `${seed.artist} ${seed.title}`.trim(), signal)).items.find(t => t.playable);
}

/** Resolve only matching catalog entries. A search result's rank alone is not an identity. */
async function yandexRadio(seed: Seed, relevant: () => boolean, keepCurrent = false, catalogId?: string): Promise<boolean> {
  if (!useApp.getState().providers?.some(p => p.id === 'yandex' && p.status === 'connected')) return false;
  const kind = seed.title ? 'track' : 'artist';
  let id = catalogId?.split(':')[0];
  if (!id) {
    const result = await api.catalogSearch([seed.artist, seed.title].join(' ').trim(), kind).catch(() => null);
    if (!relevant()) return true;
    if (!result) return false;
    const artist = normalizeMusic(seed.artist);
    id = kind === 'artist' ? result.artists.find(a => normalizeMusic(a.name) === artist)?.id
      : result.tracks.find(t => normalizeMusic(t.title) === normalizeMusic(seed.title) &&
        (normalizeMusic(t.artist) === artist || artistsOf(t.artist)[0] === artistsOf(seed.artist)[0]))?.externalId.split(':')[0];
  }
  if (!id || !/^\d{1,24}$/.test(id)) return false;
  await controller.startWave('yandex', { seed: kind + ':' + id, keepCurrent,
    label: seed.title ? 'Похожее на «' + seed.title + '»' : 'В стиле: ' + seed.artist });
  return true;
}

/** Reset must not resume a suspended artist/track queue from the same provider. */
export async function resetRadio(kind: 'online' | 'yandex'): Promise<void> {
  ++buttonRequest;
  ++startRequest;
  startAbort?.abort();
  useRadio.setState({ loading: false, error: null });
  if (controller.autonomousRadio) {
    try { await controller.startDesktopStation({ kind }); }
    catch (error) { useApp.getState().toast((error as Error).message, 'error'); }
  } else if (kind === 'online') await startRadio();
  else await controller.startWave('yandex');
}

/** Multi-seed service candidates, filtered/ranked locally with current reactions on every refill. */
export async function startRadio(seed?: { title: string; artist: string }): Promise<void> {
  if (seed && useApp.getState().providers?.some(p => p.id === 'yandex' && p.status === 'connected')) {
    const request = ++startRequest, intent = controller.intentVersion;
    const relevant = () => request === startRequest && controller.intentVersion === intent;
    try {
      await controller.unlockAudio();
      if (!relevant() || await yandexRadio(seed, relevant)) return;
    } catch (e) { useApp.getState().toast((e as Error).message, 'error'); return; }
  }
  if (controller.autonomousRadio) {
    const request = ++startRequest;
    useRadio.setState({ loading: true, error: null });
    try { await controller.startDesktopStation({ kind: 'online', ...(seed ? { seed, anchor: 'seed' as const } : { resume: true }) }, seed ? { type: 'online-radio', label: 'Похожее на «' + seed.title + '»' } : undefined); }
    catch (e) { if (request === startRequest) { const error = (e as Error).message; useRadio.setState({ error }); useApp.getState().toast(error, 'error'); } }
    finally { if (request === startRequest) useRadio.setState({ loading: false }); }
    return;
  }
  const request = ++startRequest, intent = controller.intentVersion;
  startAbort?.abort(); session?.abort.abort();
  const abort = new AbortController(); startAbort = abort; startIntent = intent;
  session = null; useRadio.setState({ active: false, loading: true, error: null });
  try {
    // Unlock during the launch gesture, before recommendation network requests.
    await controller.unlockAudio();
    if (request !== startRequest || intent !== controller.intentVersion) return;
    const history = await api.history(200).catch(() => ({ items: [] }));
    if (request !== startRequest || intent !== controller.intentVersion) return;
    const seeds = seed ? [] : tasteSeeds(library(), seedCursor++ + (history.items[0]?.id ?? 0));
    const primary = seed ?? seeds.shift();
    if (!primary) throw new Error('Поставьте лайк или запустите радио по найденному треку — так появится основа для подбора.');
    const resolved = await Promise.allSettled([primary, ...seeds.slice(0, 2)].map(seed => resolveSeed(seed, abort.signal)));
    if (request !== startRequest || intent !== controller.intentVersion) return;
    const found = resolved.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : []);
    // A personal station can use another liked seed when one search fails.
    // An explicit "radio by this track" must still resolve that requested track.
    const first = seed ? resolved[0].status === 'fulfilled' ? resolved[0].value : undefined : found[0];
    if (!first) throw new Error('Не нашли начальную песню для радио. Попробуйте другую.');
    const pool = await candidates(found.map(t => t.externalId), abort.signal);
    if (request !== startRequest || intent !== controller.intentVersion) return;
    const seen = new Set<string>();
    for (const play of history.items) {
      const track = useApp.getState().tracks.get(play.trackId);
      if (track && Date.now() - play.startedAt < 2 * 3600000) seen.add(radioIdentity(track));
    }
    // The explicit seed may be played again deliberately; subsequent picks respect recency.
    let playlist: PublicTrack[];
    if (seed) {
      if (!rankRadio([first], library(), new Set(), [], tuning(), primary, Infinity).length) throw new Error('Эта песня отмечена дизлайком. Выберите другую основу радио.');
      seen.add(radioIdentity(first)); seen.add(`${first.audioProvider}:${first.externalId}`);
      playlist = [first, ...rankRadio([...found.slice(1), ...pool], library(), seen, [first.artist], tuning(), primary)];
    } else {
      // Liked seeds describe taste; they must not become the same compulsory opening songs.
      for (const track of found) { seen.add(radioIdentity(track)); seen.add(`${track.audioProvider}:${track.externalId}`); }
      const offset = Math.floor(Math.random() * pool.length);
      playlist = rankRadio([...pool.slice(offset), ...pool.slice(0, offset)], library(), seen, [], tuning(), primary);
    }
    if (!playlist.length) throw new Error('Пока нет свежих рекомендаций. Попробуйте радио по другому треку.');
    // play() changes transport intent itself; only pending recommendation requests need cancelling.
    if (startAbort === abort) startAbort = null;
    await publicPlayer.play(playlist.map(asCatalog), 0, { type: 'online-radio', label: seed ? 'Похожее на «' + seed.title + '»' : 'Онлайн-радио · Моя волна' });
    if (request !== startRequest || publicPlayer.sessionVersion === null) return;
    session = { seen, loading: false, retryAt: 0, owner: publicPlayer.sessionVersion, cursor: 0, abort, anchor: seed };
    useRadio.setState({ active: true });
  } catch (e) {
    if (request === startRequest && intent === controller.intentVersion) {
      const error = (e as Error).message; useRadio.setState({ error }); useApp.getState().toast(error, 'error');
    }
  } finally { if (request === startRequest) useRadio.setState({ loading: false }); }
}

controller.subscribe(() => {
  const s = session;
  if (!s && useRadio.getState().loading && controller.intentVersion !== startIntent) startAbort?.abort();
  if (!s) { restoreStation(); return; }
  if (controller.state.context?.type !== 'online-radio' || publicPlayer.sessionVersion !== s.owner || publicPlayer.remaining < 0) {
    s.abort.abort(); session = null; useRadio.setState({ active: false }); return;
  }
  if (s.loading || Date.now() < s.retryAt || publicPlayer.remaining >= 10) return;
  const items = publicPlayer.sessionItems, last = items.at(-1);
  if (!last) return;
  s.loading = true;
  void (async () => {
    const seeds = s.anchor ? [s.anchor] : s.artist ? artistSeeds(s.artist, library()) : tasteSeeds(library(), s.cursor++);
    const extra = seeds[0] ? await resolveSeed(seeds[0], s.abort.signal).catch(() => undefined) : undefined;
    const ids = extra ? [extra.externalId] : [];
    if (!s.anchor && !s.artist) ids.unshift(last.externalId);
    const pool = await candidates(ids, s.abort.signal);
    if (session !== s || publicPlayer.sessionVersion !== s.owner) return;
    const more = rankRadio(pool, library(), s.seen, items.slice(-5).map(t => t.artist), { ...tuning(), artist: s.artist }, last);
    // Repeats are blocked over recent history only; a Set iterates oldest first.
    for (const old of s.seen) { if (s.seen.size <= SEEN_LIMIT) break; s.seen.delete(old); }
    if (!more.length) s.retryAt = Date.now() + 30_000;
    if (!publicPlayer.extend(more.map(asCatalog), s.owner)) { session = null; useRadio.setState({ active: false }); }
  })().catch(() => { s.retryAt = Date.now() + 30_000; }).finally(() => { s.loading = false; });
});

type Seed = { title: string; artist: string };
type Station = { ranked: PublicTrack[]; seen: Set<string> };
const libraryTrack = (id: string) => useApp.getState().tracks.get(id);

/** One recommendation engine for the queue end, the way back online and the "similar"/"artist" stations:
 * songs related to up to two seeds, minus this session's songs and turned-down artists. Metadata only;
 * null when the listener moved on meanwhile. */
async function station(seeds: Seed[], queue: QueueEntry[], anchor: Seed, signal: AbortSignal, relevant: () => boolean, artist?: string): Promise<Station | null> {
  const { seen, allow } = continuationFilter(queue, libraryTrack, library());
  for (const seed of seeds) seen.add(radioIdentity(seed));
  const resolved = await Promise.allSettled(seeds.slice(0, 2).map((seed) => resolveSeed(seed, signal)));
  if (!relevant()) return null;
  const found = resolved.flatMap((r) => r.status === 'fulfilled' && r.value ? [r.value] : []);
  for (const t of found) seen.add(`${t.audioProvider}:${t.externalId}`);
  const pool = await candidates(found.map((t) => t.externalId), signal);
  if (!relevant()) return null;
  const recent = queue.slice(-5).map((e) => libraryTrack(e.trackId)?.artist ?? '');
  // 'mix' scores tempo and key against the anchor wherever a candidate is already analysed.
  return { ranked: rankRadio(pool.filter(allow), library(), seen, recent, { ...tuning(), mode: 'mix', artist }, anchor), seen };
}

function followStation(found: Station, items: PublicTrack[], abort: AbortController, artist?: string, seed?: Seed): void {
  const stationSeed = seed ? { title: seed.title, artist: seed.artist } : artist ? { title: '', artist } : undefined;
  if (controller.autonomousRadio) {
    void controller.configureDesktopStation({ kind: 'online', ...(stationSeed ? { seed: stationSeed, anchor: 'seed' } : {}) });
    return;
  }
  session?.abort.abort();
  session = { seen: found.seen, loading: false, retryAt: 0, owner: publicPlayer.follow(items.map(asCatalog)), cursor: 0, abort, artist, anchor: artist ? undefined : seed };
  useRadio.setState({ active: true, error: null });
}

/**
 * Stations continue themselves through the page's session, and a reload drops that session while the queue
 * is restored: the restored tail then plays out and stops. Rebuild the session from the queue near its end,
 * so an artist station keeps feeding the queue after the app was reopened.
 */
let restoring = false, restoreRetryAt = 0;
function restoreStation(): void {
  if (controller.autonomousRadio || session || restoring || useRadio.getState().loading || Date.now() < restoreRetryAt) return;
  const state = controller.state;
  if (state.context?.type !== 'online-radio' || state.index < 0 || state.queue.length - state.index - 1 > 4) return;
  const current = libraryTrack(state.queue[state.index]?.trackId ?? '');
  if (!current) return;
  const label = state.context.label ?? '';
  const artist = label.startsWith('Радио: ') ? label.slice('Радио: '.length).trim() : current.artist;
  const songs = state.queue.slice(Math.max(0, state.index - 4), state.index + 1).flatMap((entry) => {
    const t = libraryTrack(entry.trackId);
    return t ? [{ title: t.title, artist: t.artist }] : [];
  });
  const intent = controller.intentVersion;
  const abort = new AbortController();
  const relevant = () => controller.intentVersion === intent && controller.state.context?.type === 'online-radio' && !session;
  restoring = true;
  void (async () => {
    const found = await station(artistSeeds(artist, library(), songs), state.queue, { title: current.title, artist: current.artist }, abort.signal, relevant, artist);
    if (!found?.ranked.length || !relevant()) return;
    followStation(found, found.ranked, abort, artist, { title: current.title, artist: current.artist });
  })().catch(() => { restoreRetryAt = Date.now() + 30_000; }).finally(() => { restoring = false; });
}

/** The station takes over from the next song, its first song already prepared: the playing one is not cut
 * and the next transition never waits for a download. */
async function takeOver(context: PlayContext, found: Station, abort: AbortController, relevant: () => boolean, seed?: Seed): Promise<boolean> {
  const first = await publicPlayer.ensure(asCatalog(found.ranked[0]));
  if (!relevant()) return false;
  controller.continueAs(context, [first], 'context', true);
  followStation(found, found.ranked.slice(1), abort, undefined, seed);
  return true;
}

let continuedEntry: string | null = null;
const continueEnabled = () => useApp.getState().settings?.wave.continueRadio !== false;
/** Network is checked again no more often than this while the queue-end radio plays the local wave. */
export const RETRY_ONLINE_MS = 30_000;
let offline: { context: PlayContext; label: string; lastTry: number; busy: boolean } | null = null;

/** The finite queue ends: an online station after the songs just heard, the local wave when offline.
 * Only candidate metadata is fetched here; the station downloads at most two songs ahead. */
export async function continueQueue(entryId: string): Promise<void> {
  const p = controller.state, version = controller.queueVersion;
  const seeds = continuationSeeds(p.queue, p.index, controller.heard, libraryTrack);
  if (!seeds.length) return;
  const anchor = seeds.find((t) => t.id === p.queue[p.index]?.trackId) ?? seeds[0];
  const label = continuationLabel(p.context, anchor);
  // A new queue, a song added at the end, repeat or the switch turned off: the listener decided otherwise.
  const relevant = () => controller.queueVersion === version && controller.state.repeat === 'off' && continueEnabled() &&
    controller.state.queue.at(-1)?.entryId === entryId;
  const abort = new AbortController();
  let continued = false;
  controller.holdQueueEnd(label);
  try {
    const found = await station(seeds, p.queue, anchor, abort.signal, relevant).catch(() => undefined /* offline: the local wave below */);
    if (!relevant()) return;
    if (found?.ranked.length) {
      controller.continueAs({ type: 'online-radio', label });
      followStation(found, found.ranked, abort, undefined, { title: anchor.title, artist: anchor.artist });
      continued = true;
      return;
    }
    const { picks } = await api.waveNext({ currentId: p.queue[p.index]?.trackId ?? null, session: controller.state.queue.map((e) => e.trackId), count: 2 });
    if (!relevant() || !picks.length) return;
    const context: PlayContext = { type: 'wave', label: 'Моя волна' };
    controller.continueAs(context, picks.map((pick) => pick.id), 'wave');
    offline = { context, label, lastTry: Date.now(), busy: false };
    continued = true;
  } catch { /* nothing to continue with */ } finally {
    if (!continued) {
      abort.abort();
      if (controller.state.continuation === label) controller.holdQueueEnd(null);
      if (relevant()) useApp.getState().toast('Похожая музыка не нашлась: очередь закончится на этом треке', 'info');
    }
  }
}

/** The queue-end radio fell back to the local wave: once the network is back, the online station
 * takes over again from the next song. */
export async function returnOnline(): Promise<void> {
  const o = offline;
  if (!o || o.busy) return;
  if (controller.state.context !== o.context) { offline = null; return; }
  if (globalThis.navigator?.onLine === false || Date.now() - o.lastTry < RETRY_ONLINE_MS) return;
  o.busy = true; o.lastTry = Date.now();
  const abort = new AbortController();
  const relevant = () => offline === o && controller.state.context === o.context;
  let back = false;
  try {
    const p = controller.state;
    const seeds = continuationSeeds(p.queue, p.index, controller.heard, libraryTrack);
    if (!seeds.length) return;
    const anchor = seeds.find((t) => t.id === p.queue[p.index]?.trackId) ?? seeds[0];
    const found = await station(seeds, p.queue, anchor, abort.signal, relevant);
    if (!found?.ranked.length || !relevant()) return;
    back = await takeOver({ type: 'online-radio', label: o.label }, found, abort, relevant, { title: anchor.title, artist: anchor.artist });
    if (back) offline = null;
  } catch { /* still offline: the next try in RETRY_ONLINE_MS */ } finally {
    o.busy = false;
    if (!back) abort.abort();
  }
}

/** The online radio fell back to the device's wave for lack of network (offline-wave.ts): from now on the
 * station takes over again from the next song as soon as it can be reached. */
export function resumeStationOnline(label: string): void {
  const context = controller.state.context;
  if (!context) return;
  offline = { context, label, lastTry: 0, busy: false };
  void returnOnline();
}

if (typeof window !== 'undefined') window.addEventListener('online', () => void returnOnline());
useApp.subscribe((s, prev) => { if (s.serverOnline && !prev.serverOnline) void returnOnline(); });

controller.subscribe(() => {
  if (offline) void returnOnline();
  const p = controller.state, entry = p.queue[p.index];
  if (!entry || entry.entryId === continuedEntry || !wantsContinuation(p, continueEnabled())) return;
  continuedEntry = entry.entryId;
  void continueQueue(entry.entryId);
});

let buttonRequest = 0;
async function buttonStation(run: (request: number, abort: AbortController) => Promise<void>): Promise<void> {
  const request = ++buttonRequest, abort = new AbortController();
  useRadio.setState({ loading: true, error: null });
  try { await run(request, abort); }
  catch (e) {
    abort.abort();
    if (request === buttonRequest) { const error = (e as Error).message; useRadio.setState({ error }); useApp.getState().toast(error, 'error'); }
  } finally { if (request === buttonRequest) useRadio.setState({ loading: false }); }
}

/** "Similar to this song": the playing song stays and the station follows it; any other song starts first. */
export function startSimilar(t: Track): Promise<void> {
  return buttonStation(async (request, abort) => {
    if (t.reaction < 0) throw new Error('Эта песня отмечена дизлайком. Выберите другую основу радио.');
    const context: PlayContext = { type: 'online-radio', label: `Похожее на «${t.title}»` };
    if (controller.currentEntry?.trackId !== t.id) await controller.playTracks([t.id], 0, context);
    const version = controller.queueVersion, entryId = controller.currentEntry?.entryId;
    const relevant = () => request === buttonRequest && controller.queueVersion === version && controller.currentEntry?.entryId === entryId;
    const keepCurrent = controller.currentEntry?.trackId !== t.id;
    if (await yandexRadio(t, relevant, keepCurrent, t.provider === 'yandex' ? t.sourceExternalId ?? undefined : undefined)) return;
    const found = await station([t], controller.state.queue, t, abort.signal, relevant);
    if (!found) return abort.abort();
    if (!found.ranked.length) throw new Error('Не нашли похожих песен. Попробуйте позже или другой трек.');
    if (!await takeOver(context, found, abort, relevant, t)) abort.abort();
  });
}

/** Radio by an artist: seeds from their songs in the library (liked first), or the catalog's popular ones. */
export function startArtistRadio(artist: string, songs: Seed[] = [], catalogId?: string): Promise<void> {

  return buttonStation(async (request, abort) => {
    await controller.unlockAudio();
    const intent = controller.intentVersion;
    const relevant = () => request === buttonRequest && controller.intentVersion === intent;
    if (await yandexRadio({ title: '', artist }, relevant, false, catalogId)) return;
    const seeds = artistSeeds(artist, library(), songs);
    if (controller.autonomousRadio) return controller.startDesktopStation({ kind: 'online', seed: seeds[0], anchor: 'seed' }, { type: 'online-radio', label: 'Радио: ' + artist });
    const found = await station(seeds, [], seeds[0], abort.signal, relevant, artist);
    if (!found) return abort.abort();
    if (!found.ranked.length) throw new Error(`Не нашли музыку для радио «${artist}». Попробуйте позже.`);
    await publicPlayer.play(found.ranked.map(asCatalog), 0, { type: 'online-radio', label: `Радио: ${artist}` });
    if (request !== buttonRequest || publicPlayer.sessionVersion === null) return abort.abort();
    session?.abort.abort();
    session = { seen: found.seen, loading: false, retryAt: 0, owner: publicPlayer.sessionVersion, cursor: 0, abort, artist };
    useRadio.setState({ active: true });
  });
}

