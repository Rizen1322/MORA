import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { CHUNK_FRAMES, DEFAULT_AUTOMIX_SETTINGS, fallbackWithoutVocalStems, planToArmed, planTransition, preampFor, sanitizeTone, skipPlanFrom, type MixerEvent, type TransitionPlan } from '@automix/core';
import type { NativeMixSettings, NativeMixState, NativeMixTrack, NativeQueueEntry, NativeSourceConfig, NativeRadioConfig, NativeRecoverySnapshot } from '../../web/src/lib/native-mix.ts';
import { PreparationBudget } from './preparation-budget.ts';
import { NativeListening } from './native-listening.ts';

interface Audio {
  process: unknown;
  start(device?: string, hires?: boolean): Promise<{ sampleRate: number; queueFrames: number }>;
  command(value: object): Promise<void>;
  feedFile(value: object): Promise<void>;
  stop(): Promise<void>;
}
interface Source {
  sourceId: string; path: string; finalPath: string; partPath: string; format: 'f32le' | 's16h';
  totalFrames: number; availableFrames: number; complete: boolean;
  gainDb?: number;
  track: { trackId: string; title: string; artist: string; album?: string; duration: number; coverUrl: string; mixingAllowed: boolean; binding?: boolean };
}
// Keep an unread block beyond the estimate so Rust requests more until the decoder confirms EOF.
const sourceFrames = (source: Source) => Math.max(1, source.totalFrames, source.complete ? 0 : source.availableFrames + CHUNK_FRAMES);
// Refresh before the PCM cache's 30-second grace window for entries outside its focus.
const PCM_SOURCE_REFRESH_MS = 15_000;
interface Item extends NativeMixTrack, NativeQueueEntry {
  entryId: string; trackId: string; index: number; deck: number; token: string;
  source: Source; abort: AbortController; feeds: Map<number, Promise<void>>; plan?: TransitionPlan; position: number;
  sourceCheckedAt: number;
  primedChunks?: number;
  sentPlans: Map<string, TransitionPlan>;
  manualRequested?: boolean;
}
export interface DesktopPlaybackSnapshot {
  trackId: string | null;
  title: string;
  artist: string;
  album: string;
  coverUrl: string;
  duration: number;
  position: number;
  speed: number;
  playing: boolean;
  active: boolean;
  paused?: boolean;
  starved?: boolean;
  volume: number;
  muted: boolean;
  repeat: 'off' | 'all' | 'one';
  activeDjStyle: string | null;
  transition: {
    active: boolean;
    progress: number;
    method?: string;
    styleId?: string;
    styleName?: string;
    toTrackId?: string;
    toTitle?: string;
    toArtist?: string;
    outgoing?: {
      trackId: string;
      title: string;
      artist: string;
      album: string;
      coverUrl: string;
      duration: number;
      position: number;
    };
  } | null;
}
interface Options {
  backend(): { origin: string; accessToken: string; pcmToken: string };
  ready(sampleRate: number): void;
  track(value: { token: string; title: string; artist: string; album?: string; coverUrl?: string }): void;
  snapshot?(value: DesktopPlaybackSnapshot): void;
  fetch?: typeof fetch;
}

interface StationBatch {
  entries: NativeQueueEntry[];
  context: NativeRecoverySnapshot['context'];
  yandexSessionId?: string;
}

/** Main-process producer: the window sends queue edits, Rust confirms what is actually audible. */
export class DesktopPlayback {
  private generation = 0;
  private manifestRevision = 0;
  private abort = new AbortController();
  private sequence = 0;
  private sampleRate = 48000;
  private current: Item | null = null;
  private incoming: Item | null = null;
  private history: NativeQueueEntry[] = [];
  private slots: (Item | null)[] = [null, null];
  private future: NativeQueueEntry[] = [];
  private loop: NativeQueueEntry[] = [];
  private manifest: NativeQueueEntry[] | null = null;
  private cachedQueue?: { entries: NativeQueueEntry[]; revision: string };
  private preparing: Promise<void> | null = null;
  private pendingLoad?: { relevant: () => boolean; abort: AbortController };
  private pendingMix?: AbortController;
  private pendingNextSettings?: AbortController;
  private tick: Extract<MixerEvent, { type: 'tick' }> | null = null;
  private paused = false;
  private failed = false;
  private ended = false;
  private starting = false;
  private waiting = false;
  private error: string | undefined;
  private failureStreak = 0;
  private values: NativeMixSettings = {};
  private device = '';
  private hires = false;
  private retireUntil = [0, 0];
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private confirmations = new Map<string, () => void>();
  private commandTail: Promise<unknown> = Promise.resolve();
  // Previous reloads a deck inside the same queue. Only a new source or Stop invalidates queued navigation.
  private queueSession = 0;
  private lastTransition?: NativeMixState['lastTransition'];
  private budget = new PreparationBudget();
  private station: NativeRadioConfig | null = null;
  private suspendedStations = new Map<NativeRadioConfig['kind'], NativeRecoverySnapshot>();
  private context: NativeRecoverySnapshot['context'];
  private stationRevision = 0;
  private stationAbort = new AbortController();
  /** Starts still choosing their first track: their station is newer than anything the page can sync. */
  private stationStarts = 0;
  private stationRefill: Promise<void> | null = null;
  private stationAdvanceToken: string | null = null;
  private stationRetryAt = 0;
  private stationOfflineUntil = 0;
  private offlineSkipping = false;
  private stationSkipped = new Set<string>();
  private dislikes = new Set<string>();
  private manualDislikedEntryId: string | null = null;
  private resumeAfterDislike = false;
  private listening: NativeListening;

  constructor(private audio: Audio, private options: Options) {
    this.listening = new NativeListening((method, url, body) => this.request(url, body, new AbortController().signal, method));
  }

  private async request<T>(url: string, body?: object, signal = this.abort.signal, method = body ? 'POST' : 'GET'): Promise<T> {
    const backend = this.options.backend();
    const response = await (this.options.fetch ?? fetch)(new URL(url, backend.origin), {
      method, headers: { 'X-Access-Token': backend.accessToken,
        'X-Mora-Desktop-Token': backend.pcmToken, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    });
    if (!response.ok) {
      const value = await response.json().catch(() => ({})) as { error?: string };
      throw Object.assign(Error(value.error || `Не удалось подготовить музыку (${response.status})`), { statusCode: response.status });
    }
    return response.json() as Promise<T>;
  }

  private async requestFor<T>(item: Item, url: string, body?: object, cancel?: AbortSignal): Promise<T | null> {
    const signals = [this.abort.signal, item.abort.signal];
    if (cancel) signals.push(cancel);
    const signal = AbortSignal.any(signals);
    try {
      const result = await this.request<T>(url, body, signal);
      return signal.aborted ? null : result;
    } catch (error) {
      // Removing the target cancels the command. A genuine failure can still use the skip fallback.
      if (signal.aborted) return null;
      throw error;
    }
  }

  private async requestManualPlan(item: Item, body: object): Promise<TransitionPlan | null> {
    const abort = this.pendingMix = new AbortController();
    try {
      const result = await this.requestFor<{ plan: TransitionPlan }>(item, '/api/automix/mix-now', body, abort.signal);
      return result?.plan ?? null;
    } finally { this.pendingMix = undefined; }
  }

  private valid(entry: NativeQueueEntry): void {
    if (!entry || typeof entry.trackId !== 'string' || !entry.trackId || entry.trackId.length > 256 ||
      typeof entry.entryId !== 'string' || !entry.entryId || entry.entryId.length > 256) throw Error('Некорректный трек очереди');
  }
  private queueEntry(entry: NativeQueueEntry): NativeQueueEntry {
    const { trackId, entryId, origin, sourcePlaylistId, playlistEntryId, yandexId, yandexSessionId, yandexBatchId, transitionContext, albumFrom, fromEntryId, styleOverride } = entry;
    return { trackId, entryId, origin, sourcePlaylistId, playlistEntryId, yandexId, yandexSessionId, yandexBatchId, transitionContext, albumFrom, fromEntryId, ...(styleOverride ? { styleOverride } : {}) };
  }
  private queue() {
    return this.cachedQueue ??= {
      entries: (!this.station && this.manifest ? this.manifest : [...this.history, ...this.future]).map(e => this.queueEntry(e)),
      revision: randomUUID(),
    };
  }
  private source(entry: NativeQueueEntry, role: string, start = 0, frames = CHUNK_FRAMES, signal = this.abort.signal, sourceId?: string) {
    return this.request<Source>('/internal/desktop/pcm-source', { trackId: entry.trackId, sampleRate: this.sampleRate, role, start, frames, sourceId }, signal);
  }

  private rememberStation(): void {
    if (!this.station || !this.current || this.starting || this.failed) return;
    const snapshot = this.recoverySnapshot();
    if (!snapshot) return;
    const atEnd = this.ended || snapshot.position >= this.current.totalFrames / this.sampleRate - 0.1;
    const index = snapshot.queue.findIndex((entry, i) => i >= snapshot.index + Number(atEnd) && !this.dislikes.has(entry.trackId));
    if (index < 0) {
      this.suspendedStations.delete(this.station.kind);
      return;
    }
    this.suspendedStations.set(this.station.kind, {
      ...snapshot, index, position: index === snapshot.index ? snapshot.position : 0,
    });
  }

  private resetStation(): void {
    this.stationRevision++; this.stationAbort.abort(); this.stationAbort = new AbortController();
    this.station = null; this.stationRetryAt = 0; this.stationOfflineUntil = 0;
    this.stationRefill = null; this.stationAdvanceToken = null;
    this.cachedQueue = undefined;
    this.stationSkipped.clear();
  }
  /** Persisted reactions come from the backend, even while the page is suspended. */
  applyDislikes(trackIds: string[]): Promise<void> {
    const cur = this.current;
    const newlyDislikedCurrent = !!cur && !this.dislikes.has(cur.trackId) && trackIds.includes(cur.trackId);
    if (newlyDislikedCurrent) this.manualDislikedEntryId = null;
    const currentBlocked = !!cur && trackIds.includes(cur.trackId) && this.manualDislikedEntryId !== cur.entryId;
    if (trackIds.length === this.dislikes.size && trackIds.every(id => this.dislikes.has(id)) && !currentBlocked) return Promise.resolve();
    this.dislikes = new Set(trackIds);
    this.manifestRevision++;
    const work = this.commandTail.then(async () => {
      const allowed = (entry: NativeQueueEntry) => !this.dislikes.has(entry.trackId);
      const allowedCurrent = (entry: { entryId: string; trackId: string }) => !this.dislikes.has(entry.trackId) || this.manualDislikedEntryId === entry.entryId;
      this.future = this.future.filter(allowed); this.loop = this.loop.filter(allowed);
      if (this.manifest) this.manifest = this.manifest.filter((e, i) => i <= (this.current?.index ?? -1) || allowed(e));
      this.cachedQueue = undefined;
      this.manifestRevision++;
      if (this.incoming && this.incoming !== this.current && !allowed(this.incoming)) {
        const incoming = this.incoming;
        if (this.tick?.transition?.active && this.current) await this.audio.command({ cmd: 'start', deck: this.current.deck, token: this.current.token, frame: Math.round(this.position() * this.sampleRate) });
        else await this.audio.command({ cmd: 'disarm' });
        if (incoming !== this.current) incoming.abort.abort();
        if (this.incoming === incoming) this.incoming = null;
      }
      if (this.current && !allowedCurrent(this.current)) {
        // A dislike is an explicit cut, regardless of the musical Next setting.
        if (this.incoming === this.current) {
          await this.audio.command({ cmd: 'start', deck: this.current.deck, token: this.current.token, frame: Math.round(this.position() * this.sampleRate) });
          this.incoming = null;
        }
        this.resumeAfterDislike ||= !this.paused;
        if (!this.incoming && this.audio.process) await this.audio.command({ cmd: 'pause', paused: this.paused = true });
        if (!this.incoming) { await this.refillStation(); await this.prepare(); }
        if (this.current && !allowedCurrent(this.current) && this.incoming && allowed(this.incoming)) {
          await this.advance(true);
          if (this.resumeAfterDislike) await this.audio.command({ cmd: 'pause', paused: this.paused = false });
          this.resumeAfterDislike = false;
        }
      }
      await this.refillStation();
      await this.prepare();
      this.focus();
    });
    this.commandTail = work.catch(() => {});
    return work;
  }
  async setStation(station: NativeRadioConfig | null, context?: NativeRecoverySnapshot['context'], queueToken?: string): Promise<NativeMixState> {
    if (station && !['own', 'yandex', 'online'].includes(station.kind)) throw Error('Неизвестный источник волны');
    // A sync describes the station the page knew when it sent it; a start in flight already chose a newer
    // one. Resetting here would abort that start's request and surface the runtime's AbortError to the page.
    if (this.stationStarts || this.starting || (queueToken !== undefined && queueToken !== this.current?.token)) return this.state();
    let next = station;
    if (station && this.station?.kind === station.kind) {
      next = {
        ...this.station,
        ...(station.seed ? { seed: station.seed } : {}),
        ...(station.anchor ? { anchor: station.anchor } : {}),
        ...(station.yandexSeed ? { yandexSeed: station.yandexSeed } : {}),
        ...(station.yandexSessionId !== undefined ? { yandexSessionId: station.yandexSessionId } : {}),
        ...(station.offline !== undefined ? { offline: station.offline } : {}),
      };
      if (station.seed && !station.anchor) delete next.anchor;
    }
    if (JSON.stringify(next) !== JSON.stringify(this.station)) {
      const sameProvider = this.station?.kind === next?.kind;
      const skipped = sameProvider ? new Set(this.stationSkipped) : null;
      const advanceToken = sameProvider ? this.stationAdvanceToken : null;
      this.resetStation(); this.station = next ? { ...next } : null;
      this.stationAdvanceToken = advanceToken;
      if (skipped) this.stationSkipped = skipped;
    }
    if (context) this.context = { ...context };
    void this.refillStation();
    this.advanceOfflineIfStarved();
    return this.state();
  }
  private advanceOfflineIfStarved(): void {
    if (!this.station || (!this.station.offline && Date.now() >= this.stationOfflineUntil) ||
        !this.current || this.starting || this.paused || this.waiting || this.preparing || this.offlineSkipping ||
        !this.incoming || this.incoming === this.current || this.tick?.transition?.active ||
        !this.tick?.decks.find(deck => deck.token === this.current?.token)?.starved) return;
    this.offlineSkipping = true;
    void this.advance(false).catch(error => this.preparationError(error)).finally(() => { this.offlineSkipping = false; });
  }
  private async stationBatch(station: NativeRadioConfig, options: { currentId?: string; exclude: string[]; session?: string[]; count: number }, revision: number): Promise<StationBatch> {
    const signal = this.stationAbort.signal;
    const get = (offline: boolean, deadline = signal) => this.request<StationBatch>(
      '/internal/desktop/station-next', { ...station, ...options, ...(offline ? { offline } : {}) }, deadline);
    if (station.offline || Date.now() < this.stationOfflineUntil) return get(true);
    if (station.kind === 'own') return get(false);
    try {
      return await get(false, AbortSignal.any([signal, AbortSignal.timeout(20000)]));
    } catch (error) {
      if (station.yandexSeed || station.anchor === 'seed' || revision !== this.stationRevision || signal.aborted ||
          (!(error instanceof TypeError) && (error as Error).name !== 'TimeoutError' && (error as { statusCode?: number }).statusCode !== 502)) throw error;
      this.stationOfflineUntil = Date.now() + 60000;
      try { return await get(true); } catch { throw error; }
    }
  }
  async startStation(station: NativeRadioConfig, config: NativeSourceConfig): Promise<NativeMixState> {
    if (!station || !['own', 'yandex', 'online'].includes(station.kind)) throw Error('Неизвестный источник волны');
    const { resume, ...requested } = station;
    station = requested;
    const suspended = resume && this.station?.kind !== station.kind ? this.suspendedStations.get(station.kind) : undefined;
    if (suspended && !this.stationStarts) {
      const index = suspended.queue.findIndex((entry, i) => i >= suspended.index && !this.dislikes.has(entry.trackId));
      if (index >= 0) {
        const restoring = this.restoreSession({
          ...suspended,
          index,
          position: index === suspended.index ? suspended.position : 0,
          queue: suspended.queue.filter((entry, i) => i <= index || !this.dislikes.has(entry.trackId)),
          settings: {
            ...this.values, volume: config.volume, userVolume: config.userVolume, muted: config.muted,
            tone: config.tone, playback: config.playback, preDb: config.preDb,
          },
          station: { ...suspended.station!, offline: station.offline },
        }, !!config.paused, false);
        const generation = this.generation;
        try {
          await restoring;
          if (generation !== this.generation) throw Error('Запуск отменён');
          this.suspendedStations.delete(station.kind);
          return this.state();
        } catch (error) {
          if (generation !== this.generation || ![404, 409, 410].includes((error as { statusCode?: number }).statusCode ?? 0)) throw error;
        }
      }
      this.suspendedStations.delete(station.kind);
    }
    this.rememberStation();
    this.resetStation();
    if (this.starting) {
      this.generation++;
      this.abort.abort();
      this.abort = new AbortController();
      this.starting = false;
    }
    this.stationStarts++;
    try {
      let revision = this.stationRevision;
      const skipped: string[] = [];
      for (let attempt = 0; attempt < 6; attempt++) {
        const result = await this.stationBatch(station, { exclude: skipped, count: 1 }, revision);
        if (revision !== this.stationRevision) throw Error('Запуск отменён');
        const first = result.entries[0];
        if (!first) throw Error('Нет доступных рекомендаций');
        const offlineUntil = this.stationOfflineUntil;
        const started = this.startSource(first, config);
        revision = this.stationRevision;
        this.stationOfflineUntil = offlineUntil;
        try { await started; }
        catch (error) {
          if (revision !== this.stationRevision || ![404, 409, 410, 502].includes((error as { statusCode?: number }).statusCode ?? 0) || attempt === 5) throw error;
          skipped.push(first.trackId);
          continue;
        }
        if (revision !== this.stationRevision || this.current?.entryId !== first.entryId) return this.state();
        this.stationSkipped = new Set(skipped);
        this.station = { ...station, ...(result.yandexSessionId ? { yandexSessionId: result.yandexSessionId } : {}) };
        this.cachedQueue = undefined;
        this.context = result.context;
        void this.refillStation();
        return this.state();
      }
      return this.state();
    } finally { this.stationStarts--; }
  }
  private refillStation(): Promise<void> {
    if (this.stationRefill) return Promise.resolve();
    const request = this.doRefillStation().finally(() => {
      if (this.stationRefill === request) this.stationRefill = null;
    });
    this.stationRefill = request;
    return request;
  }
  private async doRefillStation(): Promise<void> {
    const station = this.station, current = this.current, revision = this.stationRevision;
    const reserve = 2 + this.budget.candidates();
    if (!station || !current || this.starting || this.future.length >= reserve || Date.now() < this.stationRetryAt) return;
    try {
      const recent = this.history.slice(-200);
      const result = await this.stationBatch(station, { currentId: this.future.at(-1)?.trackId ?? current.trackId,
        session: [...recent, ...this.future].slice(-200).map(e => e.trackId),
        exclude: [...new Set([...(station.kind === 'own' ? [current] : recent), ...this.future].map(e => e.trackId).concat([...this.stationSkipped]))],
        count: Math.min(3, reserve - this.future.length) }, revision);
      if (revision !== this.stationRevision || station !== this.station) return;
      const offline = station.offline || Date.now() < this.stationOfflineUntil;
      const have = new Set([...(station.kind === 'own' || offline ? [this.current!] : this.history.slice(-200)), ...this.future].map(e => e.trackId));
      let added = 0;
      for (const entry of result.entries) {
        this.valid(entry);
        if (!have.has(entry.trackId) && !this.dislikes.has(entry.trackId) && !this.stationSkipped.has(entry.trackId)) { this.future.push({ ...entry }); have.add(entry.trackId); added++; }
      }
      if (result.yandexSessionId) station.yandexSessionId = result.yandexSessionId;
      this.context ??= result.context; this.manifestRevision++;
      if (added) this.cachedQueue = undefined;
      if (!added) this.stationRetryAt = Date.now() + 15000;
      void this.prepare().catch(e => this.preparationError(e));
      this.focus();
      if (this.dislikes.has(this.current?.trackId ?? '')) void this.applyDislikes([...this.dislikes]).catch(e => this.preparationError(e));
    } catch {
      if (revision === this.stationRevision) this.stationRetryAt = Date.now() + 15000;
    }
  }
  recoverySnapshot(): (NativeRecoverySnapshot & { queueRevision: string }) | null {
    if (!this.current) return null;
    const { entries: queue, revision: queueRevision } = this.queue();
    const index = this.current.index;
    const station = this.station ? { ...this.station, offline: undefined } : undefined;
    return { queue, queueRevision, index: queue[index]?.entryId === this.current.entryId ? index : Math.max(0, queue.findIndex(e => e.entryId === this.current!.entryId)),
      position: this.position(), settings: this.values,
      device: this.device, loop: this.loop, ...(station ? { station } : {}), ...(this.context ? { context: this.context } : {}) };
  }
  checkpointSnapshot() {
    // Keep the previous durable session while the replacement source is unresolved.
    return this.starting || (this.stationStarts && this.current) ? undefined : this.recoverySnapshot();
  }

  async restoreRecovery(snapshot: NativeRecoverySnapshot): Promise<void> {
    const next = snapshot.queue.findIndex((e, i) => i >= snapshot.index && !this.dislikes.has(e.trackId));
    if (next < 0) throw Error('В сохранённой очереди остались только треки с дизлайком');
    snapshot = { ...snapshot, queue: snapshot.queue.filter((e, i) => i < next || !this.dislikes.has(e.trackId)), index: next,
      position: next === snapshot.index ? snapshot.position : 0, loop: snapshot.loop?.filter(e => !this.dislikes.has(e.trackId)) };
    await this.setDevice(snapshot.device);
    // Restore the queue and position, but never resume playback just because MORA
    // was closed while music was playing. The listener presses Play explicitly.
    await this.restoreSession(snapshot, true, false);
  }

  private async restoreSession(snapshot: NativeRecoverySnapshot, paused: boolean, allowDisliked: boolean): Promise<void> {
    await this.startSource(snapshot.queue[snapshot.index], { ...snapshot.settings, sampleRate: this.sampleRate,
      position: snapshot.position, paused, allowDisliked });
    if (!this.current) return;
    this.current.index = snapshot.index;
    this.history = snapshot.queue.slice(0, snapshot.index + 1);
    this.manifest = snapshot.queue;
    this.future = snapshot.queue.slice(snapshot.index + 1);
    this.cachedQueue = undefined;
    this.loop = snapshot.loop ?? []; this.context = snapshot.context;
    const type = snapshot.context?.type;
    await this.setStation(snapshot.station ?? (type === 'online-radio' ? { kind: 'online' } : type === 'wave' ? { kind: 'own' }
      : type === 'yandex-wave' ? { kind: 'yandex', yandexSessionId: snapshot.queue[snapshot.index].yandexSessionId } : null), snapshot.context);
    void this.prepare().catch(e => this.preparationError(e));
  }

  startSource(entry: NativeQueueEntry, config: NativeSourceConfig): Promise<NativeMixState> {
    return this.startEntry(entry, config, false);
  }

  private async startEntry(entry: NativeQueueEntry, config: NativeSourceConfig, fromHistory: boolean): Promise<NativeMixState> {
    this.valid(entry);
    const allowDisliked = config.allowDisliked === true;
    if (!allowDisliked && this.dislikes.has(entry.trackId)) throw Error('Эта песня отмечена дизлайком');
    if (!config || !Number.isFinite(config.position) || config.position < 0) throw Error('Некорректная позиция');
    if (!fromHistory) this.queueSession++;
    this.rememberStation();
    this.resetStation(); this.context = undefined; this.manifest = null;
    const generation = ++this.generation;
    this.abort.abort(); this.abort = new AbortController();
    this.manifestRevision++; clearTimeout(this.refreshTimer);
    this.future = []; this.loop = []; this.ended = false; this.failed = false; this.error = undefined; this.failureStreak = 0;
    this.starting = true; this.paused = !!config.paused; this.resumeAfterDislike = false;
    const { volume, userVolume, muted, tone, playback } = config;
    this.values = {
      ...this.values,
      ...(volume === undefined ? {} : { volume }),
      ...(userVolume === undefined ? {} : { userVolume }),
      ...(muted === undefined ? {} : { muted }),
      ...(tone === undefined ? {} : { tone }),
      ...(playback === undefined ? {} : { playback }),
    };
    try {
      if (!this.audio.process) {
        const ready = await this.audio.start(this.device, this.hires);
        if (generation !== this.generation) throw Error('Запуск отменён');
        this.sampleRate = ready.sampleRate; this.options.ready(this.sampleRate);
      }
      const deck = this.current ? 1 - this.current.deck : 0;
      const item = await this.load(entry, 0, deck, generation, { gainDb: config.gainDb, position: config.position, bufferSeconds: 1.5 });
      if (generation !== this.generation) throw Error('Запуск отменён');
      await this.settings(this.values);
      if (generation !== this.generation) throw Error('Запуск отменён');
      if (!allowDisliked && this.dislikes.has(item.trackId)) throw Error('Эта песня отмечена дизлайком');
      const confirmed = this.confirm(item.token);
      void confirmed.catch(() => {});
      await this.audio.command({ cmd: 'start', deck, token: item.token, paused: this.paused,
        frame: Math.min(item.totalFrames - 1, Math.round(config.position * this.sampleRate)) });
      await confirmed;
      if (generation !== this.generation) throw Error('Запуск отменён');
      this.manualDislikedEntryId = allowDisliked && this.dislikes.has(item.trackId) ? item.entryId : null;
      this.current = item; this.incoming = null; this.history = [this.queueEntry(item)]; this.waiting = false; this.ended = false;
      this.cachedQueue = undefined;
      this.listening.start({ ...item, binding: item.source.track.binding }, this.position());
      this.focus();
      this.retireUntil[1 - deck] = Date.now() + 150;
      this.starting = false;
      this.emitSnapshot();
      return this.state();
    } catch (error) {
      if (generation === this.generation) { this.error = (error as Error).message; this.failed = !this.current; }
      throw error;
    } finally { if (generation === this.generation) this.starting = false; }
  }

  async prepareQueue(from: number, entries: NativeQueueEntry[], previousId: string, loop: NativeQueueEntry[] = [], replaceFuture = false,
    manifest?: NativeQueueEntry[], queueToken?: string): Promise<NativeMixState> {
    if (!Number.isSafeInteger(from) || from < 1 || !Array.isArray(entries) || entries.length > 10000 || !Array.isArray(loop) || loop.length > 10000)
      throw Error('Некорректная очередь');
    for (const entry of [...entries, ...loop]) this.valid(entry);
    if (manifest) {
      if (!Array.isArray(manifest) || manifest.length > 10000) throw Error('Некорректная очередь');
      for (const entry of manifest) this.valid(entry);
    }
    const cur = this.current, generation = this.generation;
    // A handoff queued before an audible swap may not resurrect its old future.
    if (this.starting || this.stationStarts || !cur || previousId !== cur.trackId || from !== cur.index + 1 ||
        (queueToken !== undefined && queueToken !== cur.token)) return { ...this.state(), queueAccepted: false };
    entries = entries.filter(e => !this.dislikes.has(e.trackId));
    loop = loop.filter(e => !this.dislikes.has(e.trackId));
    manifest = manifest?.filter((e, i) => i <= cur.index || !this.dislikes.has(e.trackId));
    if (manifest && !this.station) {
      this.manifest = manifest.map(e => this.queueEntry(e));
      const at = manifest.findIndex(e => e.entryId === cur.entryId);
      if (this.history.length === 1 && cur.index === 0 && at > 0) {
        this.history = manifest.slice(0, at + 1); cur.index = at;
        if (this.incoming) this.incoming.index = at + 1;
      }
    }
    const prefix = entries.every((entry, i) => this.future[i]?.entryId === entry.entryId && this.future[i]?.trackId === entry.trackId);
    this.future = !replaceFuture && prefix && entries.length < this.future.length ? this.future : entries.map(e => ({ ...e }));
    this.loop = loop.map(e => ({ ...e }));
    this.cachedQueue = undefined;
    this.manifestRevision++;
    const incoming = this.incoming, target = this.stationRepeatEntry() ?? this.future[0];
    if (incoming && (target?.entryId !== incoming.entryId || target.trackId !== incoming.trackId) && !this.tick?.transition?.active) {
      await this.audio.command({ cmd: 'disarm' });
      if (generation !== this.generation || cur !== this.current) return { ...this.state(), queueAccepted: false };
      if (this.incoming === incoming && this.current !== incoming) { incoming.abort.abort(); this.incoming = null; }
    }
    if (this.incoming && this.future[0]?.entryId === this.incoming.entryId && this.incoming.styleOverride) {
      this.future[0].styleOverride = this.incoming.styleOverride;
    }
    void this.prepare().catch(error => this.preparationError(error));
    if (this.incoming && this.future[0]?.entryId === this.incoming.entryId)
      void this.refresh(cur, this.incoming, this.future[0], this.generation);
    this.focus();
    return this.state();
  }

  private async load(entry: NativeQueueEntry, index: number, deck: number, generation: number,
    { gainDb = 0, position = 0, bufferSeconds = 3, abort = new AbortController() } = {}): Promise<Item> {
    const started = Date.now(), signal = AbortSignal.any([this.abort.signal, abort.signal]);
    const initialChunk = Math.floor(position * this.sampleRate / CHUNK_FRAMES);
    const source = await this.source(entry, this.current ? 'next' : 'current', initialChunk * CHUNK_FRAMES, CHUNK_FRAMES, signal);
    const retireMs = this.retireUntil[deck] - Date.now();
    if (retireMs > 0) await delay(retireMs, undefined, { signal });
    signal.throwIfAborted();
    if (generation !== this.generation) throw Error('Подготовка отменена');
    this.slots[deck]?.abort.abort();
    gainDb = source.gainDb ?? gainDb;
    const item: Item = { ...source.track, ...entry, source,
      index, deck, token: `${entry.entryId}#host-${++this.sequence}`, totalFrames: sourceFrames(source), gainDb,
      abort, feeds: new Map(), sentPlans: new Map(), position, sourceCheckedAt: Date.now() };
    this.slots[deck] = item;
    this.budget.observe(Date.now() - started);
    this.options.track(item);
    await this.audio.command({ cmd: 'load', deck, token: item.token, totalFrames: item.totalFrames, gainDb,
      cueFrame: Math.round(position * this.sampleRate) });
    const first = Math.max(0, Math.floor((position * this.sampleRate - 4096) / CHUNK_FRAMES));
    const last = Math.min(Math.ceil(item.totalFrames / CHUNK_FRAMES), Math.ceil((position + bufferSeconds) * this.sampleRate / CHUNK_FRAMES));
    await Promise.all(Array.from({ length: last - first }, (_, i) => {
      const chunk = first + i;
      return this.feed(item, chunk, chunk === initialChunk ? source : undefined);
    }));
    if (position === 0 && source.complete && item.source === source) item.primedChunks = last;
    return item;
  }

  private feed(item: Item, chunk: number, ready?: Source): Promise<void> {
    const existing = item.feeds.get(chunk);
    if (existing) return existing;
    const work = (async () => {
      if (item.abort.signal.aborted || this.slots[item.deck] !== item) return;
      const start = chunk * CHUNK_FRAMES;
      if (start >= item.totalFrames) return;
      if (!ready && item.source.complete && Date.now() - item.sourceCheckedAt < PCM_SOURCE_REFRESH_MS) {
        try {
          await this.feedSource(item, chunk, item.source);
          return;
        } catch {
          // A cache eviction or replacement can invalidate the saved path before its refresh.
          if (item.abort.signal.aborted || this.slots[item.deck] !== item) return;
        }
      }
      const source = ready ?? await this.source(item, item === this.current ? 'current' : 'next', start, item.source.complete ? Math.min(CHUNK_FRAMES, item.totalFrames - start) : CHUNK_FRAMES,
        AbortSignal.any([this.abort.signal, item.abort.signal]), item.source.sourceId);
      if (item.abort.signal.aborted || this.slots[item.deck] !== item) return;
      const completed = !item.source.complete && source.complete;
      if (!item.source.complete || source.complete) {
        item.source = source;
        item.sourceCheckedAt = Date.now();
        const totalFrames = source.complete ? sourceFrames(source) : Math.max(item.totalFrames, sourceFrames(source));
        if (totalFrames !== item.totalFrames) {
          item.totalFrames = totalFrames;
          await this.audio.command({ cmd: 'length', deck: item.deck, token: item.token, totalFrames });
        }
      }
      if (completed && item === this.current && this.incoming?.plan && !this.incoming.manualRequested)
        void this.arm(item, this.incoming, this.incoming.plan).catch(error => this.preparationError(error));
      await this.feedSource(item, chunk, source);
    })().finally(() => item.feeds.delete(chunk));
    item.feeds.set(chunk, work);
    return work;
  }

  private async feedSource(item: Item, chunk: number, source: Source): Promise<void> {
    const frames = Math.min(CHUNK_FRAMES, item.totalFrames - chunk * CHUNK_FRAMES);
    if (frames <= 0) return;
    const command = { cmd: 'feedFile', deck: item.deck, token: item.token, chunk, frames, path: source.path, format: source.format };
    try { await this.audio.feedFile(command); }
    catch (error) {
      if (source.path === source.finalPath || item.abort.signal.aborted) throw error;
      // The decoder atomically publishes its final name between metadata and read.
      await this.audio.feedFile({ ...command, path: source.finalPath });
    }
  }

  private prepare(): Promise<void> {
    if (this.preparing) {
      // Changing the queue tail leaves B alone. Replacing B must release both requests
      // before a slow decoder or planner can hold up the new head of the queue.
      if (this.pendingLoad && !this.pendingLoad.relevant()) this.pendingLoad.abort.abort();
      return this.preparing;
    }
    const generation = this.generation, revision = this.manifestRevision, current = this.current;
    this.preparing = this.doPrepare().catch(error => {
      if (generation === this.generation && revision === this.manifestRevision) throw error;
    }).finally(() => {
      this.pendingLoad?.abort.abort();
      this.pendingLoad = undefined;
      this.preparing = null;
      if ((revision !== this.manifestRevision || current !== this.current) && this.current && !this.incoming &&
          (this.future.length || this.stationRepeatEntry()) && !this.error && !this.starting)
        return this.prepare().catch(e => this.preparationError(e));
    });
    return this.preparing;
  }
  private stationRepeatsCurrent(cur = this.current): boolean {
    return !!this.station && !!cur && this.loop.length === 1 && this.loop[0].entryId === cur.entryId && !this.dislikes.has(cur.trackId);
  }
  private stationRepeatEntry(): NativeQueueEntry | undefined {
    if (this.stationRepeatsCurrent() && this.stationAdvanceToken !== this.current?.token) return this.loop[0];
  }
  private async prepareStationAdvance(cur: Item): Promise<void> {
    if (!this.stationRepeatsCurrent(cur)) {
      if (!this.incoming && this.station && !this.future.length) await (this.stationRefill ?? this.refillStation());
      if (!this.incoming) await this.prepare();
      return;
    }
    if (this.stationAdvanceToken !== cur.token) {
      this.stationAdvanceToken = cur.token;
      this.manifestRevision++;
      if (this.incoming?.entryId === cur.entryId) {
        this.incoming.abort.abort();
        this.incoming = null;
      }
    }
    try {
      if (!this.future.length) await (this.stationRefill ?? this.refillStation());
      await this.prepare();
      if (this.current === cur && !this.incoming && this.future.length) await this.prepare();
    } finally {
      if (this.current === cur && !this.incoming) {
        this.stationAdvanceToken = null;
        this.manifestRevision++;
        void this.prepare().catch(e => this.preparationError(e));
      }
    }
  }
  private async doPrepare(): Promise<void> {
    const cur = this.current;
    if (!cur || this.incoming || this.starting) return;
    const allowed = this.future.filter(e => !this.dislikes.has(e.trackId));
    if (allowed.length !== this.future.length) { this.future = allowed; this.cachedQueue = undefined; }
    const repeat = this.stationRepeatEntry();
    if (!this.future.length && this.loop.length && !this.stationRepeatsCurrent(cur)) {
      this.future = this.loop.filter(e => !this.dislikes.has(e.trackId)).map(e => ({ ...e }));
      this.cachedQueue = undefined;
    }
    const entry = repeat ?? this.future[0];
    if (!entry) return;
    const generation = this.generation, revision = this.manifestRevision;
    const abort = new AbortController(), signal = AbortSignal.any([this.abort.signal, abort.signal]);
    const index = cur.index;
    const relevant = () => {
      if (signal.aborted || this.current !== cur || generation !== this.generation || this.dislikes.has(entry.trackId)) return false;
      if (revision === this.manifestRevision) return true;
      const repeatNow = this.stationRepeatEntry(), target = repeatNow ?? this.future[0];
      return !!target && cur.index === index && !!repeatNow === !!repeat &&
        isDeepStrictEqual(this.queueEntry(target), this.queueEntry(entry));
    };
    this.pendingLoad = { relevant, abort };
    if (repeat) {
      const item = await this.load(repeat, cur.index, 1 - cur.deck, generation, { gainDb: cur.gainDb, abort });
      if (!relevant()) return;
      this.pendingLoad = undefined;
      this.incoming = item;
      if (this.waiting) await this.advance(false);
      return;
    }
    // v19.4: the real (usually cached) plan is asked for while B loads. Arming the no-analysis fallback
    // first lost the race after a seek near the end: утекай → ДИНАСТИЯ played it (#114-#116) although
    // its echo out was cached.
    const planned = this.request<{ plan: TransitionPlan; pending: string[] }>(`/api/automix/plan?${this.planQuery(cur, entry)}`, undefined, signal).catch(() => null);
    const item = await this.load(entry, cur.index + 1, 1 - cur.deck, generation, { abort });
    if (!relevant()) return;
    const settings = await this.request<{ automix: typeof DEFAULT_AUTOMIX_SETTINGS }>('/api/settings', undefined, signal);
    if (!relevant()) return;
    const albumPair = settings.automix.respectAlbums && entry.albumFrom === cur.entryId;
    const fallback = planTransition({ id: cur.trackId, duration: cur.totalFrames / this.sampleRate, mixingAllowed: cur.source.track.mixingAllowed, analysis: null },
      { id: item.trackId, duration: item.totalFrames / this.sampleRate, mixingAllowed: item.source.track.mixingAllowed, analysis: null },
      albumPair ? { ...settings.automix, enabled: false, crossfadeEnabled: false } : settings.automix);
    let timer: ReturnType<typeof setTimeout>;
    const fallbackDelay = new Promise<null>(resolve => { timer = setTimeout(resolve, 1000, null); });
    const early = await Promise.race([planned, fallbackDelay]).finally(() => clearTimeout(timer));
    if (!relevant()) return;
    let plan = fallback;
    if (early?.plan.method === 'gapless') plan = early.plan;
    else if (!albumPair && early && early.plan.duration > 0) {
      if (Math.round(early.plan.aExit * this.sampleRate) >= Math.round(this.position(cur) * this.sampleRate)) plan = early.plan;
      else if (!early.pending.length) {
        // its AutoMix point is already behind the playhead: the same moves from the next downbeat
        const now = await this.request<{ plan: TransitionPlan }>('/api/automix/mix-now', { from: cur.trackId, to: item.trackId, position: this.position(cur) + 1, catchUp: true }, signal).catch(() => null);
        if (!relevant()) return;
        if (now && now.plan.aExit - this.position(cur) > .3) plan = now.plan;
      }
    }
    this.pendingLoad = undefined;
    this.incoming = item;
    await this.arm(cur, item, plan);
    if (signal.aborted || this.current !== cur || this.incoming !== item) return;
    this.error = undefined; this.failureStreak = 0;
    if (plan === fallback || early?.pending.length) void this.refresh(cur, item, entry, generation, early ? undefined : planned);
    // Only two future starts are warmed; the shared cache still enforces its disk budget.
    for (const future of this.future.slice(1, 1 + this.budget.candidates())) void this.source(future, 'candidate').catch(() => {});
    const blockedDislike = this.dislikes.has(cur.trackId) && this.manualDislikedEntryId !== cur.entryId;
    if (this.current === cur && (this.waiting || blockedDislike)) {
      await this.advance(blockedDislike);
      if (this.resumeAfterDislike && !this.dislikes.has(this.current?.trackId ?? '')) {
        await this.audio.command({ cmd: 'pause', paused: this.paused = false });
        this.resumeAfterDislike = false;
      }
    }
  }
  private async arm(cur: Item, item: Item, raw: TransitionPlan): Promise<void> {
    const generation = this.generation;
    const canArm = () => !this.starting && this.generation === generation && this.current === cur && this.incoming === item &&
      !this.tick?.transition?.active && !this.dislikes.has(item.trackId) && !item.abort.signal.aborted;
    if (!canArm()) return;
    if (item.source.gainDb !== undefined) item.gainDb = item.source.gainDb;
    // Replanning a future transition must never renormalize the audible recording.
    let plan = { ...fallbackWithoutVocalStems(raw), gainA: cur.gainDb, gainB: item.gainDb };
    // Provider durations may be rounded to seconds; larger changes invalidate metadata-only plans.
    if (plan.method === 'gapless') {
      // A late duration correction moves the join to the decoded end without introducing a fade.
      plan.aExit = cur.totalFrames / this.sampleRate;
    } else if (!item.manualRequested && (!item.styleOverride || raw.aExit > cur.totalFrames / this.sampleRate - 0.1) &&
      [cur, item].some(track => track.source.complete && Math.abs(track.totalFrames / this.sampleRate - track.source.track.duration) > 1)) {
      const settings = await this.requestFor<{ automix: typeof DEFAULT_AUTOMIX_SETTINGS }>(item, '/api/settings');
      if (!settings || !canArm()) return;
      plan = { ...planTransition({ id: cur.trackId, duration: cur.totalFrames / this.sampleRate, mixingAllowed: cur.source.track.mixingAllowed, analysis: null },
        { id: item.trackId, duration: item.totalFrames / this.sampleRate, mixingAllowed: item.source.track.mixingAllowed, analysis: null }, settings.automix), gainA: cur.gainDb, gainB: item.gainDb };
    }
    const position = this.position(cur);
    if (plan.duration > 0 && Math.round(plan.aExit * this.sampleRate) < Math.round(position * this.sampleRate)) {
      plan = skipPlanFrom(plan, position + .05);
    }
    // A first cue at zero keeps the complete chunks just acknowledged by load().
    // Consume this hint once. A later cue, eviction or explicit need is always serviced.
    const primed = plan.bEntry === 0 ? item.primedChunks ?? 0 : 0;
    item.primedChunks = undefined;
    await this.audio.command({ cmd: 'cue', deck: item.deck, frame: Math.round(plan.bEntry * this.sampleRate) });
    const first = Math.max(0, Math.floor((plan.bEntry * this.sampleRate - 4096) / CHUNK_FRAMES));
    const last = Math.min(Math.ceil(item.totalFrames / CHUNK_FRAMES), first + Math.ceil(3 * this.sampleRate / CHUNK_FRAMES));
    const start = Math.max(first, primed);
    if (start < last) await Promise.all(Array.from({ length: last - start }, (_, i) => this.feed(item, start + i)));
    if (!canArm()) return;
    const armed = planToArmed(plan, this.sampleRate, cur.token, item.token);
    await this.audio.command({ cmd: 'gain', deck: item.deck, gainDb: plan.gainB });
    if (!canArm()) return;
    item.plan = plan; item.gainDb = plan.gainB;
    item.transition = planToArmed(plan, 48000, cur.token, item.token);
    if (!cur.source.complete && !item.manualRequested) return;
    item.sentPlans.set(plan.id, plan);
    await this.audio.command({ cmd: 'arm', transition: armed });
  }
  private async refresh(cur: Item, item: Item, entry: NativeQueueEntry, generation: number, initial?: Promise<{ plan: TransitionPlan; pending: string[] } | null>): Promise<void> {
    clearTimeout(this.refreshTimer);
    try {
      const signal = AbortSignal.any([this.abort.signal, item.abort.signal]);
      const queryEntry: NativeQueueEntry = { ...entry, ...(item.styleOverride ? { styleOverride: item.styleOverride } : {}) };
      const result = await initial ?? await this.request<{ plan: TransitionPlan; pending: string[] }>(`/api/automix/plan?${this.planQuery(cur, queryEntry)}`, undefined, signal);
      if (this.current !== cur || this.incoming !== item || generation !== this.generation || this.tick?.transition?.active || item.manualRequested) return;
      item.source = await this.source(item, 'next', 0, 1, signal, item.source.sourceId);
      if (this.current !== cur || this.incoming !== item || generation !== this.generation || this.tick?.transition?.active || item.manualRequested) return;
      // The armed plan (often the no-analysis fallback) is replaced unless it is about to start. Judging the
      // fallback's own exit kept it for any playhead within 4 s of it (v19.2: a seek near the end played a
      // file crossfade instead of the planned style).
      const armedIn = item.plan!.aExit - this.position(cur);
      if (!item.sentPlans.size || armedIn > 1 && result.plan.aExit - this.position(cur) > 1) await this.arm(cur, item, result.plan);
      else if (armedIn > 1 && !result.pending.length && result.plan.duration > 0) {
        // The AutoMix point is already behind the playhead (a seek): the same moves from here, on the
        // next downbeat, rather than a dry skip_fade from arm().
        // Requested crossfades start just 80 ms after the supplied position; leave time to arm them.
        const style = item.styleOverride;
        const now = await this.request<{ plan: TransitionPlan }>('/api/automix/mix-now', { from: cur.trackId, to: item.trackId, position: this.position(cur) + 1, catchUp: true, ...(style ? { style } : {}) }, signal);
        if (this.current !== cur || this.incoming !== item || generation !== this.generation || this.tick?.transition?.active || item.manualRequested) return;
        if (now.plan.aExit - this.position(cur) > 0.3) await this.arm(cur, item, now.plan);
      }
      if (result.pending.length && this.current === cur && this.incoming === item && generation === this.generation && !item.manualRequested)
        this.refreshTimer = setTimeout(() => void this.refresh(cur, item, queryEntry, generation), 3000);
    } catch {
      // The fallback stays armed meanwhile; one failed request must not keep it for the whole track.
      if (this.current === cur && this.incoming === item && generation === this.generation && !item.manualRequested)
        this.refreshTimer = setTimeout(() => void this.refresh(cur, item, entry, generation), 3000);
    }
  }
  private planQuery(cur: Item, entry: Pick<NativeQueueEntry, 'trackId' | 'transitionContext' | 'albumFrom' | 'styleOverride'>): URLSearchParams {
    const params = new URLSearchParams({ from: cur.trackId, to: entry.trackId });
    if (entry.albumFrom && entry.albumFrom === cur.entryId) params.set('albumPair', '1');
    if (entry.transitionContext) for (const [key, value] of Object.entries(entry.transitionContext)) params.set(key, String(value));
    if (entry.styleOverride) params.set('style', entry.styleOverride);
    return params;
  }
  private preparationError(error: unknown): void {
    if ((error as Error)?.name === 'AbortError' || this.abort.signal.aborted) return;
    this.error = (error as Error).message;
    const failures = ++this.failureStreak;
    if (this.station && this.future.length) {
      this.stationSkipped.add(this.future.shift()!.trackId);
      this.cachedQueue = undefined;
      if (this.stationSkipped.size > 200) this.stationSkipped.delete(this.stationSkipped.values().next().value!);
      if (failures >= 3) { this.stationRetryAt = Date.now() + 15000; return; }
    } else if (failures < 3 && this.future.length) { this.future.shift(); this.cachedQueue = undefined; }
    else return;
    this.error = undefined;
    if (this.station) void this.refillStation();
    queueMicrotask(() => void this.prepare().catch(e => this.preparationError(e)));
  }
  private position(item = this.current): number {
    if (!item) return 0;
    const frame = this.tick?.decks.find(d => d.token === item.token)?.position;
    return frame === undefined ? item.position : frame / this.sampleRate;
  }

  onEvent(event: MixerEvent | { type: 'fatal'; error: string }): void {
    if (event.type === 'fatal') { this.failed = true; this.error = event.error; this.listening.finish('error'); this.emitSnapshot(); return; }
    const planId = event.type === 'tick' ? event.transition?.planId :
      'planId' in event ? event.planId : undefined;
    const incoming = this.incoming, running = planId && incoming?.sentPlans.get(planId);
    if (incoming && running && incoming.plan !== running) {
      incoming.plan = running;
      incoming.transition = planToArmed(running, 48000, this.current?.token ?? '', incoming.token);
    }
    if (event.type === 'need' && event.part !== 'vocals') {
      const item = this.slots[event.deck];
      if (item?.token === event.token) for (const chunk of event.chunks) void this.feed(item, chunk).catch(() => {
        if (!item.abort.signal.aborted) void this.audio.command({ cmd: 'nack', deck: item.deck, token: item.token, chunk }).catch(() => {});
      });
    } else if (event.type === 'tick') {
      this.tick = event;
      const item = this.slots[event.main];
      if (item && item.token === event.decks[event.main]?.token && event.decks[event.main]?.playing) {
        this.confirmations.get(item.token)?.();
        if (item === this.incoming && item !== this.current) this.adopt(item);
      }
      this.listening.tick(this.position(), !event.paused && !!this.current && !event.decks[this.current.deck]?.starved);
      void this.refillStation();
      this.advanceOfflineIfStarved();
      this.emitSnapshot();
    } else if (event.type === 'swap' && this.incoming?.token === event.token && this.slots[this.incoming.deck] === this.incoming) {
      this.adopt(this.incoming);
      this.emitSnapshot();
    } else if (event.type === 'transitionEnd' && this.incoming?.token === event.token && this.slots[this.incoming.deck] === this.incoming) {
      const item = this.incoming;
      if (item.plan) {
        this.recordTransition(item.plan, { forced: event.forced, late: this.tick?.transition?.late ?? false, limiterDb: this.tick?.limiterDb ?? 0 });
      }
      // End is authoritative. A Next between this event and the next meter tick must not
      // try to finish a transition that the mixer has already retired.
      if (this.tick?.transition?.planId === event.planId) this.tick = { ...this.tick, transition: null };
      this.adopt(item); this.incoming = null;
      this.retireUntil[1 - item.deck] = Date.now() + (event.forced ? 700 : 50);
      this.emitSnapshot();
      void this.prepare().catch(e => this.preparationError(e));
    } else if (event.type === 'transitionAborted' && event.reason === 'seek' && this.incoming?.sentPlans.has(event.planId)) {
      this.resetIncomingAfterSeek();
      this.emitSnapshot();
    } else if (event.type === 'ended' && event.token === this.current?.token) {
      this.listening.finish('finished');
      this.waiting = !!(this.future.length || this.loop.length || this.station);
      if (this.incoming && !this.starting) void this.advance(false).catch(e => this.preparationError(e));
      else { this.ended = !this.waiting; this.emitSnapshot(); void this.prepare().catch(e => this.preparationError(e)); }
    }
  }
  private adopt(item: Item): void {
    if (this.current === item) return;
    if (this.stationRepeatsCurrent()) this.loop = [this.queueEntry(item)];
    this.stationAdvanceToken = null;
    this.current = item; this.waiting = false; this.ended = false;
    this.listening.start({ ...item, binding: item.source.track.binding }, this.position(item), 'transition');
    // Retain the queue identity, never an old source, plan or AbortController.
    this.history[item.index] = this.queueEntry(item);
    if ((this.station || this.loop.length) && this.history.length > 240) {
      this.history.splice(0, this.history.length - 200);
      item.index = this.history.length - 1;
      if (this.incoming && this.incoming !== item) this.incoming.index = item.index + 1;
    }
    if (this.future[0]?.entryId === item.entryId) this.future.shift();
    if (this.station || !this.manifest) this.cachedQueue = undefined;
    this.stationRetryAt = 0;
    this.focus();
    void this.refillStation();
  }
  private recordTransition(plan: TransitionPlan, outcome: Record<string, unknown>): void {
    const last = { plan, at: Date.now(), outcome };
    this.lastTransition = last;
    void this.request<{ id: number }>('/api/automix/log', { plan, outcome }, AbortSignal.timeout(10000))
      .then(({ id }) => { if (this.lastTransition === last) this.lastTransition = { ...last, logId: id }; }).catch(() => {});
  }
  private focus(): void {
    if (!this.current) return;
    void this.request('/api/analysis/focus', { current: this.current.trackId,
      next: this.future.slice(0, 1).map(e => e.trackId), candidates: this.future.slice(1, 1 + this.budget.candidates()).map(e => e.trackId) }).catch(() => {});
  }
  private async advance(manual: boolean): Promise<void> {
    if (!this.incoming) await this.prepare();
    const item = this.incoming;
    if (!item || this.dislikes.has(item.trackId)) return;
    const generation = this.generation, old = this.current;
    const confirmed = this.confirm(item.token);
    void confirmed.catch(() => {});
    await this.audio.command({ cmd: 'start', deck: item.deck, token: item.token, frame: manual ? 0 : Math.round((item.plan?.bEntry ?? 0) * this.sampleRate) });
    await confirmed;
    if (generation !== this.generation || this.current !== old && this.current !== item) return;
    if (manual && old && item.plan) {
      const plan: TransitionPlan = { ...skipPlanFrom(item.plan, this.position(old)), gainA: old.gainDb, gainB: item.gainDb,
        bEntry: 0, duration: .03, swapAt: 0,
        automation: [{ deck: 'A', lane: 'gain', points: [[0, 1], [.03, 0]] }, { deck: 'B', lane: 'gain', points: [[0, 1], [.03, 1]] }],
        reasons: ['быстрое переключение вручную'] };
      this.recordTransition(plan, { forced: true, manual: true, limiterDb: this.tick?.limiterDb ?? 0 });
    }
    this.adopt(item); this.incoming = null;
    this.retireUntil[1 - item.deck] = Date.now() + 150;
    this.emitSnapshot();
    void this.prepare().catch(e => this.preparationError(e));
  }
  command(action: string, arg?: number | string | { style?: string }): Promise<NativeMixState> {
    if (action === 'nexttrack' || action === 'previoustrack' || action === 'mixnow' || action === 'overridestyle') {
      // A second Next should skip to the prepared track even if the first
      // request is still waiting for a musical transition.
      if (action === 'nexttrack') {
        this.pendingMix?.abort();
        // Only an explicit skip supersedes an unresolved settings read. Two
        // normal clicks may mean two tracks when Mix on Next is disabled.
        if (arg === 'immediate') this.pendingNextSettings?.abort();
      }
      const session = this.queueSession;
      const result = this.commandTail.then(async () => {
        if (session !== this.queueSession || this.starting) return this.state();
        try { return await this.performCommand(action, arg); }
        catch (error) {
          if (session !== this.queueSession) return this.state();
          throw error;
        }
      });
      this.commandTail = result.catch(() => {});
      return result;
    }
    return this.performCommand(action, arg);
  }
  private async performCommand(action: string, arg?: number | string | { style?: string }): Promise<NativeMixState> {
    const cur = this.current, generation = this.generation;
    const stillCurrent = (item: Item) => generation === this.generation && this.current === cur && this.incoming === item && !item.abort.signal.aborted;
    if (!['play', 'pause', 'nexttrack', 'previoustrack', 'mixnow', 'overridestyle', 'seekto', 'seekbackward', 'seekforward'].includes(action)) throw Error('Неизвестная команда');
    if (action === 'play' || action === 'pause') {
      if (action === 'play' && cur && this.dislikes.has(cur.trackId) && this.manualDislikedEntryId !== cur.entryId) return this.state();
      this.resumeAfterDislike = false;
      this.paused = action === 'pause';
      if (this.audio.process) await this.audio.command({ cmd: 'pause', paused: this.paused });
    } else if (action === 'overridestyle') {
      if (this.tick?.transition?.active) return this.state();
      const style = typeof arg === 'string'
        ? arg.trim()
        : arg && typeof arg === 'object' && typeof arg.style === 'string'
          ? arg.style.trim()
          : '';
      if (!style) throw Error('Некорректный стиль перехода');
      this.error = undefined; this.failureStreak = 0;
      if (!this.incoming) await this.prepare();
      const item = this.incoming;
      if (!item || !cur || !stillCurrent(item) || this.tick?.transition?.active) return this.state();
      item.styleOverride = style;
      if (this.future[0]?.entryId === item.entryId) this.future[0].styleOverride = style;
      clearTimeout(this.refreshTimer);
      const result = await this.requestFor<{ plan: TransitionPlan; pending: string[] }>(item, `/api/automix/plan?${this.planQuery(cur, item)}`);
      if (result && stillCurrent(item) && !this.tick?.transition?.active) {
        if (result.plan.duration > 0) {
          if (Math.round(result.plan.aExit * this.sampleRate) >= Math.round(this.position(cur) * this.sampleRate)) {
            await this.arm(cur, item, result.plan);
          } else if (!result.pending.length) {
            const now = await this.requestFor<{ plan: TransitionPlan }>(item, '/api/automix/mix-now',
              { from: cur.trackId, to: item.trackId, position: this.position(cur) + 1, catchUp: true, style });
            if (now && stillCurrent(item) && !this.tick?.transition?.active && now.plan.aExit - this.position(cur) > 0.3) {
              await this.arm(cur, item, now.plan);
            }
          }
        }
        if (result.pending.length && stillCurrent(item) && !item.manualRequested) {
          this.refreshTimer = setTimeout(() => void this.refresh(cur, item, item, generation), 3000);
        }
      }
    } else if (action === 'mixnow') {
      if (this.tick?.transition?.active) await this.audio.command({ cmd: 'finish', fade: .15 });
      else {
        this.error = undefined; this.failureStreak = 0;
        if (cur) await this.prepareStationAdvance(cur);
        const item = this.incoming;
        if (!item || !cur || !stillCurrent(item)) return this.state();
        const style = typeof arg === 'string'
          ? arg.trim() || undefined
          : arg && typeof arg === 'object' && typeof arg.style === 'string'
            ? arg.style.trim() || undefined
            : undefined;
        item.manualRequested = true;
        try {
          const plan = await this.requestManualPlan(item,
            { from: cur.trackId, to: item.trackId, position: this.position(cur) + 0.5, catchUp: true, ...(style ? { style } : {}) });
          if (plan && stillCurrent(item)) await this.arm(cur, item, plan);
        } catch {
          if (stillCurrent(item)) await this.advance(true);
        }
      }
    } else if (action === 'nexttrack') {
      if (this.tick?.transition?.active) await this.audio.command({ cmd: 'finish', fade: .15 });
      else {
        this.error = undefined; this.failureStreak = 0;
        if (cur) await this.prepareStationAdvance(cur);
        const item = this.incoming;
        if (!item || !cur || !stillCurrent(item)) return this.state();
        if (arg === 'immediate' || item.manualRequested) {
          await this.advance(true);
          return this.state();
        }
        const pending = this.pendingNextSettings = new AbortController();
        const settings = await this.requestFor<{ automix: typeof DEFAULT_AUTOMIX_SETTINGS }>(item, '/api/settings', undefined, pending.signal)
          .finally(() => { this.pendingNextSettings = undefined; });
        if (!settings || !stillCurrent(item)) return this.state();
        if (this.paused || !settings.automix.enabled || settings.automix.mixOnNext === false) await this.advance(true);
        else {
          item.manualRequested = true;
          try {
            const plan = await this.requestManualPlan(item, { from: cur.trackId, to: item.trackId, position: this.position(cur) });
            if (plan && stillCurrent(item)) {
              if (this.paused) await this.advance(true);
              else await this.arm(cur, item, plan);
            }
          } catch {
            if (stillCurrent(item)) await this.advance(true);
          }
        }
      }
    } else if (action === 'previoustrack') {
      if (cur && this.position(cur) <= 3 && cur.index > 0) {
        const previousIndex = this.history.findLastIndex((entry, i) => i < cur.index && !this.dislikes.has(entry.trackId));
        const previous = this.history[previousIndex];
        if (previous) {
          const history = this.history.slice(0, previousIndex + 1);
          const future = [cur, ...this.future].map(e => this.queueEntry(e));
          const loop = this.stationRepeatsCurrent(cur) ? [this.queueEntry(previous)] : this.loop;
          const station = this.station, context = this.context, manifest = this.manifest;
          await this.startEntry(previous, { sampleRate: this.sampleRate, position: 0, paused: this.paused, ...this.values }, true);
          if (this.current) { this.current.index = previousIndex; history[previousIndex] = this.queueEntry(this.current); this.history = history; }
          this.future = future; this.loop = loop; this.manifest = manifest; this.cachedQueue = undefined;
          await this.setStation(station, context); void this.prepare().catch(e => this.preparationError(e));
        }
      } else if (cur) await this.seek(0);
    } else if (cur) {
      const seekTime = typeof arg === 'number' ? arg : undefined;
      const position = action === 'seekto' ? seekTime : this.position(cur) + (action === 'seekforward' ? 10 : -10);
      if (position === undefined || !Number.isFinite(position)) throw Error('Некорректная позиция');
      await this.seek(position);
    }
    this.emitSnapshot();
    return this.state();
  }
  private confirm(token: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const signal = this.abort.signal;
      const cleanup = () => { clearTimeout(timer); this.confirmations.delete(token); signal.removeEventListener('abort', cancel); };
      const cancel = () => { cleanup(); reject(Error('Запуск отменён')); };
      const timer = setTimeout(() => { cleanup(); reject(Error('Аудиодвижок не подтвердил трек')); }, 5000);
      signal.addEventListener('abort', cancel, { once: true });
      this.confirmations.set(token, () => { cleanup(); resolve(); });
    });
  }
  private async seek(position: number): Promise<void> {
    const cur = this.current;
    if (!cur) return;
    const frame = Math.max(0, Math.min(cur.totalFrames - 1, Math.round(position * this.sampleRate)));
    const incoming = this.incoming;
    const movesPastPlan = incoming?.plan && frame > Math.round(incoming.plan.aExit * this.sampleRate);
    const interruptsBlend = this.tick?.transition?.active || incoming === cur;
    this.ended = false; this.waiting = false;
    await this.audio.command({ cmd: 'seek', token: cur.token, frame });
    cur.position = frame / this.sampleRate; this.tick = null;
    this.listening.tick(cur.position, false);
    if ((movesPastPlan || interruptsBlend) && this.incoming === incoming) this.resetIncomingAfterSeek();
  }
  private resetIncomingAfterSeek(): void {
    const cur = this.current, item = this.incoming;
    if (!cur || !item) return;
    this.incoming = null;
    // After the swap the incoming track is audible and must keep receiving PCM.
    if (item !== cur) item.abort.abort();
    this.retireUntil[1 - cur.deck] = Date.now() + 400;
    void this.prepare().catch(e => this.preparationError(e));
  }
  async settings(values: NativeMixSettings): Promise<void> {
    this.values = { ...this.values, ...values };
    if (this.audio.process) {
      if (values.volume !== undefined) await this.audio.command({ cmd: 'volume', value: values.volume });
      if (values.playback) await this.audio.command({ cmd: 'playback', settings: values.playback });
      if (values.tone) {
        const tone = sanitizeTone(values.tone);
        await this.audio.command({ cmd: 'tone', settings: tone, preDb: preampFor(tone, this.sampleRate) });
      }
      if (values.gainDb !== undefined && this.current) {
        this.current.gainDb = values.gainDb;
        await this.audio.command({ cmd: 'gain', deck: this.current.deck, gainDb: values.gainDb });
      }
    }
    this.emitSnapshot();
  }
  async setDevice(device: string): Promise<void> {
    if (typeof device !== 'string' || device.length > 4096) throw Error('Некорректное устройство');
    if (this.audio.process) await this.audio.command({ cmd: 'output', device });
    this.device = device;
  }

  setHiRes(enabled: boolean): Promise<number | null> {
    const change = this.commandTail.then(async () => {
      if (enabled === this.hires) return this.audio.process ? this.sampleRate : null;
      if (this.starting) throw Error('Дождитесь загрузки текущего трека');
      const previous = this.hires;
      const snapshot = this.recoverySnapshot();
      const paused = this.paused || this.ended;
      const allowDisliked = !!this.current && this.manualDislikedEntryId === this.current.entryId;
      await this.stop();
      this.hires = enabled;
      if (!snapshot) return null;
      try {
        await this.restoreSession(snapshot, paused, allowDisliked);
        return this.sampleRate;
      } catch (error) {
        await this.stop();
        this.hires = previous;
        await this.restoreSession(snapshot, paused, allowDisliked).catch(() => {});
        throw error;
      }
    });
    this.commandTail = change.catch(() => {});
    return change;
  }
  private emitSnapshot(): void {
    if (!this.starting) this.options.snapshot?.(this.snapshot());
  }
  /** Current normalized playback snapshot for SMTC, Discord RPC, and LAN remote sync. */
  snapshot(): DesktopPlaybackSnapshot {
    const cur = this.current;
    const stableDuration = (item: Item | null): number => {
      if (!item) return 0;
      const frameDur = item.totalFrames / this.sampleRate;
      if (item.source.complete) return frameDur;
      const trackDur = Number(item.source.track.duration);
      return Number.isFinite(trackDur) && trackDur > 0 ? Math.max(frameDur, trackDur) : frameDur;
    };
    const position = this.position(cur);
    const tr = this.tick?.transition;
    const paused = this.paused || !!this.tick?.paused;
    const starved = !!cur && !!this.tick?.decks.find(d => d.token === cur.token)?.starved;
    const repeat: 'off' | 'all' | 'one' = !this.loop.length ? 'off' : this.loop.length === 1 && this.loop[0].entryId === cur?.entryId ? 'one' : 'all';
    const incomingPlan = tr?.active && this.incoming ? this.incoming.plan : undefined;
    const djLab = incomingPlan?.debug?.djLab as { style?: string; name?: string } | undefined;
    const activeDjStyle = tr?.active && this.incoming
      ? (djLab?.name || djLab?.style || incomingPlan?.method || null)
      : null;
    const otherDeckIndex = cur ? 1 - cur.deck : -1;
    const other = otherDeckIndex >= 0 ? this.slots[otherDeckIndex] : null;
    const otherTick = otherDeckIndex >= 0 ? this.tick?.decks[otherDeckIndex] : undefined;
    const outgoing = tr?.active && this.incoming && cur === this.incoming && other && other !== cur
      && otherTick?.token === other.token && otherTick.playing
      ? {
          trackId: other.trackId,
          title: other.title,
          artist: other.artist,
          album: other.source.track.album ?? '',
          coverUrl: other.coverUrl ?? '',
          duration: stableDuration(other),
          position: this.position(other),
        }
      : undefined;
    const transition = tr?.active && this.incoming ? {
      active: true,
      progress: tr.t / Math.max(1, ((incomingPlan?.duration ?? 1) + (incomingPlan?.gap ?? 0)) * this.sampleRate),
      method: incomingPlan?.method,
      styleId: djLab?.style,
      styleName: djLab?.name,
      toTrackId: this.incoming.trackId,
      toTitle: this.incoming.title,
      toArtist: this.incoming.artist,
      ...(outgoing ? { outgoing } : {}),
    } : null;
    const rawVolume = this.values.userVolume ?? this.values.volume ?? 1;
    const volume = Number.isFinite(rawVolume) ? Math.max(0, Math.min(1, rawVolume)) : 1;
    return {
      trackId: cur?.trackId ?? null,
      title: cur?.title ?? '',
      artist: cur?.artist ?? '',
      album: cur?.source.track.album ?? '',
      coverUrl: cur?.coverUrl ?? '',
      duration: stableDuration(cur),
      position,
      speed: Number.isFinite(this.values.playback?.speed) && this.values.playback!.speed > 0 ? this.values.playback!.speed : 1,
      playing: !!cur && !paused && !this.ended && !this.waiting && !this.failed && !starved,
      active: !!cur && !this.failed,
      paused,
      starved,
      volume,
      muted: !!this.values.muted,
      repeat,
      activeDjStyle,
      transition,
    };
  }
  state(knownQueueRevision?: string): NativeMixState {
    const cur = this.current, position = this.position(cur), tr = this.tick?.transition;
    const { entries, revision } = this.queue();
    const starved = !!cur && !!this.tick?.decks.find(d => d.token === cur.token)?.starved;
    const track = (item: Item | null): NativeMixTrack | undefined => item ? { entryId: item.entryId, trackId: item.trackId, title: item.title,
      artist: item.artist, coverUrl: item.coverUrl, totalFrames: item.totalFrames / this.sampleRate * 48000, gainDb: item.gainDb,
      plan: item.plan, transition: item.transition } : undefined;
    return { queueRevision: revision, queueToken: cur?.token, ...(revision === knownQueueRevision ? {} : { queue: entries }), context: this.context ?? null, station: this.station,
      resumableStations: [...this.suspendedStations.keys()].filter(kind => kind !== this.station?.kind),
      repeat: !this.loop.length ? 'off' : this.loop.length === 1 && this.loop[0].entryId === cur?.entryId ? 'one' : 'all',
      listeningOwned: true, active: !!cur && !this.failed, playing: !!cur && !this.paused && !this.ended && !this.waiting && !this.failed && !starved,
      index: cur?.index ?? 0, position, duration: cur ? cur.totalFrames / this.sampleRate : 0,
      currentTrack: track(cur), nextTrack: track(this.incoming === cur ? null : this.incoming), entryId: cur?.entryId,
      sampleRate: this.sampleRate, ended: this.ended, failed: this.failed, waitingForPreparation: !this.paused && (this.waiting || starved),
      preparing: !!this.preparing, count: this.history.length + this.future.length, lastTransition: this.lastTransition,
      blend: tr?.active && this.incoming ? { index: this.incoming.index, progress: tr.t / Math.max(1, ((this.incoming.plan?.duration ?? 1) + (this.incoming.plan?.gap ?? 0)) * this.sampleRate) } : null,
      preparation: { state: this.error ? 'error' : this.incoming ? 'ready' : this.preparing ? 'preparing' : 'idle',
        ready: this.incoming ? 1 : 0, remaining: this.future.length, reason: this.error } };
  }
  async stop(): Promise<void> {
    this.resetStation(); this.listening.finish('stop');
    this.queueSession++; this.generation++; this.manifestRevision++; this.abort.abort(); clearTimeout(this.refreshTimer);
    for (const item of this.slots) item?.abort.abort();
    this.slots = [null, null]; this.current = null; this.incoming = null; this.future = []; this.loop = []; this.history = []; this.tick = null;
    this.manifest = null;
    this.starting = false; this.waiting = false; this.ended = false; this.failed = false; this.error = undefined; this.resumeAfterDislike = false;
    this.emitSnapshot();
    await this.audio.stop();
  }
}
