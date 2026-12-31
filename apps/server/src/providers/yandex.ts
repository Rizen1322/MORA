import { createHash, randomUUID } from 'node:crypto';
import type { ReactionValue } from '@automix/core';
import type { AppConfig } from '../config.ts';
import { FfmpegTools } from '../ffmpeg.ts';
import type { Library, SourceRow, TrackRow } from '../library.ts';
import type { YandexReactionSession } from '../yandex-reactions.ts';
import { ProviderStore, StatusCache, hasSecureProviderStorage, isNativeProviderStorage, isOpfsProviderStorage, makeInfo, yandexNativeStorageRequired, type InfoParts } from './base.ts';
import { httpJson, normKey, type Capabilities, type ExternalTrack, type Provider, type ProviderInfo } from './types.ts';
import { YandexAudio, isYandexTrackId, validateYandexMediaUrl, type PreparedYandexAudio, type YandexDownloadVariant } from './yandex-audio.ts';
import { YandexCatalog } from './yandex-catalog.ts';
import { YandexUncensored, validateUncensoredMediaUrl, type UncensoredStatus } from './yandex-uncensored.ts';
import { networkFetch } from '../rust-network.ts';
import { SharedPreparation } from '../public/shared-preparation.ts';

export interface YandexWaveSetting {
  id: string;
  name: string;
  values: { name: string; seed: string }[];
}

const CAPS: Capabilities = {
  search: true,
  library: true,
  playlists: true,
  recommendations: true,
  playback: true,
  seek: true,
  pcm: true,
  analysis: true,
  mixing: true,
  caching: 'persistent',
};

const PARTS: InfoParts = {
  id: 'yandex',
  name: 'Яндекс Музыка (экспериментально)',
  kind: 'unofficial',
  official: false,
  caps: CAPS,
  notes: [
    'Неофициальный API (по исходникам MarshalX/yandex-music-api). Может перестать работать в любой момент.',
    'Поиск, ваши лайки и добавление по ссылке на трек. При добавлении полный MP3 подготавливается локально для AutoMix и разделения вокала.',
    'Нужен доступ к полному треку в вашем аккаунте. Превью и зашифрованные форматы не поддерживаются; качество зависит от доступного MP3-потока.',
    'Это экспериментальное подключение, не партнёрская интеграция Яндекса. Доступность аудио не определяет разрешение на его обработку или распространение.',
    'Токен вы вставляете сами; он хранится только в локальной базе backend.',
    'Восстановленные треки — необязательный каталог: включается в настройках и подменяет аудио только после проверки формата и длительности.',
  ],
  docs: ['https://github.com/MarshalX/yandex-music-api', 'https://ym-token.marshal.dev/'],
  fields: [{ key: 'token', label: 'OAuth-токен Яндекс Музыки', type: 'password', secret: true, help: 'Токен или ссылка после авторизации с access_token. Вставляйте только в это поле, не в чат.' }],
};

interface YTrack {
  id: string | number;
  title: string;
  artists?: { id?: string | number; name: string }[];
  albums?: { id: number; title?: string; version?: string; year?: number; genre?: string; coverUri?: string; ogImage?: string; trackPosition?: { index?: number; volume?: number } }[];
  durationMs?: number;
  coverUri?: string;
  ogImage?: string;
  available?: boolean;
  availableForPremiumUsers?: boolean;
  version?: string;
  lyricsInfo?: { hasAvailableSyncLyrics?: boolean; hasAvailableTextLyrics?: boolean };
  r128?: { i?: number; tp?: number };
}

interface YandexAudioMeta extends Record<string, unknown> {
  audioHash?: string;
  bitrate?: number;
  audioOrigin?: 'yandex' | 'uncensored';
  restoredUrl?: string;
}

interface WaveOptions {
  count?: number;
  exclude?: string[];
  seeds?: string[];
  primarySeed?: string;
  batchId?: string | null;
  fresh?: boolean;
  warmOnly?: boolean;
  signal?: AbortSignal;
}

export interface YandexWaveItem {
  yandexId: string;
  title: string;
  artist: string;
  trackId: string | null;
  error?: string;
}

export class UnavailableYandexTrack extends Error {}

export class YandexRequestError extends Error {
  constructor(readonly status: number, readonly providerCode: 'auth' | 'denied' | 'rate_limit' | 'service' |
    'offline' | 'connection' | 'dns' | 'tls' | 'timeout' | 'invalid_response', message: string, readonly retryAfterSeconds?: number) {
    super(message);
  }
}

// RFC 9110 §10.2.3. Do not feed decimal or signed values to Date.parse.
function retryDelay(value?: string): number | undefined {
  const field = value?.trim();
  if (!field || field.length > 128) return;
  if (/^\d+$/.test(field)) return Math.min(2_147_483_647, Number(field));
  if (!/^[A-Za-z]{3,9}(?:,| )/.test(field)) return;
  const deadline = Date.parse(field);
  if (Number.isFinite(deadline)) return Math.max(0, Math.min(2_147_483_647, Math.ceil((deadline - Date.now()) / 1000)));
}

interface YandexAccount { account?: { uid?: number | string; login?: string; displayName?: string } }

function accountInfo(status: YandexAccount): ProviderInfo {
  const account = status?.account;
  if (!account || !/^[1-9]\d{0,23}$/.test(String(account.uid))) {
    throw new YandexRequestError(502, 'invalid_response', 'Яндекс Музыка не подтвердила аккаунт');
  }
  return makeInfo(PARTS, 'connected', 'Аккаунт подключён. Добавляйте треки из поиска, лайков или по ссылке; доступ к аудио проверяется отдельно для каждого трека.', {
    hasSecret: true,
    account: account.displayName || account.login || String(account.uid),
  });
}

export class YandexProvider implements Provider {
  readonly id = 'yandex';
  readonly catalog: YandexCatalog;
  private cache = new StatusCache();
  private readonly base = process.env.YANDEX_API_BASE || 'https://api.music.yandex.net';
  private audio: YandexAudio;
  private readonly progressivePlayback: boolean;
  private readonly uncensored: YandexUncensored;
  private readonly uncensoredEnabled: () => boolean;
  private imports = new SharedPreparation<string>();
  private covers = new Map<string, Promise<string | null>>();
  private reactionGeneration = 0;
  private connectAttempt = 0;
  private waveCooldowns: Partial<Record<'rotor' | 'filters', { status: 429 | 503; until: number }>> = {};
  private reactionSnapshotVersion = 0;
  private reactionAccounts = new Map<string, Promise<string>>();
  private reactionSnapshot: { key: string; expiresAt: number; values: Map<string, ReactionValue> } | null = null;
  private reactionRead: { key: string; promise: Promise<Map<string, ReactionValue>> } | null = null;
  /** iPhone imports metadata; native downloads the audio. */
  metadataOnlyImport = false;
  localReactionFor?: (externalId: string) => ReactionValue | undefined;
  onReactionConnectionChanged?: () => void;
  constructor(
    private readonly store: ProviderStore,
    private readonly lib: Library,
    cfg: AppConfig,
    ff = new FfmpegTools(cfg.ffmpeg, cfg.ffprobe, cfg.decoderRust),
    options: { uncensoredEnabled?: () => boolean } = {},
  ) {
    this.progressivePlayback = Boolean(cfg.desktopPlaybackToken);
    this.uncensoredEnabled = () => !isOpfsProviderStorage() && options.uncensoredEnabled?.() === true;
    this.uncensored = new YandexUncensored({ dataDir: cfg.dataDir, enabled: this.uncensoredEnabled });
    this.audio = new YandexAudio(cfg, ff, this.base, (id, signal) => this.call<YandexDownloadVariant[]>('GET', `/tracks/${encodeURIComponent(id)}/download-info`, undefined, undefined, false, signal), {
      candidates: (id, signal, origin) => this.uncensored.candidates(id, signal, origin),
      failed: (url) => this.uncensored.failedUrl(url),
      succeeded: (url) => this.uncensored.succeeded(url),
    });
    this.catalog = new YandexCatalog((method, path, body, form, signal) => this.call(method, path, body, undefined, form, signal), () => !!this.token(), lib, this.base);
  }

  warmUncensored(): void {
    this.uncensored.warm();
  }

  resetUncensored(): void {
    this.uncensored.reset();
  }

  uncensoredStatus(): UncensoredStatus {
    return this.uncensored.status();
  }

  /** The phone reports a restored file it could not use; skip it for a while. */
  failUncensored(url: unknown): boolean {
    if (typeof url !== 'string') return false;
    try { validateUncensoredMediaUrl(url); } catch { return false; }
    this.uncensored.failedUrl(url);
    return true;
  }

  capabilities(): Capabilities {
    return CAPS;
  }

  private token(): string | null {
    return this.store.load(this.id).secret.token || null;
  }

  async lyrics(externalId: string, signal: AbortSignal): Promise<string | null> {
    const token = this.token();
    const id = externalId.split(':')[0];
    if (!token || !/^\d+$/.test(id) || !globalThis.crypto?.subtle) return null;
    let formats: ('LRC' | 'TEXT')[] = ['LRC', 'TEXT'];
    const sources = [...this.lib.tracksBySource(this.id, externalId), ...(externalId !== id ? this.lib.tracksBySource(this.id, id) : [])];
    for (const trackRow of sources) {
      const src = this.lib.sources(trackRow.id).find((s) => s.kind === 'remote' && s.provider === this.id);
      if (!src?.meta) continue;
      try {
        const meta = JSON.parse(src.meta) as { lyricsInfo?: { hasAvailableSyncLyrics?: boolean; hasAvailableTextLyrics?: boolean } };
        if (meta.lyricsInfo) {
          if (meta.lyricsInfo.hasAvailableSyncLyrics === false && meta.lyricsInfo.hasAvailableTextLyrics === false) return null;
          if (meta.lyricsInfo.hasAvailableSyncLyrics === false && meta.lyricsInfo.hasAvailableTextLyrics === true) formats = ['TEXT'];
          break;
        }
      } catch { /* ignore malformed meta */ }
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4500)]);
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode('p93jhgh689SBReK6ghtw62'),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    for (const format of formats) {
      deadline.throwIfAborted();
      const timeStamp = String(Math.floor(Date.now() / 1000));
      // Protocol used by tracks_lyrics in MarshalX/yandex-music-api.
      const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(id + timeStamp));
      const sign = Buffer.from(signature).toString('base64');
      const query = new URLSearchParams({ format, timeStamp, sign });
      let result: { downloadUrl?: string } | null;
      try {
        result = await this.call('GET', `/tracks/${id}/lyrics?${query}`, undefined, token, false, deadline);
      } catch (error) {
        if (!(error as Error).message.includes('HTTP 404')) throw error;
        continue;
      }
      if (!result?.downloadUrl) continue;
      const url = validateYandexMediaUrl(result.downloadUrl, this.base);
      const response = await networkFetch(url, { redirect: 'error', signal: deadline }, 400_000, 3);
      if (!response.ok) continue;
      const body = await response.text();
      if (body.trim() && body.length <= 200_000) return body;
    }
    return null;
  }
  async nativeSource(src: SourceRow, signal?: AbortSignal): Promise<import('@automix/core/native-preparation.ts').NativeMediaSource> {
    signal?.throwIfAborted();
    if (!this.token()) throw new Error('Подключите Яндекс Музыку');
    const baseId = String(src.external_id).split(':')[0];
    // A verified content hash means this recording is already fixed; the phone must not
    // silently swap it for another version when a cached file was evicted.
    const verified = typeof src.track_id === 'string'
      && /^[a-f\d]{64}$/.test(this.lib.get(src.track_id)?.content_hash ?? '');
    let substitutes: string[] = [];
    if (!verified) {
      const deadline = AbortSignal.timeout(1800);
      try { substitutes = await this.uncensored.nativeCandidates(baseId, signal ? AbortSignal.any([signal, deadline]) : deadline); }
      catch { signal?.throwIfAborted(); }
    }
    return { kind: 'yandex', externalId: String(src.external_id),
      ...(substitutes.length ? { substitutes } : {}) };
  }

  /** Mobile native catalog only; never exposed through /api/settings or /api/providers. */
  nativeCredentials(): { token: string; apiBase: string } | null {
    const token = this.token();
    return token ? { token, apiBase: this.base } : null;
  }

  private reactionKey(token = this.token()): string | null {
    return token ? createHash('sha256').update(token).digest('hex') : null;
  }

  private invalidateReactionSnapshot(): void {
    this.reactionSnapshotVersion++;
    this.reactionSnapshot = null;
    this.reactionRead = null;
  }

  private resetReactionConnection(): void {
    this.waveSettingsCache = undefined;
    const oldFilters = this.waveSettingsLifetime;
    this.waveSettingsLifetime = new AbortController();
    this.resetWaveSession();
    this.reactionGeneration++;
    this.waveCooldowns = {};
    oldFilters.abort();
    this.feedbackSessions.clear();
    this.playIds.clear();
    this.reactionAccounts.clear();
    this.invalidateReactionSnapshot();
    this.onReactionConnectionChanged?.();
  }

  cachedReactionFor(externalId: string): ReactionValue | undefined {
    return this.cachedReactions()(externalId);
  }

  cachedReactions(): (id: string) => ReactionValue | undefined {
    const cached = this.reactionSnapshot;
    if (!cached || cached.expiresAt <= Date.now() || cached.key !== this.reactionKey()) return () => undefined;
    return id => isYandexTrackId(id) ? cached.values.get(id.split(':')[0]) ?? 0 : undefined;
  }

  /** Capture an account connection without exposing its credential to callers. */
  reactionSession(): YandexReactionSession | null {
    const token = this.token();
    if (!token) return null;
    const key = this.reactionKey(token)!;
    const generation = this.reactionGeneration;
    const current = () => generation === this.reactionGeneration && this.reactionKey() === key;
    const assertCurrent = () => { if (!current()) throw new Error('Подключение Яндекс Музыки изменилось'); };
    const account = async (): Promise<string> => {
      assertCurrent();
      let pending = this.reactionAccounts.get(key);
      if (!pending) {
        pending = (async () => {
          try {
            const result = await this.call<{ account?: { uid?: unknown } }>('GET', '/account/status', undefined, token);
            assertCurrent();
            const uid = String(result?.account?.uid ?? '');
            if (!/^\d{1,20}$/.test(uid)) throw new Error('Некорректный аккаунт');
            return uid;
          } catch (error) {
            if (error instanceof YandexRequestError) throw error;
            throw new Error('Не удалось проверить аккаунт Яндекс Музыки');
          }
        })();
        this.reactionAccounts.set(key, pending);
        const captured = pending;
        void pending.catch(() => { if (this.reactionAccounts.get(key) === captured) this.reactionAccounts.delete(key); });
      }
      const uid = await pending;
      assertCurrent();
      return uid;
    };
    return {
      key, current, account,
      write: async (uid, kind, action, externalId) => {
        try {
          assertCurrent();
          if (!/^\d{1,20}$/.test(uid) || !isYandexTrackId(externalId)
            || !['likes', 'dislikes'].includes(kind) || !['add-multiple', 'remove'].includes(action)) throw new Error('Некорректная реакция');
          if (uid !== await account()) throw new Error('Аккаунт изменился');
          assertCurrent();
          const result = await this.call<{ revision?: unknown }>('POST', `/users/${uid}/${kind}/tracks/${action}`,
            { 'track-ids': externalId }, token, true);
          assertCurrent();
          if (!result || typeof result !== 'object' || !Number.isSafeInteger(result.revision) || Number(result.revision) < 0) throw new Error('Ответ не подтверждает запись');
          // Keep the account snapshot usable: patch the confirmed change instead of dropping it.
          const snapshot = this.reactionSnapshot, baseId = externalId.split(':')[0], value: ReactionValue = kind === 'likes' ? 1 : -1;
          this.invalidateReactionSnapshot();
          if (snapshot?.key === key) {
            if (action === 'add-multiple') snapshot.values.set(baseId, value);
            else if (snapshot.values.get(baseId) === value) snapshot.values.delete(baseId);
            this.reactionSnapshot = snapshot;
          }
          this.catalog.invalidate();
        } catch {
          throw new Error('Не удалось сохранить реакцию в Яндекс Музыке');
        }
      },
    };
  }

  /** A complete snapshot is required so a failed list never becomes a false neutral reaction. */
  async readReactions(): Promise<Map<string, ReactionValue>> {
    const session = this.reactionSession();
    if (!session) throw new Error('Подключите Яндекс Музыку для чтения реакций');
    const cached = this.reactionSnapshot;
    if (cached && cached.key === session.key && cached.expiresAt > Date.now()) return new Map(cached.values);
    const reading = this.reactionRead;
    if (reading && reading.key === session.key) return new Map(await reading.promise);
    const token = this.token()!;
    const version = this.reactionSnapshotVersion;
    const promise = (async () => {
      try {
        const uid = await session.account();
        if (!session.current()) throw new Error('Подключение изменилось');
        const lists = await Promise.all((['likes', 'dislikes'] as const).map(async (kind) => {
          const result = await this.call<{ library?: { tracks?: { id?: unknown }[] } }>('GET', `/users/${uid}/${kind}/tracks`, undefined, token);
          if (!result?.library || !Array.isArray(result.library.tracks)) throw new Error('Некорректный список реакций');
          return result.library.tracks;
        }));
        if (!session.current() || version !== this.reactionSnapshotVersion) throw new Error('Реакции изменились');
        const values = new Map<string, ReactionValue>();
        lists.forEach((tracks, index) => {
          for (const track of tracks) {
            const id = String(track?.id ?? '');
            if (isYandexTrackId(id)) values.set(id.split(':')[0], index === 0 ? 1 : -1);
          }
        });
        this.reactionSnapshot = { key: session.key, expiresAt: Date.now() + 120_000, values };
        return values;
      } catch {
        throw new Error('Не удалось получить реакции Яндекс Музыки');
      }
    })();
    this.reactionRead = { key: session.key, promise };
    try { return new Map(await promise); }
    finally { if (this.reactionRead?.promise === promise) this.reactionRead = null; }
  }

  private async call<T>(method: 'GET' | 'POST', p: string, body?: unknown, token = this.token(), form = false, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    signal?.throwIfAborted();
    if (!token) throw new YandexRequestError(401, 'auth', 'Подключите Яндекс Музыку');
    const rotor = p.startsWith('/rotor/session/') && (p.endsWith('/new') || p.endsWith('/tracks'));
    const connection = this.reactionGeneration;
    const scope = rotor ? 'rotor' : p.startsWith('/rotor/wave/settings?') ? 'filters' : undefined;
    const cooldown = scope && this.waveCooldowns[scope];
    if (cooldown && cooldown.until > Date.now()) {
      throw this.busy(cooldown.status, Math.ceil((cooldown.until - Date.now()) / 1000));
    }
    const r = await httpJson<{ result: T; error?: { name: string; message: string } }>(`${this.base}${p}`, {
      method,
      signal,
      timeoutMs,
      redirect: 'error',
      headers: {
        Authorization: `OAuth ${token}`,
        Accept: 'application/json',
        'X-Yandex-Music-Client': 'YandexMusicAndroid/24023621',
        ...(body ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
      },
      body: body ? (form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body)) : undefined,
    }).catch((error: unknown) => {
      signal?.throwIfAborted();
      if ((error as Error)?.name === 'AbortError') throw error;
      const category = (error as { networkCode?: string })?.networkCode;
      if (category === 'timeout' || (error as Error)?.name === 'TimeoutError') {
        throw new YandexRequestError(504, 'timeout', 'Яндекс Музыка не ответила вовремя');
      }
      if (category === 'offline') throw new YandexRequestError(503, 'offline', 'Нет подключения к интернету');
      if (category === 'connection') throw new YandexRequestError(503, 'connection', 'Соединение с Яндекс Музыкой прервано');
      if (category === 'dns') throw new YandexRequestError(502, 'dns', 'Не удалось найти сервер Яндекс Музыки');
      if (category === 'tls') throw new YandexRequestError(502, 'tls', 'Не удалось установить защищённое соединение с Яндекс Музыкой');
      throw new YandexRequestError(502, 'service', 'Нет ответа от Яндекс Музыки');
    });
    if (r.status === 401) throw new YandexRequestError(401, 'auth', 'Токен не принят. Подключите Яндекс Музыку заново');
    if (r.status === 403) throw new YandexRequestError(403, 'denied', 'У аккаунта нет доступа к этому действию в Яндекс Музыке');
    if (r.status === 429 || r.status === 503) {
      const delay = retryDelay(r.retryAfter) ?? (r.status === 429 ? 12 : undefined);
      if (scope && delay && connection === this.reactionGeneration) {
        const until = Date.now() + delay * 1000;
        const active = this.waveCooldowns[scope];
        if (!active || active.until < until) this.waveCooldowns[scope] = { status: r.status, until };
      }
      throw this.busy(r.status, delay);
    }
    if (!r.body || r.body.error || r.status >= 400) {
      throw new YandexRequestError(502, 'service', 'Яндекс Музыка не выполнила запрос (HTTP ' + r.status + ')');
    }
    return r.body.result;
  }

  private busy(status: 429 | 503, seconds?: number) {
    const message = status === 429 ? 'Яндекс Музыка временно ограничила запросы' : 'Яндекс Музыка временно недоступна';
    return new YandexRequestError(status, status === 429 ? 'rate_limit' : 'service',
      message + (seconds ? '. Повторите через ' + seconds + ' с.' : '. Повторите позже.'), seconds);
  }

  async info(force = false): Promise<ProviderInfo> {
    if (isOpfsProviderStorage()) return makeInfo(PARTS, 'unavailable', yandexNativeStorageRequired);
    if (isNativeProviderStorage() && !hasSecureProviderStorage) return makeInfo(PARTS, 'unavailable', 'Защищённое хранилище недоступно');
    return this.cache.get(force, async () => {
      const token = this.token();
      if (!token) return makeInfo(PARTS, 'needs_credentials', 'Подключите аккаунт: поиск, лайки и подготовка доступных полных треков для AutoMix');
      try {
        return accountInfo(await this.call<YandexAccount>('GET', '/account/status', undefined, token));
      } catch (e) {
        return makeInfo(PARTS, 'error', `Не удалось подключиться: ${(e as Error).message}`, { hasSecret: true });
      }
    });
  }

  async connect(_c: Record<string, string>, secret: Record<string, string>): Promise<void> {
    if (isOpfsProviderStorage()) throw new Error(yandexNativeStorageRequired);
    if (isNativeProviderStorage() && !hasSecureProviderStorage) throw new Error('Защищённое хранилище недоступно');
    let token = (secret.token ?? '').trim().replace(/^OAuth\s+/i, '');
    if (/^https?:\/\//i.test(token)) {
      try {
        const u = new URL(token);
        token = new URLSearchParams(u.hash.slice(1)).get('access_token') ?? u.searchParams.get('access_token') ?? '';
      } catch { token = ''; }
    }
    if (!token) token = this.token() ?? '';
    if (!token) throw new Error('Вставьте токен');
    if (token.length > 8192 || /\s|[\r\n]/.test(token)) throw new Error('Некорректный формат токена');
    const attempt = ++this.connectAttempt;
    const verified = accountInfo(await this.call<YandexAccount>('GET', '/account/status', undefined, token));
    if (attempt !== this.connectAttempt) throw new DOMException('Подключение изменилось', 'AbortError');
    this.store.save(this.id, {}, { token }, true);
    this.cache.reset(verified);
    this.catalog.clear();
    this.resetReactionConnection();
  }

  async disconnect(): Promise<void> {
    this.connectAttempt++;
    this.store.clear(this.id);
    this.cache.reset();
    this.catalog.clear();
    this.resetReactionConnection();
  }

  private matcher(): Map<string, string> {
    const m = new Map<string, string>();
    if (this.metadataOnlyImport) return m;
    for (const t of this.lib.all()) if (t.status === 'ok') m.set(this.matchKey(t.artist, t.title), t.id);
    return m;
  }

  private matchKey(artist: string, title: string): string {
    // Preserve Live/Remix/version words: they identify different recordings.
    return normKey(artist, '') + title.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  private item(t: YTrack, m: Map<string, string>): YandexWaveItem {
    const external = this.external(t);
    const artist = external.artist;
    const yandexId = external.externalId;
    const remote = this.lib.tracksBySource(this.id, yandexId).find((r) => r.provider === this.id);
    // Mobile resolves audio later. A title match must never select another provider.
    if (this.metadataOnlyImport) return { yandexId, title: external.title, artist, trackId: remote?.id ?? null };
    const matched = m.get(this.matchKey(artist, external.title));
    const local = matched ? this.lib.get(matched) : null;
    const matchingDuration = local && external.duration > 0 && Math.abs(local.duration - external.duration) <= Math.max(1, external.duration * 0.02);
    return { yandexId, title: external.title, artist, trackId: remote?.id ?? (matchingDuration ? matched! : null) };
  }

  /** Prepare only a small playable batch, never the whole recommendation catalog. */
  private async prepareWave(items: YandexWaveItem[], count = 2, tracks: YTrack[] = [], signal?: AbortSignal): Promise<YandexWaveItem[]> {
    signal?.throwIfAborted();
    let ready = items.filter((item) => item.trackId).length;
    let attempts = 0, cursor = 0;
    const pending = items.filter((item) => !item.trackId);
    while (ready < count && attempts < count + 1 && cursor < pending.length) {
      // Two downloads at most; reserve room for both before dispatching.
      const size = Math.min(2, count - ready, count + 1 - attempts, pending.length - cursor);
      const batch = pending.slice(cursor, cursor + size);
      cursor += size;
      attempts += size;
      await Promise.all(batch.map(async (item) => {
        try {
          const deferAudio = this.metadataOnlyImport || this.progressivePlayback;
          const known = deferAudio && tracks.find(track => String(track.id).split(':')[0] === item.yandexId.split(':')[0]);
          const request: ExternalTrack = { externalId: item.yandexId, title: item.title, artist: item.artist,
            album: '', duration: 0, coverUrl: null, pageUrl: null, license: null, playable: true };
          if (known) item.trackId = await this.saveTrack(known, item.yandexId.split(':')[1], true);
          else item.trackId = await (deferAudio ? this.importForPlayback(request) : this.importTrack(request));
          ready++;
        } catch (e) { item.error = (e as Error).message; }
      }));
      signal?.throwIfAborted();
    }
    return items;
  }

  private waveLifetime = new AbortController();
  private waveInvalidatedSessions = new Set<string>();
  private feedbackSessions = new Set<string>();
  private waveActiveSessions = new Set<string>();
  private waveBuffer = new Map<string, { at: number; batchId: string | null; sequence: { track: YTrack }[] }>();
  private playIds = new Map<string, string>();

  // A speculative rotor response is single-use. Do not register playback,
  // import library rows or advance the active buffer before Play.
  private pendingRotor?: { key: string; at: number; response: Promise<{
    radioSessionId: string; batchId?: string; sequence: { track: YTrack }[]; unknownSession?: boolean;
  }> };

  private async openRotor(seeds: string[], queue: string[], warm: boolean, signal?: AbortSignal, sid?: string, batchId?: string | null) {
    const key = JSON.stringify([seeds, queue, sid, batchId]);
    const generation = this.reactionGeneration;
    const pending = this.pendingRotor;
    if (pending?.key === key && Date.now() - pending.at < 45000) {
      if (!warm) this.pendingRotor = undefined;
      try {
        const result = await pending.response;
        if (generation !== this.reactionGeneration) throw new Error("Аккаунт Яндекса изменился");
        signal?.throwIfAborted();
        return result;
      } catch (error) {
        if (warm || signal?.aborted || generation !== this.reactionGeneration ||
          (error instanceof YandexRequestError && ([401, 403, 429].includes(error.status) || error.retryAfterSeconds))) throw error;
      }
    }
    const response = this.call<{ radioSessionId: string; batchId?: string; sequence: { track: YTrack }[]; unknownSession?: boolean }>(
      'POST', sid ? `/rotor/session/${encodeURIComponent(sid)}/tracks` : '/rotor/session/new',
      sid ? { queue, ...(batchId ? { batchId } : {}) }
        : { seeds, includeTracksInResponse: true, interactive: true, ...(queue.length ? { queue } : {}) },
      undefined, false, signal, warm ? 3000 : undefined);
    if (warm) {
      this.pendingRotor = { key, at: Date.now(), response };
      void response.catch(() => { if (this.pendingRotor?.response === response) this.pendingRotor = undefined; });
    }
    return response;
  }

  async warmCandidates(ids: string[]) {
    if (!this.uncensoredEnabled()) return;
    await Promise.all(ids.slice(0, 3).map(id =>
      this.uncensored.nativeCandidates(id.split(':')[0], AbortSignal.timeout(1800)).catch(() => [])));
  }

  resetWaveSession(): void {
    const previous = this.waveLifetime;
    this.waveLifetime = new AbortController();
    previous.abort();
    this.pendingRotor = undefined;
    this.waveBuffer.clear();
    for (const sid of this.waveActiveSessions) {
      this.waveInvalidatedSessions.add(sid);
      if (this.waveInvalidatedSessions.size > 100) {
        const first = this.waveInvalidatedSessions.values().next().value;
        if (first !== undefined) this.waveInvalidatedSessions.delete(first);
      }
    }
    this.waveActiveSessions.clear();
  }

  /** «Моя волна» Яндекса, сопоставленная с вашей медиатекой. */
  async wave(sessionId?: string | null, queue: string[] = [], options?: WaveOptions) {
    const lifetime = this.waveLifetime.signal, caller = options?.signal;
    if (!caller) return this.waveBatch(sessionId, queue, options, lifetime);
    caller.throwIfAborted();
    const child = new AbortController();
    const cancel = () => child.abort(caller.aborted ? caller.reason : lifetime.reason);
    lifetime.addEventListener('abort', cancel, { once: true });
    caller.addEventListener('abort', cancel, { once: true });
    try { return await this.waveBatch(sessionId, queue, options, child.signal); }
    finally {
      lifetime.removeEventListener('abort', cancel);
      caller.removeEventListener('abort', cancel);
    }
  }

  private async waveBatch(sessionId: string | null | undefined, queue: string[], options: WaveOptions | undefined,
    signal: AbortSignal): Promise<{ sessionId: string; batchId: string | null; items: YandexWaveItem[] }> {
    signal.throwIfAborted();
    const m = this.matcher();
    const count = Math.max(1, Math.min(4, Math.trunc(options?.count ?? 2)));
    const excluded = new Set((options?.exclude ?? []).map((id) => id.split(':')[0]));
    const seeds = [...new Set([options?.primarySeed ?? 'user:onyourwave', ...(options?.seeds ?? [])])];
    // Bound each response independently. An excluded first page must not hide
    // every later page, and excluded IDs need no database lookup.
    const page = (rows?: { track: YTrack }[]) => Array.isArray(rows)
      ? rows.slice(0, 100).filter(row => row?.track?.id && isYandexTrackId(String(row.track.id))) : [];
    const filterSequence = (sequence: { track: YTrack }[]) => {
      const seen = new Set<string>(), items: YandexWaveItem[] = [];
      for (const { track } of sequence) {
        const id = String(track.id).split(':')[0];
        if (seen.has(id) || excluded.has(id)) continue;
        const item = this.item(track, m);
        if (this.localReactionFor?.(item.yandexId) === -1 || this.localReactionFor?.(id) === -1) continue;
        seen.add(id);
        items.push(item);
        if (items.length === 100) break;
      }
      return items;
    };
    const saveTail = (sid: string, batchId: string | null, sequence: { track: YTrack }[], consumedItems: YandexWaveItem[]) => {
      if (!sid) return;
      this.waveActiveSessions.add(sid);
      if (this.waveActiveSessions.size > 100) this.waveActiveSessions.delete(this.waveActiveSessions.values().next().value!);
      this.feedbackSessions.add(sid);
      if (this.feedbackSessions.size > 100) this.feedbackSessions.delete(this.feedbackSessions.values().next().value!);
      // The native player takes at most count playable entries. A known row
      // beyond that window has not played merely because it already has an ID.
      const ready = consumedItems.filter(i => i.trackId);
      const consumed = this.metadataOnlyImport ? ready.slice(0, count) : ready;
      const consumedBaseIds = new Set(consumed.map(i => i.yandexId.split(':')[0]));
      const remaining = new Set(consumedBaseIds);
      let lastConsumedIdx = -1;
      for (let i = 0; i < sequence.length; i++) {
        const baseId = String(sequence[i].track.id).split(':')[0];
        if (remaining.delete(baseId)) lastConsumedIdx = i;
      }
      const tail = lastConsumedIdx >= 0
        ? sequence.slice(lastConsumedIdx + 1).filter(row => !consumedBaseIds.has(String(row.track.id).split(':')[0])) : [];
      if (tail.length) {
        this.waveBuffer.set(sid, { at: Date.now(), batchId, sequence: tail });
        if (this.waveBuffer.size > 20) {
          const first = this.waveBuffer.keys().next().value;
          if (first !== undefined) this.waveBuffer.delete(first);
        }
      } else {
        this.waveBuffer.delete(sid);
      }
    };
    const prepare = async (sid: string, batchId: string | null, sequence: { track: YTrack }[]) => {
      signal.throwIfAborted();
      const items = filterSequence(sequence);
      // Start catalogue and file checks while the wave metadata is being saved.
      if (this.metadataOnlyImport) void this.warmCandidates(items.slice(0, count).map(item => item.yandexId));
      const prepared = await this.prepareWave(items, count, sequence.map(s => s.track), signal);
      signal.throwIfAborted();
      saveTail(sid, batchId, sequence, prepared);
      return prepared;
    };
    const extractIds = (sequence: { track: YTrack }[]) => sequence.map((s) => {
      const id = String(s.track.id);
      return s.track.albums?.[0]?.id ? `${id}:${s.track.albums[0].id}` : id;
    });
    const fetchMoreTracks = async (sid: string, initialSeq: { track: YTrack }[], initialBatch: string | null, baseQueue: string[], maxHops: number) => {
      let sequence = initialSeq;
      let batchId = initialBatch;
      let nextQueue = [...new Set([...baseQueue, ...extractIds(sequence)])].slice(-100);
      for (let hop = 0; hop < maxHops && excluded.size > 0 && filterSequence(sequence).length < count; hop++) {
        try {
          const next = await this.call<{ sequence?: { track: YTrack }[]; batchId?: string; unknownSession?: boolean }>(
            'POST',
            `/rotor/session/${encodeURIComponent(sid)}/tracks`,
            { queue: nextQueue, ...(batchId ? { batchId } : {}) },
            undefined,
            false,
            signal,
          );
          signal.throwIfAborted();
          const more = page(next.sequence);
          if (next.unknownSession || !more.length) break;
          sequence = [...sequence, ...more];
          if (next.batchId) batchId = next.batchId;
          nextQueue = [...new Set([...nextQueue, ...extractIds(more)])].slice(-100);
        } catch (error) {
          signal.throwIfAborted();
          if (!filterSequence(sequence).length) throw error;
          break;
        }
      }
      return { sequence, batchId };
    };

    if (options?.warmOnly) {
      const existing = !options.fresh && sessionId && !this.waveInvalidatedSessions.has(sessionId) ? sessionId : null;
      const buffer = existing ? this.waveBuffer.get(existing) : undefined;
      const sequence = buffer && Date.now() - buffer.at < 600_000 && filterSequence(buffer.sequence).length
        ? buffer.sequence
        : (await this.openRotor(seeds, queue, true, signal, existing ?? undefined, existing ? options.batchId : undefined)).sequence;
      signal.throwIfAborted();
      const items = filterSequence(page(sequence)).slice(0, 1);
      void this.warmCandidates(items.map(item => item.yandexId));
      return { sessionId: '', batchId: null, items };
    }
    if (options?.fresh && sessionId) this.waveBuffer.delete(sessionId);
    const activeSessionId = !options?.fresh && sessionId && !this.waveInvalidatedSessions.has(sessionId) ? sessionId : null;
    const activeBatchId = options?.batchId ?? null;

    if (activeSessionId) {
      const cachedEntry = options?.exclude !== undefined ? this.waveBuffer.get(activeSessionId) : undefined;
      const buffered = cachedEntry && Date.now() - cachedEntry.at < 600_000 ? cachedEntry : null;
      if (!buffered && options?.exclude !== undefined) this.waveBuffer.delete(activeSessionId);
      if (buffered && filterSequence(buffered.sequence).length >= (this.metadataOnlyImport ? 1 : count)) {
        const usedBatchId = buffered.batchId ?? activeBatchId;
        const items = await prepare(activeSessionId, usedBatchId, buffered.sequence);
        if (items.some(item => item.trackId)) return { sessionId: activeSessionId, batchId: usedBatchId, items };
      }
      const r = await this.openRotor(seeds, queue, false, signal, activeSessionId, activeBatchId);
      signal.throwIfAborted();
      if (!r.unknownSession) {
        const reusable = buffered && this.waveBuffer.get(activeSessionId) === buffered;
        const combined = [...(reusable ? buffered.sequence : []), ...page(r.sequence)];
        const resolved = await fetchMoreTracks(activeSessionId, combined, r.batchId ?? buffered?.batchId ?? activeBatchId, queue, 2);
        return { sessionId: activeSessionId, batchId: resolved.batchId, items: await prepare(activeSessionId, resolved.batchId, resolved.sequence) };
      }
      this.waveBuffer.delete(activeSessionId);
      // Sessions expire server-side; preserve exclusions when opening a replacement.
    }
    const r = await this.openRotor(seeds, queue, false, signal);
    signal.throwIfAborted();
    if (r.radioSessionId) this.waveInvalidatedSessions.delete(r.radioSessionId);
    const resolved = r.radioSessionId
      ? await fetchMoreTracks(r.radioSessionId, page(r.sequence), r.batchId ?? null, queue, 3)
      : { sequence: page(r.sequence), batchId: r.batchId ?? null };
    return { sessionId: r.radioSessionId, batchId: resolved.batchId, items: await prepare(r.radioSessionId, resolved.batchId, resolved.sequence) };
  }

  private waveSettingsCache?: { at: number; groups: YandexWaveSetting[] };
  private waveSettingsLifetime = new AbortController();
  private readonly waveSettingsReads = new SharedPreparation<{ groups: YandexWaveSetting[] }, number>();

  /** Browse recommendations without importing audio, touching the playback buffer, or sending feedback. */
  async wavePreview(seeds: string[] = [], signal?: AbortSignal): Promise<ExternalTrack[]> {
    const result = await this.call<{ sequence?: { track: YTrack }[] }>('POST', '/rotor/session/new', {
      seeds: [...new Set(['user:onyourwave', ...seeds])],
      includeTracksInResponse: true,
      interactive: true,
    }, undefined, false, signal);
    const items: ExternalTrack[] = [];
    const seen = new Set<string>();
    for (const { track } of result.sequence ?? []) {
      if (!track?.id) continue;
      const item = this.external(track);
      const id = item.externalId.split(':')[0];
      if (!item.playable || seen.has(id) || this.localReactionFor?.(item.externalId) === -1 || this.localReactionFor?.(id) === -1) continue;
      seen.add(id);
      items.push(item);
      if (items.length >= 5) break;
    }
    return items;
  }

  /** Labels and serialized seeds belong to the provider, never approximate local moods. */
  async waveSettings(signal?: AbortSignal): Promise<{ groups: YandexWaveSetting[] }> {
    signal?.throwIfAborted();
    const cached = this.waveSettingsCache;
    if (cached && Date.now() >= cached.at && Date.now() - cached.at < 300_000) return { groups: cached.groups };
    const generation = this.reactionGeneration;
    const account = this.waveSettingsLifetime.signal;
    const read = (listener: AbortSignal) => this.waveSettingsReads.run(generation, { signal: listener },
      worker => this.readWaveSettings(generation, worker));
    if (!signal) return read(account);
    // The JSC polyfill for AbortSignal.any retains listeners after success.
    // Detach both listeners when the caller leaves, including cache misses.
    const subscriber = new AbortController();
    const cancel = () => subscriber.abort(signal.aborted ? signal.reason : account.reason);
    account.addEventListener('abort', cancel, { once: true });
    signal.addEventListener('abort', cancel, { once: true });
    try { return await read(subscriber.signal); }
    finally {
      account.removeEventListener('abort', cancel);
      signal.removeEventListener('abort', cancel);
    }
  }

  private async readWaveSettings(generation: number, signal: AbortSignal): Promise<{ groups: YandexWaveSetting[] }> {
    const r = await this.call<{ settingRestrictions?: Record<string, { name?: string; possibleValues?: { name?: string; serializedSeed?: string }[] }> }>(
      'GET', '/rotor/wave/settings?seeds=user%3Aonyourwave', undefined, undefined, false, signal);
    signal.throwIfAborted();
    if (generation !== this.reactionGeneration) throw new DOMException('Подключение изменилось', 'AbortError');
    if (!r?.settingRestrictions || typeof r.settingRestrictions !== 'object' || Array.isArray(r.settingRestrictions)) {
      throw new YandexRequestError(502, 'invalid_response', 'Не удалось прочитать фильтры Яндекс Музыки');
    }
    const groups = Object.entries(r.settingRestrictions).flatMap(([id, group]) => {
      if (!id || !Array.isArray(group?.possibleValues)) return [];
      const seen = new Set<string>();
      const values = group.possibleValues.flatMap(v => {
        if (typeof v?.name !== 'string' || !v.name.trim() || typeof v.serializedSeed !== 'string' ||
            !/^setting[A-Za-z]+:[a-zA-Z0-9_-]{1,80}$/.test(v.serializedSeed) || seen.has(v.serializedSeed)) return [];
        seen.add(v.serializedSeed);
        return [{ name: v.name.slice(0, 120), seed: v.serializedSeed }];
      });
      const name = typeof group.name === 'string' && group.name.length ? group.name.slice(0, 120) : id;
      return values.length ? [{ id, name, values }] : [];
    });
    this.waveSettingsCache = { at: Date.now(), groups };
    return { groups };
  }

  async feedback(sessionId: string, batchId: string | null, event: { type: 'radioStarted' | 'trackStarted' | 'trackFinished' | 'skip' | 'like' | 'dislike'; trackId?: string; totalPlayedSeconds?: number; from?: string }): Promise<void> {
    // A restored queue may exist on cold launch. After an explicit account
    // change accept only sessions opened by this connection. Retuning the
    // current account may still leave the previous song playing until EOF.
    if (this.reactionGeneration && !this.feedbackSessions.has(sessionId)) return;
    const connection = this.reactionGeneration;
    const from = event.from || 'mobile-radio-user-onyourwave';
    if (event.type === 'trackStarted' && event.trackId) {
      const key = `${sessionId}:${event.trackId.split(':')[0]}`;
      this.playIds.set(key, randomUUID());
      if (this.playIds.size > 200) {
        const first = this.playIds.keys().next().value;
        if (first !== undefined) this.playIds.delete(first);
      }
    }
    await this.call('POST', `/rotor/session/${encodeURIComponent(sessionId)}/feedback`, {
      event: { ...event, from, timestamp: new Date().toISOString() },
      ...(event.type === 'radioStarted' ? {} : { batchId: batchId ?? undefined }),
    });
    if (connection !== this.reactionGeneration) return;
    if ((event.type === 'trackFinished' || (event.type === 'skip' && (event.totalPlayedSeconds ?? 0) >= 3)) && event.trackId) {
      const key = `${sessionId}:${event.trackId.split(':')[0]}`;
      const playId = this.playIds.get(key);
      this.playIds.delete(key);
      void this.scrobblePlayAudio(event.trackId, event.totalPlayedSeconds ?? 0, from, playId);
    }
  }

  scrobbleTrackPlay(trackId: string, playedSeconds: number, from = 'desktop-library'): void {
    if (!this.token()) return;
    const track = this.lib.get(trackId);
    if (!track || track.provider !== this.id) return;
    const src = this.lib.sources(trackId).find((s) => s.kind === 'remote' && s.provider === this.id);
    if (!src?.external_id) return;
    void this.scrobblePlayAudio(String(src.external_id), playedSeconds, from);
  }

  private async scrobblePlayAudio(rawTrackId: string, playedSeconds: number, from: string, playId?: string): Promise<void> {
    try {
      const [trackId, albumId] = rawTrackId.split(':');
      if (!trackId) return;
      const played = Math.max(0, Math.round(playedSeconds));
      const payload: Record<string, string> = {
        'track-id': trackId,
        from,
        'play-id': playId || randomUUID(),
        'from-cache': 'false',
        timestamp: new Date().toISOString(),
        'total-played-seconds': String(played),
        'end-position-seconds': String(played),
      };
      if (albumId) payload['album-id'] = albumId;
      const knownDuration = this.lib.tracksBySource(this.id, rawTrackId)[0]?.duration
        ?? (trackId !== rawTrackId ? this.lib.tracksBySource(this.id, trackId)[0]?.duration : undefined);
      if (knownDuration && Number.isFinite(knownDuration) && knownDuration > 0) {
        payload['track-length-seconds'] = String(Math.round(knownDuration));
      }
      await this.call('POST', '/play-audio', payload, this.token(), true);
    } catch {
      // Best-effort scrobble must never fail feedback or wave playback.
    }
  }

  async likes(): Promise<YandexWaveItem[]> {
    const st = await this.call<{ account: { uid: number } }>('GET', '/account/status');
    const lib = await this.call<{ library: { tracks: { id: string; albumId?: string }[] } }>('GET', `/users/${st.account.uid}/likes/tracks`);
    const ids = lib.library.tracks.slice(0, 300).map((t) => (t.albumId ? `${t.id}:${t.albumId}` : t.id));
    if (!ids.length) return [];
    const details: YTrack[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = await this.call<YTrack[]>('POST', '/tracks', { 'track-ids': ids.slice(i, i + 100).join(',') }, this.token(), true);
      if (Array.isArray(chunk)) details.push(...chunk);
    }
    const m = this.matcher();
    const byId = new Map(details.map((t) => [String(t.id), t]));
    return ids.flatMap((id) => { const t = byId.get(id.split(':')[0]); return t ? [this.item(t, m)] : []; });
  }

  async playlists(): Promise<{ kind: string; name: string; count: number }[]> {
    const session = this.reactionSession();
    if (!session) throw Error('Подключите Яндекс Музыку');
    const uid = await session.account();
    const rows = await this.call<{ kind: string | number; title: string; trackCount: number }[]>('GET', `/users/${uid}/playlists/list`);
    if (!session.current()) throw Error('Подключение Яндекса изменилось');
    if (!Array.isArray(rows) || rows.length > 1000) throw Error('Яндекс не вернул список плейлистов');
    return rows.filter(row => /^\d{1,24}$/.test(String(row.kind)) && typeof row.title === 'string')
      .map(row => ({ kind: String(row.kind), name: row.title.slice(0, 120), count: Math.max(0, Number(row.trackCount) || 0) }));
  }
  async importPlaylist(kind: string, owner?: string, saveTracks = true) {
    const shared = owner === undefined && /^(?:[a-z]{2}\.)?[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(kind);
    if (!shared && (!/^\d{1,24}$/.test(kind) || (owner !== undefined && !/^[\w.-]{1,64}$/.test(owner)))) throw Error('Некорректный адрес плейлиста');
    const session = this.reactionSession();
    if (!session) throw Error('Подключите Яндекс Музыку');
    const token = this.token()!;
    const sourceOwner = shared ? undefined : owner ?? String(await session.account());
    const endpoint = shared ? `/playlist/${kind}` : `/users/${encodeURIComponent(sourceOwner!)}/playlists/${kind}`;
    const playlist = await this.call<{ title?: string; trackCount?: number; tracks?: { id: string | number; albumId?: string | number; track?: YTrack }[] }>('GET', endpoint, undefined, token);
    if (!session.current()) throw Error('Подключение Яндекса изменилось');
    if (!Array.isArray(playlist.tracks) || playlist.tracks.length > 10000 || (playlist.trackCount !== undefined && playlist.trackCount !== playlist.tracks.length)) throw Error('Состав плейлиста не получен целиком. Импорт не начат');
    const details = new Map<string, YTrack>();
    const remember = (track: YTrack) => {
      const base = this.checkedId(String(track.id)).split(':')[0];
      details.set(base, track);
      for (const album of track.albums ?? []) details.set(`${base}:${album.id}`, track);
    };
    const externalIds = playlist.tracks.map(row => {
      const id = this.checkedId(String(row.id));
      const [base, edition] = id.split(':');
      const track = row.track;
      if (track && String(track.id) === base && typeof track.title === 'string' && (track.durationMs ?? 0) > 0) remember(track);
      const albumId = row.albumId ?? edition ?? track?.albums?.[0]?.id;
      return this.checkedId(albumId ? `${base}:${albumId}` : id);
    });
    const unique = [...new Set(externalIds)];
    const missing = unique.filter(id => !details.has(id));
    for (let at = 0; at < missing.length; at += 100) {
      const batch = await this.call<YTrack[]>('POST', '/tracks', { 'track-ids': missing.slice(at, at + 100).join(',') }, token, true);
      if (!session.current()) throw Error('Подключение Яндекса изменилось');
      if (!Array.isArray(batch)) throw Error('Яндекс не вернул сведения о треках');
      for (const track of batch) remember(track);
    }
    const imported = new Map<string, { id: string; available: boolean }>();
    for (const id of unique) {
      if (!session.current()) throw Error('Подключение Яндекса изменилось');
      const track = details.get(id);
      if (track && (track.available !== false || track.availableForPremiumUsers === true) && (track.durationMs ?? 0) > 0) {
        imported.set(id, { id: await this.saveTrack(track, id.split(':')[1], true, saveTracks), available: true });
      } else {
        const existing = this.lib.tracksBySource(this.id, id)[0];
        const row = existing ?? this.lib.addRemote({ provider: this.id, externalId: id, title: track?.title ?? 'Недоступный трек', artist: track?.artists?.map(a => a.name).join(', ') ?? '', duration: Math.max(0, (track?.durationMs ?? 0) / 1000), meta: {}, saved: saveTracks });
        if (!existing) this.lib.setStatus(row.id, 'missing', 'Трек недоступен в этом аккаунте Яндекса');
        imported.set(id, { id: row.id, available: row.status !== 'missing' && !!existing });
      }
      if (saveTracks) this.lib.setSaved(imported.get(id)!.id, true);
    }
    const slots = externalIds.map(id => imported.get(id)!);
    return { name: playlist.title?.trim().slice(0, 120) || 'Плейлист Яндекса', owner: sourceOwner,
      ids: slots.map(slot => slot.id), slots, unavailable: slots.filter(slot => !slot.available).length, current: session.current };
  }

  /** The likes endpoint returns the library snapshot, not a 60-track recommendation page. */
  async likeIds(signal?: AbortSignal): Promise<{ key: string; ids: string[]; duplicates?: number }> {
    signal?.throwIfAborted();
    const session = this.reactionSession();
    if (!session) throw new Error('Подключите Яндекс Музыку');
    const uid = await session.account();
    signal?.throwIfAborted();
    if (!session.current()) throw new Error('Подключение Яндекса изменилось');
    const result = await this.call<{ library?: { tracks?: { id: string | number; albumId?: string | number; timestamp?: string }[] } }>('GET', `/users/${uid}/likes/tracks`, undefined, this.token(), false, signal);
    signal?.throwIfAborted();
    if (!session.current()) throw new Error('Подключение Яндекса изменилось');
    const tracks = result.library?.tracks;
    if (!Array.isArray(tracks)) throw new Error('Яндекс не вернул список любимых треков');
    if (tracks.length > 50000) throw new Error('В коллекции больше 50 000 записей. Импорт не начат, список не обрезан.');
    // Source dates define recency; response order and download completion do not.
    const ids = tracks.map((t) => {
      const time = typeof t.timestamp === 'string' ? Date.parse(t.timestamp) : NaN;
      return { id: this.checkedId(t.albumId ? `${t.id}:${t.albumId}` : String(t.id)), time: Number.isFinite(time) ? time : 0 };
    }).sort((a, b) => b.time - a.time).map((t) => t.id);
    const unique = [...new Set(ids)];
    return { key: session.key, ids: unique, duplicates: ids.length - unique.length };
  }

  private checkedId(value: string): string {
    if (!isYandexTrackId(value)) throw new Error('Некорректный ID трека Яндекса');
    return value;
  }

  /** Confirm catalog identity and edition without importing or downloading audio. */
  async verifyReactionId(value: string): Promise<string> {
    try {
      const id = this.checkedId(value);
      const session = this.reactionSession();
      if (!session) throw new Error('Нет подключения');
      const [track] = await this.call<YTrack[]>('POST', '/tracks', { 'track-ids': id }, this.token(), true);
      if (!session.current() || !track || String(track.id).split(':')[0].toLowerCase() !== id.split(':')[0].toLowerCase()) throw new Error('Трек не подтверждён');
      return this.checkedId(this.external(track, id.split(':')[1]).externalId);
    } catch {
      throw new Error('Не удалось подтвердить трек Яндекс Музыки');
    }
  }

  private normalizeCoverUri(rawUri?: string | null): string | null {
    if (!rawUri) return null;
    const cleaned = rawUri.trim().replace(/^(?:https?:)?\/\//i, '').replaceAll('%%', '400x400');
    if (!cleaned) return null;
    try { return validateYandexMediaUrl(`https://${cleaned}`, this.base).href; } catch { return null; }
  }

  private coverUrlFromTrack(t: YTrack, requestedAlbumId?: string): string | null {
    return this.coverUrlsFromTrack(t, requestedAlbumId)[0] ?? null;
  }

  private coverUrlsFromTrack(t: YTrack, requestedAlbumId?: string): string[] {
    const requestedAlbum = requestedAlbumId ? t.albums?.find((candidate) => String(candidate.id) === requestedAlbumId) : t.albums?.[0];
    const candidates: Array<string | undefined> = [
      requestedAlbum?.coverUri,
      requestedAlbum?.ogImage,
      t.coverUri,
      t.ogImage,
      ...(t.albums ?? []).flatMap((a) => [a.coverUri, a.ogImage]),
    ];
    return [...new Set(candidates.map(uri => this.normalizeCoverUri(uri)).filter((url): url is string => !!url))];
  }

  private external(t: YTrack, requestedAlbumId?: string): ExternalTrack {
    const album = requestedAlbumId ? t.albums?.find((candidate) => String(candidate.id) === requestedAlbumId) : t.albums?.[0];
    if (requestedAlbumId && !album) throw new Error('Яндекс не подтвердил выбранное издание альбома');
    const baseId = String(t.id).split(':')[0];
    const externalId = album?.id ? `${baseId}:${album.id}` : String(t.id);
    const coverUrl = this.coverUrlFromTrack(t, requestedAlbumId);
    const artists = (t.artists ?? []).filter(a => a.name.trim()).map(a => ({
      name: a.name, id: /^\d+$/.test(String(a.id ?? '')) ? String(a.id) : '',
    }));
    return { externalId, title: `${t.title}${t.version ? ` (${t.version})` : ''}`, artist: artists.map(a => a.name).join(', '), artists,
      album: `${album?.title ?? ''}${album?.version ? ` (${album.version})` : ''}`, duration: (t.durationMs ?? 0) / 1000, coverUrl,
      pageUrl: `https://music.yandex.ru/track/${String(t.id).split(':')[0]}`, license: null,
      playable: t.available !== false || t.availableForPremiumUsers === true };
  }

  async search(query: string): Promise<ExternalTrack[]> {
    const text = query.trim().slice(0, 500);
    let id = isYandexTrackId(text) ? text : null;
    if (/^https?:\/\//i.test(text)) {
      let url: URL;
      try { url = new URL(text); } catch { throw new Error('Некорректная ссылка Яндекс Музыки'); }
      if (!/^music\.yandex\.(ru|com|kz|by|uz)$/.test(url.hostname)) throw new Error('Нужна ссылка на трек Яндекс Музыки');
      id = /\/track\/([^/]+)/.exec(url.pathname)?.[1] ?? null;
      if (id && !isYandexTrackId(id)) id = null;
      if (!id) throw new Error('Вставьте ссылку на отдельный трек Яндекс Музыки');
    }
    if (id) return (await this.call<YTrack[]>('POST', '/tracks', { 'track-ids': this.checkedId(id) }, this.token(), true)).map((t) => this.external(t));
    const r = await this.call<{ tracks?: { results?: YTrack[] } }>('GET', `/search?${new URLSearchParams({ text, type: 'track', page: '0', 'no-correct': 'true' })}`);
    return (r.tracks?.results ?? []).map((t) => this.external(t));
  }

  async featured(): Promise<ExternalTrack[]> {
    const st = await this.call<{ account: { uid: number } }>('GET', '/account/status');
    const r = await this.call<{ library: { tracks: { id: string; albumId?: string }[] } }>('GET', `/users/${st.account.uid}/likes/tracks`);
    const ids = r.library.tracks.slice(0, 60).map((t) => this.checkedId(t.albumId ? `${t.id}:${t.albumId}` : String(t.id)));
    if (!ids.length) return [];
    const details = await this.call<YTrack[]>('POST', '/tracks', { 'track-ids': ids.join(',') }, this.token(), true);
    const byId = new Map(details.map((t) => [String(t.id), t]));
    return ids.flatMap((id) => { const t = byId.get(id.split(':')[0]); return t ? [this.external(t, id.split(':')[1])] : []; });
  }

  importLikedMetadata(externalId: string, signal?: AbortSignal): Promise<string> {
    // The importer checks for a newer local unlike and commits the saved flag.
    return this.importById(externalId, true, false, signal);
  }

  importTrack(t: ExternalTrack, options: { saved?: boolean; signal?: AbortSignal } = {}): Promise<string> {
    return this.importById(String(t.externalId), this.metadataOnlyImport, options.saved ?? true, options.signal);
  }

  importForPlayback(t: ExternalTrack): Promise<string> {
    return this.importById(String(t.externalId), this.progressivePlayback || this.metadataOnlyImport);
  }

  private importById(externalId: string, metadataOnly: boolean, saved = true, signal?: AbortSignal): Promise<string> {
    const id = this.checkedId(externalId);
    const connection = this.reactionGeneration;
    const key = `${connection}:${id}:${metadataOnly}:${saved}`;
    return this.imports.run(key, { signal }, lifetime => this.importOne(id, metadataOnly, saved, connection, lifetime));
  }

  /** Fast metadata-only import for trusted mobile catalog/search hits that already carry verified metadata. */
  fastImportMetadata(
    t: ExternalTrack & { artists?: { id?: string | number; name?: string }[]; albumId?: string | number | null; position?: number; disc?: number },
  ): string | null {
    if (!this.metadataOnlyImport || !t || t.playable === false) return null;
    const rawId = typeof t.externalId === 'string' || typeof t.externalId === 'number' ? String(t.externalId) : '';
    if (!isYandexTrackId(rawId)) return null;
    const id = this.checkedId(rawId);
    const existing = this.lib.tracksBySource(this.id, id).find((row) => row.provider === this.id);
    if (existing) return existing.id;
    const title = typeof t.title === 'string' ? t.title.trim().slice(0, 300) : '';
    const duration = typeof t.duration === 'number' && Number.isFinite(t.duration) ? t.duration : 0;
    if (!title || !(duration > 0 && duration < 86400)) return null;
    const artist = typeof t.artist === 'string' ? t.artist.trim().slice(0, 300) : '';
    const album = typeof t.album === 'string' ? t.album.trim().slice(0, 300) : '';
    let coverUrl: string | null = null;
    if (typeof t.coverUrl === 'string' && t.coverUrl) {
      try { coverUrl = validateYandexMediaUrl(t.coverUrl, this.base).href; } catch { coverUrl = null; }
    }
    const baseId = id.split(':')[0];
    const albumPart = id.split(':')[1];
    const rawAlbumId = t.albumId != null ? String(t.albumId) : albumPart;
    const catalogAlbumId = rawAlbumId && /^\d+$/.test(rawAlbumId) ? rawAlbumId : null;
    const catalogArtists = Array.isArray(t.artists)
      ? t.artists
          .filter((a) => a && a.id !== undefined && /^\d+$/.test(String(a.id)) && typeof a.name === 'string' && a.name.trim())
          .slice(0, 20)
          .map((a) => ({ id: String(a.id), name: String(a.name).trim().slice(0, 200) }))
      : [];
    const { id: trackId } = this.lib.addRemote({
      provider: this.id,
      externalId: id,
      title,
      artist,
      album,
      duration,
      year: null,
      genre: '',
      trackNo: Number.isSafeInteger(t.position) && t.position! > 0 ? t.position! : null,
      discNo: Number.isSafeInteger(t.disc) && t.disc! > 0 ? t.disc! : null,
      coverId: null,
      meta: {
        pageUrl: `https://music.yandex.ru/track/${baseId}`,
        coverUrl,
        suffix: 'mp3',
        catalogArtists,
        catalogAlbumId,
      },
    });
    return trackId;
  }

  private async importOne(id: string, metadataOnly: boolean, saved: boolean, connection: number, signal: AbortSignal): Promise<string> {
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (connection !== this.reactionGeneration) throw new DOMException('Подключение изменилось', 'AbortError');
    };
    assertCurrent();
    const found = this.lib.tracksBySource(this.id, id).find((t) => t.provider === this.id);
    if (found) return found.id;
    // Trust server-side metadata, but verify both the recording and the requested edition.
    const [track] = await this.call<YTrack[]>('POST', '/tracks', { 'track-ids': id }, this.token(), true, signal);
    assertCurrent();
    if (!track) throw new UnavailableYandexTrack('Трек Яндекса не найден');
    const [base, edition] = id.split(':');
    if (String(track.id).split(':')[0].toLowerCase() !== base.toLowerCase()) {
      throw new YandexRequestError(502, 'invalid_response', 'Яндекс Музыка вернула другую запись');
    }
    return this.saveTrack(track, edition, metadataOnly, saved, assertCurrent);
  }

  private async saveTrack(track: YTrack, requestedAlbumId?: string, metadataOnly = this.metadataOnlyImport, saved = true, assertCurrent?: () => void): Promise<string> {
    if (track.available === false && track.availableForPremiumUsers !== true) {
      throw new UnavailableYandexTrack('Этот трек недоступен вашему аккаунту');
    }
    const album = requestedAlbumId ? track.albums?.find((candidate) => String(candidate.id) === requestedAlbumId) : track.albums?.[0];
    const ext = this.external(track, requestedAlbumId);
    if (!(ext.duration > 0)) throw new Error('Яндекс не вернул длительность трека');
    const canonicalId = this.checkedId(ext.externalId);
    const canonical = this.lib.tracksBySource(this.id, canonicalId).find((t) => t.provider === this.id);
    if (canonical) return canonical.id;
    const media = metadataOnly ? null : await this.audio.prepare(canonicalId, ext.duration);
    assertCurrent?.();
    // The cover (up to 4 s) must not delay Listen or a wave start; ensureCover fetches it from meta.coverUrl.
    const { id: trackId } = this.lib.addRemote({ provider: this.id, externalId: canonicalId, title: ext.title, artist: ext.artist, album: ext.album,
      duration: media?.probe.duration ?? ext.duration, year: album?.year ?? null, genre: album?.genre ?? '',
      trackNo: album?.trackPosition?.index ?? null, discNo: album?.trackPosition?.volume ?? null,
      coverId: null, saved,
      meta: { pageUrl: ext.pageUrl, coverUrl: ext.coverUrl, suffix: 'mp3', ...(media ? { audioHash: media.hash, bitrate: media.bitrate } : {}),
        ...(media?.origin ? { audioOrigin: media.origin } : {}),
        ...(media?.restoredUrl ? { restoredUrl: media.restoredUrl } : {}),
        ...(track.lyricsInfo ? { lyricsInfo: track.lyricsInfo } : {}),
        ...(track.r128 && (Number.isFinite(track.r128.i) || Number.isFinite(track.r128.tp)) ? { r128: track.r128 } : {}),
        catalogArtists: (track.artists ?? []).filter((artist) => artist.id !== undefined && /^\d+$/.test(String(artist.id))).map((artist) => ({ id: String(artist.id), name: artist.name })),
        catalogAlbumId: album?.id ? String(album.id) : null },
      ...(media ? { content: { hash: media.hash, size: media.size, probe: media.probe } } : {}) });
    if (!metadataOnly) void this.ensureCover(trackId);
    return trackId;
  }

  /** A transient cover timeout at import must not leave the player without artwork forever. */
  async ensureCover(trackId: string): Promise<string | null> {
    const track = this.lib.get(trackId);
    if (!track || track.provider !== this.id) return null;
    if (track.cover_id) {
      const cached = this.lib.coverPath(track.cover_id);
      if (cached) return cached;
    }
    const existing = this.covers.get(trackId);
    if (existing) return existing;
    const work = (async () => {
      const source = this.lib.sources(trackId).find(s => s.kind === 'remote' && s.provider === this.id);
      if (!source?.external_id) return null;
      const id = this.checkedId(String(source.external_id));
      let cachedUrl: string | null = null;
      try { const meta = JSON.parse(source.meta || '{}'); if (typeof meta.coverUrl === 'string' && meta.coverUrl) cachedUrl = meta.coverUrl; } catch { /* old metadata */ }
      let cover = cachedUrl ? await this.audio.cover(cachedUrl) : null;
      if (!cover) {
        const [remote] = await this.call<YTrack[]>('POST', '/tracks', { 'track-ids': id }, this.token(), true);
        if (remote && String(remote.id).split(':')[0] === id.split(':')[0]) {
          const urls = this.coverUrlsFromTrack(remote, id.split(':')[1]).filter(url => url !== cachedUrl);
          for (const url of urls.slice(0, 3)) {
            cover = await this.audio.cover(url);
            if (cover) break;
          }
        }
      }
      if (!cover) {
        cover = await this.fallbackCover(track.artist, track.title, track.album);
      }
      if (!cover) return null;
      const coverId = await this.lib.saveCover(cover.data, cover.type);
      this.lib.setCover(trackId, coverId);
      return this.lib.coverPath(coverId);
    })().catch(() => null).finally(() => this.covers.delete(trackId));
    this.covers.set(trackId, work);
    return work;
  }

  private async downloadFallbackImage(rawUrl: string, allowedHostSuffix: string): Promise<{ data: Buffer; type: string } | null> {
    try {
      const artUrl = new URL(rawUrl);
      if (artUrl.protocol !== 'https:' || !artUrl.hostname.endsWith(allowedHostSuffix)) return null;
      const img = await networkFetch(artUrl, { redirect: 'follow', signal: AbortSignal.timeout(6000) }, 4 * 1024 * 1024, 3);
      if (!img.ok || !img.body) return null;
      const rawType = (img.headers.get('content-type')?.split(';')[0] ?? '').trim().toLowerCase();
      const type = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) { await img.body.cancel().catch(() => {}); return null; }
      const buf = Buffer.from(await img.arrayBuffer());
      if (!buf.length || buf.length > 4 * 1024 * 1024) return null;
      return { data: buf, type };
    } catch {
      return null;
    }
  }

  private normalizeCoverSearch(s: string): string {
    return s.toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  private pickCoverMatch<T>(items: T[], primaryArtist: string, cleanTitle: string, cleanAlbum: string,
    fields: (item: T) => { artist?: string; title?: string; album?: string; url?: string }): string | null {
    const candidates = items.filter((item) => {
      const f = fields(item);
      const itemArtist = this.normalizeCoverSearch(f.artist ?? '');
      const itemTitle = this.normalizeCoverSearch(f.title ?? '');
      const artistMatch = itemArtist.includes(primaryArtist) || primaryArtist.includes(itemArtist);
      const titleMatch = itemTitle.includes(cleanTitle) || cleanTitle.includes(itemTitle);
      return artistMatch && titleMatch && typeof f.url === 'string' && f.url.length > 0;
    });
    if (!candidates.length) return null;
    const best = (cleanAlbum
      ? candidates.find((c) => {
          const ca = this.normalizeCoverSearch(fields(c).album ?? '');
          return ca && (ca.includes(cleanAlbum) || cleanAlbum.includes(ca));
        })
      : undefined) ?? candidates[0];
    return fields(best).url ?? null;
  }

  private async fallbackCoverItunes(primaryArtist: string, cleanTitle: string, cleanAlbum: string): Promise<{ data: Buffer; type: string } | null> {
    try {
      const term = `${primaryArtist} ${cleanTitle}`.slice(0, 120);
      const searchUrl = `https://itunes.apple.com/search?${new URLSearchParams({ term, entity: 'song', limit: '5' })}`;
      const res = await networkFetch(searchUrl, { redirect: 'follow', signal: AbortSignal.timeout(6000) }, 512 * 1024, 3);
      if (!res.ok) return null;
      const json = await res.json() as { results?: Array<{ artistName?: string; trackName?: string; collectionName?: string; artworkUrl100?: string }> };
      const picked = this.pickCoverMatch(json.results ?? [], primaryArtist, cleanTitle, cleanAlbum,
        (item) => ({ artist: item.artistName, title: item.trackName, album: item.collectionName, url: item.artworkUrl100 }));
      if (!picked) return null;
      return this.downloadFallbackImage(picked.replace(/\/100x100bb(\.[a-z]+)$/i, '/600x600bb$1'), '.mzstatic.com');
    } catch {
      return null;
    }
  }

  private async fallbackCoverDeezer(primaryArtist: string, cleanTitle: string, cleanAlbum: string): Promise<{ data: Buffer; type: string } | null> {
    try {
      const q = `${primaryArtist} ${cleanTitle}`.slice(0, 120);
      const searchUrl = `https://api.deezer.com/search?${new URLSearchParams({ q, limit: '5' })}`;
      const res = await networkFetch(searchUrl, { redirect: 'follow', signal: AbortSignal.timeout(6000) }, 512 * 1024, 3);
      if (!res.ok) return null;
      const json = await res.json() as { data?: Array<{ title?: string; artist?: { name?: string }; album?: { title?: string; cover_big?: string; cover_medium?: string } }> };
      const picked = this.pickCoverMatch(json.data ?? [], primaryArtist, cleanTitle, cleanAlbum,
        (item) => ({ artist: item.artist?.name, title: item.title, album: item.album?.title, url: item.album?.cover_big || item.album?.cover_medium }));
      if (!picked) return null;
      return this.downloadFallbackImage(picked, '.dzcdn.net');
    } catch {
      return null;
    }
  }

  private readonly fallbackCoverCache = new Map<string, { cover: { data: Buffer; type: string } | null; retryAt: number }>();
  private fallbackCoverBytes = 0;

  async fallbackCover(artist: string, title: string, album = ''): Promise<{ data: Buffer; type: string } | null> {
    const primaryArtist = this.normalizeCoverSearch(artist.split(/,|&|\bfeat\.?\b|\bft\.?\b/i)[0] ?? '');
    const cleanTitle = this.normalizeCoverSearch(title);
    if (!primaryArtist || !cleanTitle) return null;
    const cleanAlbum = this.normalizeCoverSearch(album);
    const cacheKey = `${primaryArtist}|${cleanTitle}|${cleanAlbum}`;
    const cached = this.fallbackCoverCache.get(cacheKey);
    if (cached && (cached.cover || Date.now() < cached.retryAt)) {
      this.fallbackCoverCache.delete(cacheKey);
      this.fallbackCoverCache.set(cacheKey, cached);
      return cached.cover;
    }
    const found = (await this.fallbackCoverItunes(primaryArtist, cleanTitle, cleanAlbum))
      ?? (await this.fallbackCoverDeezer(primaryArtist, cleanTitle, cleanAlbum));
    this.fallbackCoverBytes -= this.fallbackCoverCache.get(cacheKey)?.cover?.data.length ?? 0;
    this.fallbackCoverCache.delete(cacheKey);
    this.fallbackCoverCache.set(cacheKey, { cover: found, retryAt: Date.now() + 60_000 });
    this.fallbackCoverBytes += found?.data.length ?? 0;
    while (this.fallbackCoverCache.size > 200 || this.fallbackCoverBytes > 16 * 1024 * 1024) {
      const oldest = this.fallbackCoverCache.entries().next().value!;
      this.fallbackCoverBytes -= oldest[1].cover?.data.length ?? 0;
      this.fallbackCoverCache.delete(oldest[0]);
    }
    return found;
  }

  /** Upgrade the recording before choosing a decoder or analysis cache key. */
  async restoreSavedAudio(track: TrackRow, priority: 0 | 1 | 2 | 3 = 0, hasNativeFile = false, caller?: AbortSignal,
                          missingCache = false): Promise<TrackRow> {
    if (!this.uncensoredEnabled() || track.status !== 'ok' || (!hasNativeFile && !/^[a-f\d]{64}$/.test(track.content_hash))) return track;
    const sources = this.lib.sources(track.id);
    const source = sources.find(src => src.provider === 'yandex' && src.kind === 'remote');
    if (!source || !isYandexTrackId(source.external_id ?? '') || sources.some(src => src.kind === 'managed' || src.kind === 'linked')) return track;
    const meta = JSON.parse(source.meta || '{}') as YandexAudioMeta;
    if (meta.audioOrigin === 'uncensored' && !missingCache) return track;
    const deadline = AbortSignal.timeout(12000);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    const media = await this.audio.restoreSaved(String(source.external_id), track.duration, signal, priority).catch(() => null);
    // restoreSaved writes by SHA-256. Only the original hash can satisfy a cache
    // lookup for this pinned recording. Never rebind it to a changed download.
    if (meta.audioOrigin === 'uncensored') return this.lib.get(track.id) ?? track;
    const current = this.lib.get(track.id);
    if (!signal.aborted && media && current?.content_hash === track.content_hash && this.uncensoredEnabled()) {
      const currentSource = this.lib.sources(track.id).find(src => src.id === source.id);
      if (currentSource) {
        const currentMeta = JSON.parse(currentSource.meta || '{}') as YandexAudioMeta;
        if (currentMeta.audioOrigin !== 'uncensored') this.bindPrepared(current, currentSource, media, currentMeta);
      }
    }
    return this.lib.get(track.id) ?? track;
  }

  async fetchAudio(src: SourceRow, signal?: AbortSignal, priority: 0 | 1 | 2 | 3 = 0): Promise<string> {
    const track = this.lib.get(src.track_id);
    if (!track) throw new Error('Трек не найден');
    const meta = JSON.parse(src.meta || '{}') as YandexAudioMeta;
    // A row imported without audio has no verified hash yet: download the recording and rebind the library to what arrived.
    const verified = /^[a-f\d]{64}$/.test(track.content_hash);
    if (verified && meta.audioHash && meta.audioHash !== track.content_hash) throw new Error('Версия аудио Яндекса не совпадает с сохранённым анализом');
    const media = verified
      ? await this.audio.prepare(this.checkedId(String(src.external_id)), track.duration, track.content_hash, { signal, priority,
        expectedBitrate: Number.isFinite(meta.bitrate) && meta.bitrate! > 0 ? meta.bitrate : undefined,
        restoredUrl: meta.audioOrigin === 'uncensored' ? meta.restoredUrl : undefined })
      : await this.audio.prepare(this.checkedId(String(src.external_id)), track.duration, undefined, { signal, priority });
    this.bindPrepared(track, src, media, meta);
    return media.file;
  }

  playbackInput(track: TrackRow, source: SourceRow, signal: AbortSignal, priority: 0 | 1 | 2 | 3, verified: (hash: string) => void) {
    const id = this.checkedId(String(source.external_id));
    return this.audio.playbackInput(id, track.duration, signal, priority, media => {
      verified(media.hash);
      this.bindPrepared(track, source, media, JSON.parse(source.meta || '{}'));
    });
  }

  private bindPrepared(track: TrackRow, source: SourceRow, media: PreparedYandexAudio, meta: YandexAudioMeta) {
    if ((media.hash !== track.content_hash || (media.origin === 'uncensored' && meta.audioOrigin !== 'uncensored'))
      && this.lib.get(track.id)?.content_hash === track.content_hash) {
      this.lib.rebindContent(track.id, media.hash, media.size, media.probe,
        { id: source.id, meta: { ...meta, audioHash: media.hash, bitrate: media.bitrate,
          audioOrigin: media.origin, restoredUrl: media.restoredUrl } });
    }
  }
}
