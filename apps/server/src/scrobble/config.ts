import { kvGet, kvSet, type Db } from '../db.ts';
import { ProviderStore } from '../providers/base.ts';

/**
 * Scrobbling configuration. Secrets (Last.fm API key/secret/session key, ListenBrainz
 * token) live in the sealed `providers` secret column; they are never part of a GET
 * response and never written to a log. The master switch and the Last.fm auth token
 * (a short-lived value needed only between the two auth steps) live in `kv`.
 */

export const LASTFM_STORE_ID = 'lastfm';
export const LISTENBRAINZ_STORE_ID = 'listenbrainz';
export const ENABLED_KEY = 'scrobble.enabled';
export const LASTFM_TOKEN_KEY = 'scrobble.lastfm.token';

export interface LastfmConfig {
  enabled: boolean;
  apiKey: string;
  apiSecret: string;
  sessionKey: string;
  username: string;
}

export interface ListenbrainzConfig {
  enabled: boolean;
  token: string;
  user: string;
}

export interface ScrobbleConfig {
  /** Master switch. Off by default, so a configured account never sends anything until asked. */
  enabled: boolean;
  lastfm: LastfmConfig;
  listenbrainz: ListenbrainzConfig;
}

export interface ScrobbleConfigUpdate {
  enabled?: boolean;
  lastfm?: { enabled?: boolean; apiKey?: string; apiSecret?: string; sessionKey?: string; username?: string };
  listenbrainz?: { enabled?: boolean; token?: string; user?: string };
}

export interface MaskedLastfmConfig {
  enabled: boolean;
  configured: boolean;
  username: string;
  hasApiKey: boolean;
  hasApiSecret: boolean;
  hasSessionKey: boolean;
}

export interface MaskedListenbrainzConfig {
  enabled: boolean;
  configured: boolean;
  user: string;
  hasToken: boolean;
}

export interface MaskedScrobbleConfig {
  enabled: boolean;
  lastfm: MaskedLastfmConfig;
  listenbrainz: MaskedListenbrainzConfig;
}

export class ScrobbleValidationError extends Error {
  readonly statusCode = 400;
}

const MAX_LENGTH = { username: 100, user: 100, apiKey: 128, apiSecret: 128, sessionKey: 256, token: 256 } as const;

function optionalString(value: unknown, max: number, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ScrobbleValidationError(`Поле «${field}» должно быть строкой`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ScrobbleValidationError(`Поле «${field}» слишком длинное`);
  return trimmed;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new ScrobbleValidationError(`Поле «${field}» должно быть логическим`);
  return value;
}

function objectOf(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ScrobbleValidationError(`Поле «${field}» должно быть объектом`);
  return value as Record<string, unknown>;
}

function rejectUnknown(value: Record<string, unknown>, known: readonly string[], field: string): void {
  for (const key of Object.keys(value)) if (!known.includes(key)) throw new ScrobbleValidationError(`Неизвестное поле «${field}.${key}»`);
}

/** Accepts only known fields and bounded strings; never trusts the client shape. */
export function normalizeScrobbleUpdate(body: unknown): ScrobbleConfigUpdate {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ScrobbleValidationError('Тело запроса должно быть объектом');
  const raw = body as Record<string, unknown>;
  rejectUnknown(raw, ['enabled', 'lastfm', 'listenbrainz'], 'scrobble');
  const update: ScrobbleConfigUpdate = {};
  const enabled = optionalBoolean(raw.enabled, 'enabled');
  if (enabled !== undefined) update.enabled = enabled;

  const lastfm = objectOf(raw.lastfm, 'lastfm');
  if (lastfm) {
    rejectUnknown(lastfm, ['enabled', 'apiKey', 'apiSecret', 'sessionKey', 'username'], 'lastfm');
    update.lastfm = {};
    const serviceEnabled = optionalBoolean(lastfm.enabled, 'lastfm.enabled');
    if (serviceEnabled !== undefined) update.lastfm.enabled = serviceEnabled;
    const apiKey = optionalString(lastfm.apiKey, MAX_LENGTH.apiKey, 'lastfm.apiKey');
    if (apiKey !== undefined) update.lastfm.apiKey = apiKey;
    const apiSecret = optionalString(lastfm.apiSecret, MAX_LENGTH.apiSecret, 'lastfm.apiSecret');
    if (apiSecret !== undefined) update.lastfm.apiSecret = apiSecret;
    const sessionKey = optionalString(lastfm.sessionKey, MAX_LENGTH.sessionKey, 'lastfm.sessionKey');
    if (sessionKey !== undefined) update.lastfm.sessionKey = sessionKey;
    const username = optionalString(lastfm.username, MAX_LENGTH.username, 'lastfm.username');
    if (username !== undefined) update.lastfm.username = username;
  }

  const listenbrainz = objectOf(raw.listenbrainz, 'listenbrainz');
  if (listenbrainz) {
    rejectUnknown(listenbrainz, ['enabled', 'token', 'user'], 'listenbrainz');
    update.listenbrainz = {};
    const serviceEnabled = optionalBoolean(listenbrainz.enabled, 'listenbrainz.enabled');
    if (serviceEnabled !== undefined) update.listenbrainz.enabled = serviceEnabled;
    const token = optionalString(listenbrainz.token, MAX_LENGTH.token, 'listenbrainz.token');
    if (token !== undefined) update.listenbrainz.token = token;
    const user = optionalString(listenbrainz.user, MAX_LENGTH.user, 'listenbrainz.user');
    if (user !== undefined) update.listenbrainz.user = user;
  }

  return update;
}

export function lastfmConfigured(config: LastfmConfig): boolean {
  return !!(config.apiKey && config.apiSecret && config.sessionKey);
}

export function listenbrainzConfigured(config: ListenbrainzConfig): boolean {
  return !!config.token;
}

export function maskScrobbleConfig(config: ScrobbleConfig): MaskedScrobbleConfig {
  return {
    enabled: config.enabled,
    lastfm: {
      enabled: config.lastfm.enabled,
      configured: lastfmConfigured(config.lastfm),
      username: config.lastfm.username,
      hasApiKey: !!config.lastfm.apiKey,
      hasApiSecret: !!config.lastfm.apiSecret,
      hasSessionKey: !!config.lastfm.sessionKey,
    },
    listenbrainz: {
      enabled: config.listenbrainz.enabled,
      configured: listenbrainzConfigured(config.listenbrainz),
      user: config.listenbrainz.user,
      hasToken: !!config.listenbrainz.token,
    },
  };
}

/** An empty secret field means "keep the stored value": the UI never has to send secrets back. */
const keepSecret = (next: string | undefined, current: string): string => (next ? next : current);

export class ScrobbleConfigStore {
  private readonly providers: ProviderStore;

  constructor(private readonly db: Db) {
    this.providers = new ProviderStore(db);
  }

  load(): ScrobbleConfig {
    const lastfm = this.providers.load(LASTFM_STORE_ID);
    const listenbrainz = this.providers.load(LISTENBRAINZ_STORE_ID);
    return {
      enabled: kvGet<unknown>(this.db, ENABLED_KEY, false) === true,
      lastfm: {
        enabled: lastfm.enabled,
        apiKey: lastfm.secret.apiKey ?? '',
        apiSecret: lastfm.secret.apiSecret ?? '',
        sessionKey: lastfm.secret.sessionKey ?? '',
        username: lastfm.config.username ?? '',
      },
      listenbrainz: {
        enabled: listenbrainz.enabled,
        token: listenbrainz.secret.token ?? '',
        user: listenbrainz.config.user ?? '',
      },
    };
  }

  save(update: ScrobbleConfigUpdate): ScrobbleConfig {
    const current = this.load();
    const next: ScrobbleConfig = {
      enabled: update.enabled ?? current.enabled,
      lastfm: {
        enabled: update.lastfm?.enabled ?? current.lastfm.enabled,
        apiKey: keepSecret(update.lastfm?.apiKey, current.lastfm.apiKey),
        apiSecret: keepSecret(update.lastfm?.apiSecret, current.lastfm.apiSecret),
        sessionKey: keepSecret(update.lastfm?.sessionKey, current.lastfm.sessionKey),
        username: update.lastfm?.username ?? current.lastfm.username,
      },
      listenbrainz: {
        enabled: update.listenbrainz?.enabled ?? current.listenbrainz.enabled,
        token: keepSecret(update.listenbrainz?.token, current.listenbrainz.token),
        user: update.listenbrainz?.user ?? current.listenbrainz.user,
      },
    };
    kvSet(this.db, ENABLED_KEY, next.enabled);
    const lastfmSecret: Record<string, string> = {};
    if (next.lastfm.apiKey) lastfmSecret.apiKey = next.lastfm.apiKey;
    if (next.lastfm.apiSecret) lastfmSecret.apiSecret = next.lastfm.apiSecret;
    if (next.lastfm.sessionKey) lastfmSecret.sessionKey = next.lastfm.sessionKey;
    this.providers.save(LASTFM_STORE_ID, { username: next.lastfm.username }, lastfmSecret, next.lastfm.enabled);
    const listenbrainzSecret: Record<string, string> = {};
    if (next.listenbrainz.token) listenbrainzSecret.token = next.listenbrainz.token;
    this.providers.save(LISTENBRAINZ_STORE_ID, { user: next.listenbrainz.user }, listenbrainzSecret, next.listenbrainz.enabled);
    return next;
  }
}
