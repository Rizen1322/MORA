import { kvGet, kvSet, q, type Db } from '../db.ts';
import {
  lastfmConfigured,
  listenbrainzConfigured,
  ScrobbleConfigStore,
  ScrobbleValidationError,
  type MaskedScrobbleConfig,
  type ScrobbleConfig,
  type ScrobbleConfigUpdate,
} from './config.ts';
import {
  LASTFM_AUTH_URL,
  lastfmGetSession,
  lastfmGetToken,
  lastfmNowPlaying,
  lastfmScrobble,
  listenbrainzSubmit,
  listenbrainzValidateToken,
  type ScrobblePlay,
} from './api.ts';
import { LASTFM_TOKEN_KEY, maskScrobbleConfig } from './config.ts';

/**
 * Polls the existing `plays` table and mirrors listening to Last.fm and ListenBrainz.
 * Playback never calls into this module: a 3 s timer reads rows written by the normal
 * /api/plays routes, so a scrobbler failure can never break or delay playback.
 */

export const STATE_KEY = 'scrobble.state';
export const POLL_INTERVAL_MS = 3000;
export const MIN_SCROBBLE_MS = 30000;
export const RETRY_BASE_MS = 20000;
export const RETRY_MAX_MS = 5 * 60 * 1000;
export const OUTBOX_LIMIT = 200;
const MAX_NEW_PLAYS_PER_TICK = 50;
const LAST_ERROR_LIMIT = 300;

type ServiceName = 'lastfm' | 'listenbrainz';

interface ActivePlay {
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  startedAt: number;
  /** playing_now / updateNowPlaying already sent (or deliberately superseded). */
  nowSent: boolean;
}

interface OutboxEntry {
  key: string;
  service: ServiceName;
  playId: number;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  /** Unix seconds when the play started. */
  timestamp: number;
  attempts: number;
  /** Epoch ms before which the entry must not be retried. */
  nextAt: number;
  error?: string;
}

interface ScrobbleState {
  /** Highest `plays.id` already investigated. */
  lastPlayId: number;
  active: Record<string, ActivePlay>;
  outbox: OutboxEntry[];
  lastError: string | null;
  lastErrorAt: number | null;
}

interface PlayRow {
  id: number;
  started_at: number;
  ended_at: number | null;
  played_ms: number;
  duration_ms: number | null;
  end_reason: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  duration: number | null;
}

export interface ScrobbleCandidate {
  playedMs: number;
  durationMs?: number | null;
  endReason?: string | null;
}

export interface ScrobbleStatus {
  enabled: boolean;
  lastfmConfigured: boolean;
  listenbrainzConfigured: boolean;
  lastfm: { enabled: boolean; configured: boolean; username: string | null };
  listenbrainz: { enabled: boolean; configured: boolean; user: string | null };
  /** Unfinished plays currently being observed. */
  active: number;
  /** Submissions waiting in the persisted outbox. */
  pending: number;
  lastError: string | null;
  lastErrorAt: number | null;
}

export interface ScrobbleTestResult {
  configured: boolean;
  ok: boolean;
  message: string;
}

export interface ScrobbleTestReport {
  ok: boolean;
  lastfm: ScrobbleTestResult;
  listenbrainz: ScrobbleTestResult;
}

export interface ScrobbleServiceOptions {
  db: Db;
  /** Injected for tests; the default resolves `globalThis.fetch` on every call. */
  fetch?: typeof fetch;
  now?: () => number;
  onLog?: (message: string) => void;
}

/** Half the track, but never less than Last.fm's 30 second minimum. */
export function scrobbleThresholdMs(durationMs: number | null | undefined): number {
  const half = Math.round(Math.max(0, Number(durationMs) || 0) / 2);
  return Math.max(MIN_SCROBBLE_MS, half);
}

/**
 * A scrobble needs 30 s of listening, plus either the end of the track / a mix
 * transition, or half of the track (whichever is longer), so a short skip is not sent.
 */
export function shouldScrobble(play: ScrobbleCandidate): boolean {
  const playedMs = Math.max(0, Math.round(Number(play.playedMs) || 0));
  if (playedMs < MIN_SCROBBLE_MS) return false;
  if (play.endReason === 'finished' || play.endReason === 'transition') return true;
  return playedMs >= scrobbleThresholdMs(play.durationMs);
}

/** Exponential backoff capped so a failed submission is retried at most every 5 min. */
export function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, Math.round(attempts) - 1));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDatabaseClosedError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ERR_INVALID_STATE' || errorMessage(error).toLowerCase().includes('database is not open');
}

function emptyState(lastPlayId: number): ScrobbleState {
  return { lastPlayId, active: {}, outbox: [], lastError: null, lastErrorAt: null };
}

function normalizeState(saved: unknown): ScrobbleState {
  const raw = saved && typeof saved === 'object' ? (saved as Partial<ScrobbleState>) : {};
  const active: Record<string, ActivePlay> = {};
  if (raw.active && typeof raw.active === 'object') {
    for (const [key, value] of Object.entries(raw.active)) {
      if (!value || typeof value !== 'object') continue;
      const play = value as Partial<ActivePlay>;
      if (typeof play.title !== 'string' || typeof play.artist !== 'string') continue;
      active[key] = {
        title: play.title,
        artist: play.artist,
        album: typeof play.album === 'string' ? play.album : '',
        durationMs: Math.max(0, Number(play.durationMs) || 0),
        startedAt: Number(play.startedAt) || 0,
        nowSent: play.nowSent === true,
      };
    }
  }
  const outbox: OutboxEntry[] = [];
  if (Array.isArray(raw.outbox)) {
    for (const value of raw.outbox) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Partial<OutboxEntry>;
      if (entry.service !== 'lastfm' && entry.service !== 'listenbrainz') continue;
      if (typeof entry.title !== 'string' || typeof entry.artist !== 'string') continue;
      outbox.push({
        key: typeof entry.key === 'string' ? entry.key : `${entry.service}:${Number(entry.playId) || 0}`,
        service: entry.service,
        playId: Number(entry.playId) || 0,
        title: entry.title,
        artist: entry.artist,
        album: typeof entry.album === 'string' ? entry.album : '',
        durationMs: Math.max(0, Number(entry.durationMs) || 0),
        timestamp: Math.max(1, Number(entry.timestamp) || Math.floor(Date.now() / 1000)),
        attempts: Math.max(0, Number(entry.attempts) || 0),
        nextAt: Math.max(0, Number(entry.nextAt) || 0),
        ...(typeof entry.error === 'string' ? { error: entry.error.slice(0, LAST_ERROR_LIMIT) } : {}),
      });
    }
  }
  return {
    lastPlayId: Math.max(0, Number(raw.lastPlayId) || 0),
    active,
    outbox: outbox.slice(-OUTBOX_LIMIT),
    lastError: typeof raw.lastError === 'string' ? raw.lastError.slice(0, LAST_ERROR_LIMIT) : null,
    lastErrorAt: Number.isFinite(raw.lastErrorAt) ? Number(raw.lastErrorAt) : null,
  };
}

export class ScrobbleService {
  private readonly db: Db;
  private readonly configStore: ScrobbleConfigStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly onLog: (message: string) => void;
  private config: ScrobbleConfig;
  private state: ScrobbleState;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<void> | null = null;
  /** Keys already accepted by a remote service in this process; guards against double sends. */
  private readonly sent = new Set<string>();

  constructor(options: ScrobbleServiceOptions) {
    this.db = options.db;
    this.configStore = new ScrobbleConfigStore(options.db);
    this.fetchImpl = options.fetch ?? ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => globalThis.fetch(input, init));
    this.now = options.now ?? Date.now;
    this.onLog = options.onLog ?? ((message) => console.warn('[scrobble]', message));
    this.config = this.configStore.load();
    const saved = kvGet<unknown>(this.db, STATE_KEY, null);
    if (saved === null) {
      // First run: never backfill the whole listening history, start from the current row.
      this.state = emptyState(this.maxPlayId());
      this.persist();
    } else {
      this.state = normalizeState(saved);
    }
  }

  // ------------------------------------------------------------------ lifecycle

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, POLL_INTERVAL_MS);
    this.timer.unref?.();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inflight?.catch(() => {});
  }

  /** Runs one polling pass. Never rejects: a background failure must not surface anywhere. */
  tick(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = this.runSafely().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async runSafely(): Promise<void> {
    try {
      await this.run();
    } catch (error) {
      // A closed database means the app is shutting down; stop the timer instead of logging forever.
      if (isDatabaseClosedError(error)) {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        return;
      }
      this.noteError(errorMessage(error));
      this.persist();
    }
  }

  private async run(): Promise<void> {
    this.config = this.configStore.load();
    if (!this.config.enabled) {
      // While the master switch is off nothing may be sent, and plays that happened in the
      // meantime must not be replayed when it is turned back on.
      const maxId = this.maxPlayId();
      if (this.state.lastPlayId !== maxId || Object.keys(this.state.active).length) {
        this.state.lastPlayId = maxId;
        this.state.active = {};
        this.persist();
      }
      return;
    }
    this.detectNewPlays();
    this.trackActivePlays();
    this.persist();
    await this.advanceNowPlaying();
    await this.flushOutbox(this.now());
    this.persist();
  }

  // --------------------------------------------------------------------- state

  status(): ScrobbleStatus {
    this.config = this.configStore.load();
    const lastfmReady = lastfmConfigured(this.config.lastfm);
    const listenbrainzReady = listenbrainzConfigured(this.config.listenbrainz);
    return {
      enabled: this.config.enabled,
      lastfmConfigured: lastfmReady,
      listenbrainzConfigured: listenbrainzReady,
      lastfm: { enabled: this.config.lastfm.enabled, configured: lastfmReady, username: this.config.lastfm.username || null },
      listenbrainz: { enabled: this.config.listenbrainz.enabled, configured: listenbrainzReady, user: this.config.listenbrainz.user || null },
      active: Object.keys(this.state.active).length,
      pending: this.state.outbox.length,
      lastError: this.state.lastError,
      lastErrorAt: this.state.lastErrorAt,
    };
  }

  maskedConfig(): MaskedScrobbleConfig {
    this.config = this.configStore.load();
    return maskScrobbleConfig(this.config);
  }

  saveConfig(update: ScrobbleConfigUpdate): ScrobbleConfig {
    this.config = this.configStore.save(update);
    this.dropUnsendableOutbox();
    this.persist();
    this.requestSync();
    return this.config;
  }

  /** Schedules a pass soon without blocking the caller (routes use it after a config change). */
  requestSync(): void {
    void this.tick();
  }

  // ------------------------------------------------------------------- config

  async lastfmToken(): Promise<{ token: string; url: string }> {
    this.config = this.configStore.load();
    const { apiKey, apiSecret } = this.config.lastfm;
    if (!apiKey || !apiSecret) throw new ScrobbleValidationError('Сначала укажите API-ключ и секрет Last.fm');
    const token = await lastfmGetToken({ apiKey, apiSecret }, this.fetchImpl);
    kvSet(this.db, LASTFM_TOKEN_KEY, token);
    return { token, url: `${LASTFM_AUTH_URL}?api_key=${encodeURIComponent(apiKey)}&token=${encodeURIComponent(token)}` };
  }

  async lastfmSession(token?: string): Promise<{ ok: true; username: string }> {
    this.config = this.configStore.load();
    const { apiKey, apiSecret } = this.config.lastfm;
    if (!apiKey || !apiSecret) throw new ScrobbleValidationError('Сначала укажите API-ключ и секрет Last.fm');
    const value = (typeof token === 'string' && token.trim()) || kvGet<string>(this.db, LASTFM_TOKEN_KEY, '');
    if (!value) throw new ScrobbleValidationError('Нет токена Last.fm: начните вход заново');
    // Throws (with the Last.fm message) when the user has not approved the token yet.
    const session = await lastfmGetSession({ apiKey, apiSecret }, value, this.fetchImpl);
    this.config = this.configStore.save({
      lastfm: { sessionKey: session.sessionKey, username: session.username, enabled: true },
    });
    this.dropUnsendableOutbox();
    this.persist();
    this.requestSync();
    return { ok: true, username: session.username };
  }

  async testConnections(): Promise<ScrobbleTestReport> {
    this.config = this.configStore.load();
    const lastfm = await this.testLastfm();
    const listenbrainz = await this.testListenbrainz();
    return { ok: lastfm.ok || listenbrainz.ok, lastfm, listenbrainz };
  }

  private async testLastfm(): Promise<ScrobbleTestResult> {
    const config = this.config.lastfm;
    if (!lastfmConfigured(config)) {
      return { configured: false, ok: false, message: 'Last.fm не настроен: нужны API-ключ, секрет и ключ сессии' };
    }
    try {
      // There is no read-only Last.fm call that proves a session key; auth.getToken
      // proves the API key and secret pair, the session key surfaces on the first send.
      await lastfmGetToken({ apiKey: config.apiKey, apiSecret: config.apiSecret }, this.fetchImpl);
      const user = config.username ? ` · ${config.username}` : '';
      return { configured: true, ok: true, message: `API-ключ и секрет верны${user}. Ключ сессии проверится при первой отправке` };
    } catch (error) {
      return { configured: true, ok: false, message: errorMessage(error) };
    }
  }

  private async testListenbrainz(): Promise<ScrobbleTestResult> {
    const config = this.config.listenbrainz;
    if (!listenbrainzConfigured(config)) {
      return { configured: false, ok: false, message: 'ListenBrainz не настроен: нужен токен' };
    }
    try {
      const check = await listenbrainzValidateToken(config.token, this.fetchImpl);
      if (!check.valid) throw new Error(check.message || 'Токен ListenBrainz недействителен');
      if (check.username && check.username !== config.user) {
        this.config = this.configStore.save({ listenbrainz: { user: check.username } });
      }
      return { configured: true, ok: true, message: check.username ? `Токен действителен · ${check.username}` : 'Токен действителен' };
    } catch (error) {
      return { configured: true, ok: false, message: errorMessage(error) };
    }
  }

  // -------------------------------------------------------------------- plays

  private maxPlayId(): number {
    try {
      const row = q(this.db, 'SELECT COALESCE(MAX(id), 0) AS maxId FROM plays').get() as { maxId: number } | undefined;
      return Math.max(0, Number(row?.maxId) || 0);
    } catch {
      return 0;
    }
  }

  private detectNewPlays(): void {
    const maxId = this.maxPlayId();
    if (this.state.lastPlayId > maxId) this.state.lastPlayId = maxId;
    const rows = q(
      this.db,
      `SELECT p.id, p.started_at, p.ended_at, p.played_ms, p.duration_ms, p.end_reason,
              t.title, t.artist, t.album, t.duration
         FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
        WHERE p.id > ? ORDER BY p.id LIMIT ${MAX_NEW_PLAYS_PER_TICK}`,
    ).all(this.state.lastPlayId) as unknown as PlayRow[];
    for (const row of rows) {
      const play = this.playFromRow(row);
      this.state.lastPlayId = Math.max(this.state.lastPlayId, Number(row.id));
      const key = String(row.id);
      if (!play) {
        delete this.state.active[key];
        continue;
      }
      const finished = row.ended_at != null || row.end_reason != null;
      if (!finished) {
        if (!this.state.active[key]) {
          this.state.active[key] = { title: play.title, artist: play.artist, album: play.album, durationMs: play.durationMs, startedAt: play.startedAt, nowSent: false };
        }
        continue;
      }
      delete this.state.active[key];
      if (shouldScrobble({ playedMs: row.played_ms, durationMs: play.durationMs, endReason: row.end_reason })) {
        this.enqueue({ playId: Number(row.id), ...play });
      }
    }
  }

  private trackActivePlays(): void {
    for (const key of Object.keys(this.state.active)) {
      const row = q(
        this.db,
        `SELECT p.id, p.started_at, p.ended_at, p.played_ms, p.duration_ms, p.end_reason,
                t.title, t.artist, t.album, t.duration
           FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
          WHERE p.id = ?`,
      ).get(Number(key)) as unknown as PlayRow | undefined;
      if (!row) {
        delete this.state.active[key];
        continue;
      }
      const play = this.playFromRow(row);
      if (!play) {
        delete this.state.active[key];
        continue;
      }
      const finished = row.ended_at != null || row.end_reason != null;
      if (!finished) {
        this.state.active[key].durationMs = play.durationMs;
        continue;
      }
      delete this.state.active[key];
      if (shouldScrobble({ playedMs: row.played_ms, durationMs: play.durationMs, endReason: row.end_reason })) {
        this.enqueue({ playId: Number(row.id), ...play });
      }
    }
  }

  private playFromRow(row: PlayRow): { title: string; artist: string; album: string; durationMs: number; startedAt: number } | null {
    const title = String(row.title ?? '').trim();
    const artist = String(row.artist ?? '').trim();
    if (!title || !artist) return null;
    const durationMs = Number(row.duration_ms) > 0 ? Number(row.duration_ms) : Math.round((Number(row.duration) || 0) * 1000);
    return { title, artist, album: String(row.album ?? '').trim(), durationMs: Math.max(0, durationMs), startedAt: Number(row.started_at) || this.now() };
  }

  private async advanceNowPlaying(): Promise<void> {
    const entries = Object.entries(this.state.active)
      .map(([key, play]) => ({ id: Number(key), play }))
      .filter((entry) => Number.isFinite(entry.id))
      .sort((left, right) => left.id - right.id);
    if (!entries.length) return;
    const latest = entries[entries.length - 1];
    for (const entry of entries) if (entry.id !== latest.id && !entry.play.nowSent) entry.play.nowSent = true;
    const services = this.activeServices();
    if (latest.play.nowSent || !services.length) return;
    latest.play.nowSent = true;
    this.persist();
    const play: ScrobblePlay = { title: latest.play.title, artist: latest.play.artist, album: latest.play.album, durationMs: latest.play.durationMs };
    const results = await Promise.allSettled(services.map((service) => this.sendNowPlaying(service, play)));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) this.noteError(`Сейчас играет: ${errorMessage(failure.reason)}`);
  }

  private async sendNowPlaying(service: ServiceName, play: ScrobblePlay): Promise<void> {
    if (service === 'lastfm') {
      await lastfmNowPlaying(this.config.lastfm, play, this.fetchImpl);
      return;
    }
    await listenbrainzSubmit(this.config.listenbrainz.token, 'playing_now', play, this.fetchImpl);
  }

  private enqueue(input: { playId: number; title: string; artist: string; album: string; durationMs: number; startedAt: number }): void {
    const services = this.activeServices();
    if (!services.length) return;
    const timestamp = Math.max(1, Math.floor(input.startedAt / 1000));
    for (const service of services) {
      const key = `${service}:${input.playId}`;
      if (this.sent.has(key) || this.state.outbox.some((entry) => entry.key === key)) continue;
      this.state.outbox.push({
        key,
        service,
        playId: input.playId,
        title: input.title,
        artist: input.artist,
        album: input.album,
        durationMs: input.durationMs,
        timestamp,
        attempts: 0,
        nextAt: 0,
      });
    }
    if (this.state.outbox.length > OUTBOX_LIMIT) this.state.outbox.splice(0, this.state.outbox.length - OUTBOX_LIMIT);
    this.persist();
  }

  // ------------------------------------------------------------------- outbox

  private async flushOutbox(now: number): Promise<void> {
    if (!this.state.outbox.length) return;
    this.dropUnsendableOutbox();
    for (const entry of [...this.state.outbox]) {
      if (entry.nextAt > now) continue;
      if (!this.isServiceActive(entry.service)) continue;
      try {
        await this.deliverScrobble(entry);
        this.sent.add(entry.key);
        this.state.outbox = this.state.outbox.filter((candidate) => candidate.key !== entry.key);
        this.state.lastError = null;
        this.state.lastErrorAt = null;
      } catch (error) {
        entry.attempts += 1;
        entry.error = errorMessage(error).slice(0, LAST_ERROR_LIMIT);
        entry.nextAt = now + retryDelayMs(entry.attempts);
        this.noteError(entry.error);
      }
      this.persist();
    }
  }

  private async deliverScrobble(entry: OutboxEntry): Promise<void> {
    const play: ScrobblePlay = {
      title: entry.title,
      artist: entry.artist,
      album: entry.album,
      durationMs: entry.durationMs,
      timestamp: entry.timestamp,
    };
    if (entry.service === 'lastfm') {
      await lastfmScrobble(this.config.lastfm, play, this.fetchImpl);
      return;
    }
    await listenbrainzSubmit(this.config.listenbrainz.token, 'single', play, this.fetchImpl);
  }

  private dropUnsendableOutbox(): void {
    const before = this.state.outbox.length;
    this.state.outbox = this.state.outbox.filter((entry) => (entry.service === 'lastfm' ? lastfmConfigured(this.config.lastfm) : listenbrainzConfigured(this.config.listenbrainz)));
    if (this.state.outbox.length !== before) this.persist();
  }

  private activeServices(): ServiceName[] {
    const services: ServiceName[] = [];
    if (this.config.lastfm.enabled && lastfmConfigured(this.config.lastfm)) services.push('lastfm');
    if (this.config.listenbrainz.enabled && listenbrainzConfigured(this.config.listenbrainz)) services.push('listenbrainz');
    return services;
  }

  private isServiceActive(service: ServiceName): boolean {
    if (!this.config.enabled) return false;
    if (service === 'lastfm') return this.config.lastfm.enabled && lastfmConfigured(this.config.lastfm);
    return this.config.listenbrainz.enabled && listenbrainzConfigured(this.config.listenbrainz);
  }

  // -------------------------------------------------------------------- misc

  private noteError(message: string): void {
    const text = message.slice(0, LAST_ERROR_LIMIT);
    this.state.lastError = text;
    this.state.lastErrorAt = this.now();
    this.onLog(text);
  }

  private persist(): void {
    try {
      kvSet(this.db, STATE_KEY, this.state);
    } catch {
      // The database may already be closing during shutdown; the outbox retries later.
    }
  }
}
