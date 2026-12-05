import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { kvGet, openDb, q, type Db } from '../src/db.ts';
import { registerScrobbleRoutes } from '../src/routes/scrobble.ts';
import { md5, signParams, lastfmScrobble } from '../src/scrobble/api.ts';
import { ScrobbleConfigStore, normalizeScrobbleUpdate, type ScrobbleConfigUpdate } from '../src/scrobble/config.ts';
import {
  getScrobbleService,
  OUTBOX_LIMIT,
  retryDelayMs,
  ScrobbleService,
  scrobbleThresholdMs,
  shouldScrobble,
  startScrobbler,
  STATE_KEY,
  stopScrobbler,
} from '../src/scrobble/index.ts';

// ---------------------------------------------------------------- fixtures

const temporary: { dirs: string[]; dbs: Db[] } = { dirs: [], dbs: [] };

function makeDb(): Db {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-scrobble-'));
  const db = openDb(dir);
  temporary.dirs.push(dir);
  temporary.dbs.push(db);
  return db;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const db of temporary.dbs.splice(0)) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of temporary.dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

afterAll(() => vi.unstubAllGlobals());

function insertTrack(db: Db, id: string, title: string, artist: string, durationSec: number): void {
  q(
    db,
    'INSERT INTO tracks(id, content_hash, title, artist, album, duration, provider, status, added_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(id, id, title, artist, 'Album', durationSec, 'local', 'ok', Date.now(), Date.now());
}

function insertPlay(db: Db, trackId: string, startedAt: number, durationSec: number): number {
  const result = q(db, 'INSERT INTO plays(track_id, context, started_at, duration_ms) VALUES (?,?,?,?)').run(
    trackId,
    'test',
    startedAt,
    Math.round(durationSec * 1000),
  );
  return Number(result.lastInsertRowid);
}

function endPlay(db: Db, id: number, playedMs: number, reason: string, endedAt: number): void {
  q(db, 'UPDATE plays SET played_ms=?, ended_at=?, end_reason=? WHERE id=?').run(playedMs, endedAt, reason, id);
}

function configure(db: Db, update: ScrobbleConfigUpdate): void {
  new ScrobbleConfigStore(db).save(update);
}

const LASTFM_KEY = '0123456789abcdef0123456789abcdef';
const LASTFM_SECRET = 'lastfm-secret-value';
const LASTFM_SESSION = 'lastfm-session-key-value';
const LISTENBRAINZ_TOKEN = 'listenbrainz-token-value';

const FULL_CONFIG: ScrobbleConfigUpdate = {
  enabled: true,
  lastfm: { enabled: true, apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION, username: 'tester' },
  listenbrainz: { enabled: true, token: LISTENBRAINZ_TOKEN },
};

// ------------------------------------------------------------------- http

interface RecordedCall {
  url: string;
  method: string;
  form: Record<string, string> | null;
  json: Record<string, unknown> | null;
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function defaultResponse(call: RecordedCall): Response {
  if (call.url.includes('ws.audioscrobbler.com')) {
    const method = call.form?.method ?? '';
    if (method === 'track.scrobble') return response({ scrobbles: { '@attr': { accepted: 1, ignored: 0 } } });
    if (method === 'track.updateNowPlaying') return response({ nowplaying: { artist: { '#text': 'x' } } });
    if (method === 'auth.getToken') return response({ token: 'test-token' });
    if (method === 'auth.getSession') return response({ session: { name: 'tester', key: 'session-from-auth', subscriber: 1 } });
    return response({});
  }
  if (call.url.includes('api.listenbrainz.org')) {
    if (call.url.endsWith('/validate-token')) return response({ valid: true, user_name: 'lb-tester' });
    return response({ status: 'ok' });
  }
  return response({});
}

/** Replaces the global fetch (the service's default transport) and records every call. */
function stubFetch(override?: (call: RecordedCall) => Response) {
  const calls: RecordedCall[] = [];
  const mock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let form: Record<string, string> | null = null;
    if (bodyText) {
      try {
        form = Object.fromEntries(new URLSearchParams(bodyText)) as Record<string, string>;
      } catch {
        form = null;
      }
    }
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = bodyText ? (JSON.parse(bodyText) as unknown) : null;
      json = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    const call: RecordedCall = { url, method: String(init?.method ?? 'GET'), form, json };
    calls.push(call);
    return override ? override(call) : defaultResponse(call);
  });
  vi.stubGlobal('fetch', mock);
  return { mock, calls };
}

const isNowPlaying = (call: RecordedCall) =>
  call.form?.method === 'track.updateNowPlaying' ||
  (call.url.includes('listenbrainz') && call.json?.listen_type === 'playing_now');
const isLastfmScrobble = (call: RecordedCall) => call.form?.method === 'track.scrobble';
const isListenbrainzListen = (call: RecordedCall) => call.url.includes('listenbrainz') && call.json?.listen_type === 'single';

// ------------------------------------------------------- pure logic: signing

describe('Last.fm signing', () => {
  it('matches known md5 vectors over sorted key/value pairs', () => {
    // md5('api_key' + key + 'method' + 'auth.getToken' + secret)
    expect(signParams({ method: 'auth.getToken', api_key: LASTFM_KEY }, 's3cr3t')).toBe('7b65e4a403bbe1b4ea5c84d9a79e9ae5');
    // md5('api_keyabc123' + 'artistThe Beatles' + 'duration210' + 'methodtrack.scrobble' + 'sk9876543210' + 'timestamp1700000000' + 'trackYesterday' + 'shh')
    expect(
      signParams(
        { api_key: 'abc123', artist: 'The Beatles', duration: '210', method: 'track.scrobble', sk: '9876543210', timestamp: '1700000000', track: 'Yesterday' },
        'shh',
      ),
    ).toBe('359dd65d02ec6ef3135861b68df19b0d');
  });

  it('ignores format/api_sig and the order of the params', () => {
    const sorted = signParams({ a: '1', b: '2' }, 'k');
    expect(signParams({ b: '2', a: '1', format: 'json', api_sig: 'abc' }, 'k')).toBe(sorted);
    expect(sorted).toBe(md5('a1b2k'));
  });

  it('sends a body whose api_sig matches the visible parameters', async () => {
    const { calls } = stubFetch();
    await lastfmScrobble(
      { apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION },
      { title: 'Yesterday', artist: 'The Beatles', album: 'Help!', durationMs: 210000, timestamp: 1700000000 },
      globalThis.fetch,
    );
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toContain('ws.audioscrobbler.com');
    expect(call.method).toBe('POST');
    const form = call.form!;
    expect(form.method).toBe('track.scrobble');
    expect(form.api_key).toBe(LASTFM_KEY);
    expect(form.sk).toBe(LASTFM_SESSION);
    expect(form.format).toBe('json');
    expect(form.track).toBe('Yesterday');
    expect(form.timestamp).toBe('1700000000');
    const unsigned: Record<string, string> = { ...form };
    delete unsigned.format;
    delete unsigned.api_sig;
    expect(form.api_sig).toBe(signParams(unsigned, LASTFM_SECRET));
  });
});

// ---------------------------------------------------- pure logic: thresholds

describe('scrobble threshold', () => {
  it('requires max(30 s, half the track) unless the track finished or mixed', () => {
    expect(scrobbleThresholdMs(0)).toBe(30000);
    expect(scrobbleThresholdMs(240000)).toBe(120000);

    expect(shouldScrobble({ playedMs: 29999, durationMs: 20000, endReason: 'finished' })).toBe(false);
    expect(shouldScrobble({ playedMs: 30000, durationMs: 20000, endReason: 'finished' })).toBe(true);
    expect(shouldScrobble({ playedMs: 31000, durationMs: 600000, endReason: 'transition' })).toBe(true);

    expect(shouldScrobble({ playedMs: 30000, durationMs: 240000 })).toBe(false);
    expect(shouldScrobble({ playedMs: 119999, durationMs: 240000 })).toBe(false);
    expect(shouldScrobble({ playedMs: 120000, durationMs: 240000, endReason: 'skip' })).toBe(true);
    expect(shouldScrobble({ playedMs: 290000, durationMs: 600000, endReason: 'stop' })).toBe(false);
    expect(shouldScrobble({ playedMs: 300000, durationMs: 600000, endReason: 'stop' })).toBe(true);
    expect(shouldScrobble({ playedMs: 90000, durationMs: 360000, endReason: 'finished' })).toBe(true);
  });

  it('backs off at most every five minutes', () => {
    expect(retryDelayMs(1)).toBe(20000);
    expect(retryDelayMs(2)).toBe(40000);
    expect(retryDelayMs(3)).toBe(80000);
    expect(retryDelayMs(5)).toBe(300000);
    expect(retryDelayMs(10)).toBe(5 * 60 * 1000);
  });
});

// ------------------------------------------------------ config endpoint/mask

describe('scrobble config API', () => {
  function makeApp() {
    const db = makeDb();
    const app = Fastify();
    registerScrobbleRoutes(app, { db });
    return { db, app };
  }

  it('is disabled by default and reports masked, empty secrets', async () => {
    const { app } = makeApp();
    const res = await app.inject('/api/scrobble/config');
    expect(res.statusCode).toBe(200);
    const body = res.json() as { config: Record<string, any>; status: Record<string, any> };
    expect(body.config.enabled).toBe(false);
    expect(body.config.lastfm.configured).toBe(false);
    expect(body.config.lastfm.hasApiKey).toBe(false);
    expect(body.config.listenbrainz.configured).toBe(false);
    expect(body.status.enabled).toBe(false);
    expect(body.status.lastfmConfigured).toBe(false);
    expect(body.status.listenbrainzConfigured).toBe(false);
    expect(body.status.pending).toBe(0);
    await app.close();
  });

  it('stores secrets, persists them, and never returns them in plaintext', async () => {
    const { db, app } = makeApp();
    const put = await app.inject({
      method: 'PUT',
      url: '/api/scrobble/config',
      payload: {
        enabled: true,
        lastfm: { enabled: true, apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION, username: 'tester' },
        listenbrainz: { enabled: true, token: LISTENBRAINZ_TOKEN },
      },
    });
    expect(put.statusCode).toBe(200);
    await getScrobbleService(db).tick();

    const res = await app.inject('/api/scrobble/config');
    const text = res.body;
    for (const secret of [LASTFM_KEY, LASTFM_SECRET, LASTFM_SESSION, LISTENBRAINZ_TOKEN]) expect(text).not.toContain(secret);
    const body = res.json() as { config: Record<string, any>; status: Record<string, any> };
    expect(body.config.enabled).toBe(true);
    expect(body.config.lastfm.configured).toBe(true);
    expect(body.config.lastfm.hasApiKey).toBe(true);
    expect(body.config.lastfm.hasApiSecret).toBe(true);
    expect(body.config.lastfm.hasSessionKey).toBe(true);
    expect(body.config.listenbrainz.configured).toBe(true);
    expect(body.config.listenbrainz.hasToken).toBe(true);
    expect(body.status.lastfmConfigured).toBe(true);
    expect(body.status.listenbrainzConfigured).toBe(true);

    // The stored values survive a round-trip through the sealed provider store.
    const stored = new ScrobbleConfigStore(db).load();
    expect(stored.lastfm.apiKey).toBe(LASTFM_KEY);
    expect(stored.listenbrainz.token).toBe(LISTENBRAINZ_TOKEN);

    // A later PUT without secret fields must not wipe them.
    const again = await app.inject({ method: 'PUT', url: '/api/scrobble/config', payload: { enabled: true } });
    expect(again.statusCode).toBe(200);
    await getScrobbleService(db).tick();
    expect((again.json() as { config: Record<string, any> }).config.lastfm.hasApiKey).toBe(true);
    expect((again.json() as { config: Record<string, any> }).config.listenbrainz.hasToken).toBe(true);
    await app.close();
  });

  it('rejects unknown fields, wrong types and oversized values', async () => {
    const { app } = makeApp();
    const bodies: unknown[] = [
      { unknown: true },
      { enabled: 'yes' },
      { lastfm: { apiKey: 42 } },
      { lastfm: { apiKey: 'x', surprise: 'y' } },
      { lastfm: { apiKey: 'x'.repeat(200) } },
      { listenbrainz: { token: 'x', extra: 1 } },
      { listenbrainz: 'token' },
      [],
    ];
    for (const payload of bodies) {
      const res = await app.inject({ method: 'PUT', url: '/api/scrobble/config', payload: payload as never });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const normalized = normalizeScrobbleUpdate({ lastfm: { apiKey: '  abc  ' } });
    expect(normalized.lastfm?.apiKey).toBe('abc');
    await app.close();
  });

  it('runs the Last.fm token/session desktop flow without exposing secrets', async () => {
    const { db, app } = makeApp();
    await app.inject({
      method: 'PUT',
      url: '/api/scrobble/config',
      payload: { lastfm: { apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET } },
    });
    await getScrobbleService(db).tick();
    stubFetch();

    const token = await app.inject({ method: 'POST', url: '/api/scrobble/lastfm/token' });
    expect(token.statusCode).toBe(200);
    const tokenBody = token.json() as { token: string; url: string };
    expect(tokenBody.token).toBe('test-token');
    expect(tokenBody.url).toBe(`https://www.last.fm/api/auth/?api_key=${LASTFM_KEY}&token=test-token`);

    const session = await app.inject({ method: 'POST', url: '/api/scrobble/lastfm/session', payload: { token: 'test-token' } });
    expect(session.statusCode).toBe(200);
    expect((session.json() as { username: string }).username).toBe('tester');

    const after = await app.inject('/api/scrobble/config');
    const body = after.json() as { config: { lastfm: { configured: boolean; hasSessionKey: boolean } } };
    expect(body.config.lastfm.configured).toBe(true);
    expect(body.config.lastfm.hasSessionKey).toBe(true);
    expect(after.body).not.toContain('session-from-auth');
    expect(after.body).not.toContain(LASTFM_SECRET);
    await app.close();
  });

  it('checks both services with the test endpoint', async () => {
    const { db, app } = makeApp();
    await app.inject({
      method: 'PUT',
      url: '/api/scrobble/config',
      payload: {
        lastfm: { enabled: true, apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION, username: 'tester' },
        listenbrainz: { enabled: true, token: LISTENBRAINZ_TOKEN },
      },
    });
    await getScrobbleService(db).tick();
    stubFetch();

    const res = await app.inject({ method: 'POST', url: '/api/scrobble/test' });
    expect(res.statusCode).toBe(200);
    const report = res.json() as { ok: boolean; lastfm: { ok: boolean }; listenbrainz: { ok: boolean; message: string } };
    expect(report.ok).toBe(true);
    expect(report.lastfm.ok).toBe(true);
    expect(report.listenbrainz.ok).toBe(true);
    expect(report.listenbrainz.message).toContain('lb-tester');

    // The name reported by ListenBrainz becomes the displayed account name.
    const config = (await app.inject('/api/scrobble/config')).json() as { config: { listenbrainz: { user: string } } };
    expect(config.config.listenbrainz.user).toBe('lb-tester');
    await app.close();
  });
});

// ------------------------------------------------------------ service: plays

describe('ScrobbleService', () => {
  it('sends now-playing once, then exactly one scrobble per completed play', async () => {
    const db = makeDb();
    insertTrack(db, 't1', 'Северный свет', 'Ночная Смена', 240);
    configure(db, FULL_CONFIG);
    const { calls } = stubFetch();

    let clock = 1_700_000_000_000;
    const service = new ScrobbleService({ db, now: () => clock, onLog: () => {} });
    const playId = insertPlay(db, 't1', clock, 240);

    await service.tick();
    expect(calls.filter(isNowPlaying)).toHaveLength(2); // Last.fm + ListenBrainz
    expect(calls.filter(isLastfmScrobble)).toHaveLength(0);
    expect(calls.filter(isListenbrainzListen)).toHaveLength(0);
    expect(service.status().active).toBe(1);

    // Same row, next poll: now-playing is not repeated.
    clock += 3000;
    await service.tick();
    expect(calls.filter(isNowPlaying)).toHaveLength(2);

    // Completion: 200 s of a 240 s track with end_reason=finished.
    endPlay(db, playId, 200_000, 'finished', clock);
    clock += 3000;
    await service.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(1);
    expect(calls.filter(isListenbrainzListen)).toHaveLength(1);
    expect(service.status().active).toBe(0);
    expect(service.status().pending).toBe(0);

    const scrobbleCall = calls.find(isLastfmScrobble)!;
    expect(scrobbleCall.form?.artist).toBe('Ночная Смена');
    expect(scrobbleCall.form?.track).toBe('Северный свет');
    const listen = calls.find(isListenbrainzListen)!;
    const payload = (listen.json?.payload as Record<string, unknown>[])[0] as { listened_at: number; track_metadata: Record<string, unknown> };
    expect(payload.listened_at).toBe(Math.floor(1_700_000_000_000 / 1000));
    expect(payload.track_metadata.artist_name).toBe('Ночная Смена');

    // Neither service is asked twice for the same play row.
    clock += 3000;
    await service.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(1);
    expect(calls.filter(isListenbrainzListen)).toHaveLength(1);

    // A fresh instance on the same database does not replay the scrobble either.
    const restarted = new ScrobbleService({ db, now: () => clock, onLog: () => {} });
    await restarted.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(1);
    expect(calls.filter(isListenbrainzListen)).toHaveLength(1);
  });

  it('ignores short plays and tracks without artist/title', async () => {
    const db = makeDb();
    insertTrack(db, 'short', 'Короткая', 'Артист', 240);
    insertTrack(db, 'empty', '', '', 240);
    configure(db, FULL_CONFIG);
    const { calls } = stubFetch();

    const clock = 1_700_000_000_000;
    const service = new ScrobbleService({ db, now: () => clock, onLog: () => {} });

    // Detected after it already ended: 10 s of listening never becomes a scrobble.
    const shortId = insertPlay(db, 'short', clock, 240);
    endPlay(db, shortId, 10_000, 'skip', clock + 10_000);
    const emptyId = insertPlay(db, 'empty', clock + 20_000, 240);
    endPlay(db, emptyId, 200_000, 'finished', clock + 220_000);

    await service.tick();
    expect(calls).toHaveLength(0);
    expect(service.status().pending).toBe(0);
    expect(service.status().active).toBe(0);
  });

  it('does nothing at all while disabled', async () => {
    const db = makeDb();
    insertTrack(db, 't1', 'Тишина', 'Артист', 240);
    configure(db, { enabled: false, lastfm: { enabled: true, apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION }, listenbrainz: { enabled: true, token: LISTENBRAINZ_TOKEN } });
    const { calls } = stubFetch();
    const clock = 1_700_000_000_000;
    const service = new ScrobbleService({ db, now: () => clock, onLog: () => {} });
    const playId = insertPlay(db, 't1', clock, 240);
    endPlay(db, playId, 200_000, 'finished', clock + 200_000);

    await service.tick();
    expect(calls).toHaveLength(0);
    expect(service.status().enabled).toBe(false);
    expect(service.status().pending).toBe(0);
  });

  it('does not replay plays that happened while it was enabled but a service was off', async () => {
    const db = makeDb();
    insertTrack(db, 't1', 'Тишина', 'Артист', 240);
    configure(db, {
      enabled: true,
      lastfm: { enabled: false, apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION },
      listenbrainz: { enabled: true, token: LISTENBRAINZ_TOKEN },
    });
    const { calls } = stubFetch();
    const clock = 1_700_000_000_000;
    const service = new ScrobbleService({ db, now: () => clock, onLog: () => {} });
    const playId = insertPlay(db, 't1', clock, 240);
    endPlay(db, playId, 200_000, 'finished', clock + 200_000);
    await service.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(0);
    expect(calls.filter(isListenbrainzListen)).toHaveLength(1);
    expect(service.status().pending).toBe(0);

    // Enabling Last.fm later must not resend the already finished play to it.
    service.saveConfig({ lastfm: { enabled: true } });
    await service.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(0);
  });

  it('skips plays made while the master switch was off', async () => {
    const db = makeDb();
    insertTrack(db, 't1', 'Пауза', 'Артист', 240);
    configure(db, { enabled: false, lastfm: { enabled: true, apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION } });
    const { calls } = stubFetch();
    const clock = 1_700_000_000_000;
    const service = new ScrobbleService({ db, now: () => clock, onLog: () => {} });
    const playId = insertPlay(db, 't1', clock, 240);
    endPlay(db, playId, 200_000, 'finished', clock + 200_000);
    await service.tick();
    expect(calls).toHaveLength(0);

    service.saveConfig({ enabled: true });
    await service.tick();
    expect(calls).toHaveLength(0);
    expect(service.status().pending).toBe(0);
  });

  it('keeps failed scrobbles in the outbox and retries with backoff', async () => {
    const db = makeDb();
    insertTrack(db, 't1', 'Очередь', 'Артист', 240);
    configure(db, {
      enabled: true,
      lastfm: { enabled: true, apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION },
      listenbrainz: { enabled: false, token: '' },
    });

    let failing = true;
    const { calls } = stubFetch((call) => {
      if (isLastfmScrobble(call) && failing) return response({ error: 16, message: 'The service is temporarily unavailable' }, 503);
      return defaultResponse(call);
    });

    let clock = 1_700_000_000_000;
    const service = new ScrobbleService({ db, now: () => clock, onLog: () => {} });
    const playId = insertPlay(db, 't1', clock, 240);
    endPlay(db, playId, 200_000, 'finished', clock + 200_000);

    await service.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(1);
    expect(service.status().pending).toBe(1);
    expect(service.status().lastError).toMatch(/temporarily unavailable/);

    // Persisted in kv, so a restarted process can still send it.
    const persisted = kvGet<{ outbox: { attempts: number; nextAt: number }[] }>(db, STATE_KEY, { outbox: [] });
    expect(persisted.outbox).toHaveLength(1);
    expect(persisted.outbox[0].attempts).toBe(1);
    expect(persisted.outbox[0].nextAt).toBeGreaterThan(clock);

    // Within the backoff window nothing is retried.
    clock += 1000;
    await service.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(1);

    // After the delay the retry goes out and the outbox drains.
    failing = false;
    clock += retryDelayMs(1) + 1;
    await service.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(2);
    expect(service.status().pending).toBe(0);
    expect(service.status().lastError).toBeNull();

    // A third poll never re-sends a delivered scrobble.
    clock += 3000;
    await service.tick();
    expect(calls.filter(isLastfmScrobble)).toHaveLength(2);
  });

  it('shares one service between routes and the unref\'d poller and stops cleanly', async () => {
    const db = makeDb();
    insertTrack(db, 't1', 'Поллер', 'Артист', 240);
    configure(db, FULL_CONFIG);
    const { calls } = stubFetch();

    const service = startScrobbler({ db });
    expect(getScrobbleService(db)).toBe(service);
    await service.tick(); // drain the pass started by start()

    insertPlay(db, 't1', 1_700_000_000_000, 240);
    await service.tick();
    expect(calls.filter(isNowPlaying)).toHaveLength(2);

    await stopScrobbler({ db });
    expect(getScrobbleService(db)).not.toBe(service);
  });

  it('bounds the persisted outbox', async () => {
    const db = makeDb();
    insertTrack(db, 't1', 'Много', 'Артист', 240);
    configure(db, { enabled: true, lastfm: { enabled: true, apiKey: LASTFM_KEY, apiSecret: LASTFM_SECRET, sessionKey: LASTFM_SESSION } });
    stubFetch((call) => (isLastfmScrobble(call) ? response({ error: 16, message: 'offline' }, 503) : defaultResponse(call)));
    const clock = 1_700_000_000_000;
    const service = new ScrobbleService({ db, now: () => clock, onLog: () => {} });

    // Each tick investigates at most 50 new rows; enough completed plays overflow the outbox.
    for (let index = 0; index < OUTBOX_LIMIT + 10; index += 1) {
      const playId = insertPlay(db, 't1', clock + index * 1000, 240);
      endPlay(db, playId, 200_000, 'finished', clock + index * 1000 + 200_000);
    }
    for (let index = 0; index < 5; index += 1) await service.tick();
    const persisted = kvGet<{ outbox: unknown[] }>(db, STATE_KEY, { outbox: [] });
    expect(persisted.outbox.length).toBeLessThanOrEqual(OUTBOX_LIMIT);
  });
});
