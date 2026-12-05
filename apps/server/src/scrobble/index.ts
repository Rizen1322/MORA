import type { Db } from '../db.ts';
import { ScrobbleService } from './service.ts';

export {
  ScrobbleService,
  shouldScrobble,
  scrobbleThresholdMs,
  retryDelayMs,
  errorMessage,
  MIN_SCROBBLE_MS,
  POLL_INTERVAL_MS,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  OUTBOX_LIMIT,
  STATE_KEY,
  type ScrobbleCandidate,
  type ScrobbleServiceOptions,
  type ScrobbleStatus,
  type ScrobbleTestReport,
  type ScrobbleTestResult,
} from './service.ts';
export {
  maskScrobbleConfig,
  lastfmConfigured,
  listenbrainzConfigured,
  normalizeScrobbleUpdate,
  ScrobbleConfigStore,
  ScrobbleValidationError,
  ENABLED_KEY,
  LASTFM_STORE_ID,
  LISTENBRAINZ_STORE_ID,
  LASTFM_TOKEN_KEY,
  type LastfmConfig,
  type ListenbrainzConfig,
  type MaskedLastfmConfig,
  type MaskedListenbrainzConfig,
  type MaskedScrobbleConfig,
  type ScrobbleConfig,
  type ScrobbleConfigUpdate,
} from './config.ts';
export {
  signParams,
  md5,
  LASTFM_API,
  LASTFM_AUTH_URL,
  LISTENBRAINZ_API,
  lastfmCall,
  lastfmGetToken,
  lastfmGetSession,
  lastfmNowPlaying,
  lastfmScrobble,
  listenbrainzSubmit,
  listenbrainzValidateToken,
  type LastfmAuth,
  type LastfmSession,
  type ListenbrainzTokenCheck,
  type ScrobblePlay,
} from './api.ts';

const instances = new WeakMap<Db, ScrobbleService>();

/** One scrobbler per database, shared by the routes and the background timer. */
export function getScrobbleService(db: Db): ScrobbleService {
  let service = instances.get(db);
  if (!service) {
    service = new ScrobbleService({ db });
    instances.set(db, service);
  }
  return service;
}

/** Starts the unref'd 3 s poller. Safe to call more than once. */
export function startScrobbler(services: { db: Db }): ScrobbleService {
  const service = getScrobbleService(services.db);
  service.start();
  return service;
}

/** Stops polling before the database is closed. */
export async function stopScrobbler(services: { db: Db }): Promise<void> {
  const service = instances.get(services.db);
  if (!service) return;
  instances.delete(services.db);
  await service.stop();
}
