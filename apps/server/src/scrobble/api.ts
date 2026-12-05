import crypto from 'node:crypto';

/**
 * Last.fm and ListenBrainz protocol helpers.
 *
 * Last.fm signs every call: md5 of the alphabetically sorted `key + value`
 * concatenation plus the shared secret. `format`, `callback` and `api_sig` take no
 * part in the signature. ListenBrainz authenticates with a bearer token header.
 */

export const LASTFM_API = 'https://ws.audioscrobbler.com/2.0/';
export const LASTFM_AUTH_URL = 'https://www.last.fm/api/auth/';
export const LISTENBRAINZ_API = 'https://api.listenbrainz.org/1';
export const REQUEST_TIMEOUT_MS = 15000;

export interface ScrobblePlay {
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  /** Unix seconds when playback started; required for scrobbles, ignored for now-playing. */
  timestamp?: number;
}

export interface LastfmAuth {
  apiKey: string;
  apiSecret: string;
  sessionKey?: string;
}

export interface LastfmSession {
  username: string;
  sessionKey: string;
}

export function md5(input: string): string {
  return crypto.createHash('md5').update(input, 'utf8').digest('hex');
}

/** Last.fm request signature. Values are used as-is, not URL-encoded. */
export function signParams(params: Record<string, string | number>, secret: string): string {
  const payload = Object.keys(params)
    .filter((key) => key !== 'format' && key !== 'callback' && key !== 'api_sig')
    .sort()
    .map((key) => key + String(params[key]))
    .join('');
  return md5(payload + secret);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text().catch(() => '');
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Calls a Last.fm API method and throws a human-readable error on API-level failures. */
export async function lastfmCall(
  method: string,
  params: Record<string, string | number | undefined>,
  auth: LastfmAuth,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const values: Record<string, string> = { api_key: auth.apiKey, method };
  if (auth.sessionKey) values.sk = auth.sessionKey;
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value) !== '') values[key] = String(value);
  }
  values.format = 'json';
  values.api_sig = signParams(values, auth.apiSecret);

  let response: Response;
  try {
    response = await fetchImpl(LASTFM_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(values).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Last.fm недоступен: ${errorMessage(error)}`);
  }
  const data = await readJson(response);
  if (data && typeof data.error === 'number') {
    throw new Error(`Last.fm: ${typeof data.message === 'string' ? data.message : `ошибка ${data.error}`}`);
  }
  if (!response.ok) throw new Error(`Last.fm: HTTP ${response.status}`);
  return data ?? {};
}

/** auth.getToken: starts the desktop auth flow. It also proves that the API key and secret match. */
export async function lastfmGetToken(auth: { apiKey: string; apiSecret: string }, fetchImpl: typeof fetch): Promise<string> {
  const data = await lastfmCall('auth.getToken', {}, auth, fetchImpl);
  const token = typeof data.token === 'string' ? data.token.trim() : '';
  if (!token) throw new Error('Last.fm не выдал токен авторизации');
  return token;
}

/** auth.getSession: exchanges the approved token for a session key and the username. */
export async function lastfmGetSession(
  auth: { apiKey: string; apiSecret: string },
  token: string,
  fetchImpl: typeof fetch,
): Promise<LastfmSession> {
  const data = await lastfmCall('auth.getSession', { token }, auth, fetchImpl);
  const session = data.session;
  const record = session && typeof session === 'object' ? (session as Record<string, unknown>) : null;
  const sessionKey = typeof record?.key === 'string' ? record.key.trim() : '';
  const username = typeof record?.name === 'string' ? record.name.trim() : '';
  if (!sessionKey) throw new Error('Last.fm не выдал ключ сессии: подтвердите доступ и повторите');
  return { username, sessionKey };
}

function lastfmTrackParams(play: ScrobblePlay): Record<string, string | number> {
  const params: Record<string, string | number> = { artist: play.artist, track: play.title };
  if (play.album) params.album = play.album;
  const durationSeconds = Math.round((Number(play.durationMs) || 0) / 1000);
  if (durationSeconds > 0) params.duration = durationSeconds;
  return params;
}

export async function lastfmNowPlaying(auth: LastfmAuth, play: ScrobblePlay, fetchImpl: typeof fetch): Promise<void> {
  if (!auth.sessionKey) throw new Error('Last.fm: не задан ключ сессии');
  await lastfmCall('track.updateNowPlaying', lastfmTrackParams(play), auth, fetchImpl);
}

export async function lastfmScrobble(auth: LastfmAuth, play: ScrobblePlay, fetchImpl: typeof fetch): Promise<void> {
  if (!auth.sessionKey) throw new Error('Last.fm: не задан ключ сессии');
  const timestamp = Math.max(1, Math.round(Number(play.timestamp) || Math.floor(Date.now() / 1000)));
  // A scrobble Last.fm marks "ignored" (duplicate, too old, too short) is not retried:
  // repeating the same call can never make it accepted.
  await lastfmCall('track.scrobble', { ...lastfmTrackParams(play), timestamp }, auth, fetchImpl);
}

function listenbrainzMetadata(play: ScrobblePlay, includeDuration: boolean): Record<string, unknown> {
  const trackMetadata: Record<string, unknown> = {
    artist_name: play.artist,
    track_name: play.title,
  };
  if (play.album) trackMetadata.release_name = play.album;
  if (includeDuration) {
    trackMetadata.additional_info = {
      media_player: 'MORA',
      submission_client: 'MORA',
      duration_ms: Math.max(0, Math.round(Number(play.durationMs) || 0)),
    };
  }
  return trackMetadata;
}

export async function listenbrainzSubmit(
  token: string,
  listenType: 'playing_now' | 'single',
  play: ScrobblePlay,
  fetchImpl: typeof fetch,
): Promise<void> {
  const entry: Record<string, unknown> = { track_metadata: listenbrainzMetadata(play, listenType === 'single') };
  if (listenType === 'single') entry.listened_at = Math.max(1, Math.round(Number(play.timestamp) || Math.floor(Date.now() / 1000)));
  let response: Response;
  try {
    response = await fetchImpl(`${LISTENBRAINZ_API}/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ listen_type: listenType, payload: [entry] }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`ListenBrainz недоступен: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    const data = await readJson(response);
    const detail = typeof data?.error === 'string' ? data.error : '';
    throw new Error(`ListenBrainz: HTTP ${response.status}${detail ? ` (${detail.slice(0, 160)})` : ''}`);
  }
}

export interface ListenbrainzTokenCheck {
  valid: boolean;
  username: string;
  message: string;
}

export async function listenbrainzValidateToken(token: string, fetchImpl: typeof fetch): Promise<ListenbrainzTokenCheck> {
  let response: Response;
  try {
    response = await fetchImpl(`${LISTENBRAINZ_API}/validate-token`, {
      method: 'GET',
      headers: { Authorization: `Token ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`ListenBrainz недоступен: ${errorMessage(error)}`);
  }
  const data = await readJson(response);
  if (!response.ok) throw new Error(`ListenBrainz: HTTP ${response.status}`);
  const valid = data?.valid === true;
  return {
    valid,
    username: typeof data?.user_name === 'string' ? data.user_name.trim() : '',
    message: typeof data?.message === 'string' ? data.message.slice(0, 200) : '',
  };
}
