import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANALYZER_VERSION } from '@automix/core';
import type { Services } from '../src/app.ts';
import { kvSet, openDb, type Db } from '../src/db.ts';
import { handleMcpRequest, registerMcpRoutes } from '../src/mcp/index.ts';
import { TOOLS } from '../src/mcp/tools.ts';
import type { ServerEvent } from '../src/events.ts';
import type { TrackRow } from '../src/library.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-mcp-test-'));
let db: Db;

function trackRow(patch: Partial<TrackRow> & Pick<TrackRow, 'id' | 'content_hash' | 'title'>): TrackRow {
  return {
    artist: '',
    album: '',
    album_artist: '',
    track_no: null,
    disc_no: null,
    year: null,
    genre: '',
    duration: 240,
    sample_rate: null,
    channels: null,
    codec: null,
    bitrate: null,
    size: null,
    cover_id: null,
    provider: 'local',
    status: 'ok',
    error: null,
    added_at: 1,
    updated_at: 1,
    play_count: 0,
    skip_count: 0,
    last_played_at: null,
    saved: 1,
    pinned: 0,
    ...patch,
  };
}

const libraryTracks: TrackRow[] = [
  trackRow({ id: 'local-1', content_hash: 'hash-local-1', title: 'Северный свет', artist: 'Ночная Смена', album: 'Огни трассы', duration: 245, saved: 1 }),
  trackRow({ id: 'local-2', content_hash: 'hash-local-2', title: 'Slow Sunrise', artist: 'Morning Club', album: 'Calm', duration: 200, genre: 'chill' }),
  trackRow({ id: 'local-3', content_hash: 'hash-local-3', title: 'Pulse', artist: 'Night Club', album: 'Drive', duration: 300 }),
];

const emitted: ServerEvent[] = [];
const commands: { command: string; value?: unknown }[] = [];

function publicTrack(externalId: string, title: string, artist: string, duration: number) {
  return {
    externalId,
    title,
    artist,
    album: '',
    duration,
    coverUrl: null,
    pageUrl: `https://example.invalid/watch?v=${externalId}`,
    license: null,
    playable: true,
    source: 'ytmusic',
    audioProvider: 'youtube',
    kind: 'song',
    explicit: false,
    uploader: artist,
    labels: [],
    artistId: null,
    albumId: null,
  };
}

function makeServices(): Services {
  return {
    cfg: { port: 4730 },
    db,
    events: { emit: (event: ServerEvent) => { emitted.push(event); } },
    lib: {
      all: () => libraryTracks,
      get: (id: string) => libraryTracks.find((track) => track.id === id) ?? null,
      mixingPolicy: new Map([['local', true]]),
    },
    analysis: { get: () => null },
    publicMusic: {
      search: async (source: string, query: string) => {
        if (query === 'broken') throw new Error('source failed');
        return source === 'ytmusic' ? [publicTrack('yt-1', 'Sunrise', 'Morning Club', 201)] : [];
      },
      known: () => new Map([['yt-1', 'local-2']]),
      prepareProgressive: async () => 'remote-1',
      ytdlp: { available: true },
    },
    onRemoteCommand: async (command: string, value?: unknown) => { commands.push({ command, value }); },
  } as unknown as Services;
}

function summary(bpm: number, energy: number, camelot: string): string {
  return JSON.stringify({
    bpm,
    camelot,
    keyName: camelot,
    energy,
    rhythm: 0.6,
    features: { energy, brightness: 0.5, rhythmStrength: 0.6, onsetRate: 0.5, bassWeight: 0.5, midDensity: 0.5, dynamics: 0.5, acousticness: 0.2 },
  });
}

function seedAnalyzedLibrary(): void {
  const insertTrack = db.prepare(
    `INSERT INTO tracks(id, content_hash, title, artist, album, genre, duration, provider, status, added_at, updated_at, saved)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 'ok', ?, ?, 1)`,
  );
  const insertAnalysis = db.prepare('INSERT INTO analysis(content_hash, version, status, summary, updated_at) VALUES (?, ?, ?, ?, ?)');
  const rows: [string, string, string, number, number][] = [
    ['bs-calm', 'hash-bs-calm', 'Quiet Water', 210, 0.25],
    ['bs-mid', 'hash-bs-mid', 'Evening Drive', 240, 0.55],
    ['bs-hot', 'hash-bs-hot', 'Redline', 230, 0.85],
  ];
  for (const [id, hash, title, duration, energy] of rows) {
    insertTrack.run(id, hash, title, 'Test Artist', 'Test Album', 'electronic', duration, Date.now(), Date.now());
    insertAnalysis.run(hash, ANALYZER_VERSION, 'done', summary(120 + Math.round(energy * 20), energy, '8A'), Date.now());
  }
}

async function call(services: Services, method: string, params?: unknown) {
  return handleMcpRequest({ jsonrpc: '2.0', id: 'test', method, params }, services);
}

function payload(response: Awaited<ReturnType<typeof handleMcpRequest>>) {
  if (!response || 'error' in response) throw new Error(`unexpected JSON-RPC error: ${JSON.stringify(response)}`);
  return response.result as { content: { type: string; text: string }[]; isError?: boolean };
}

function contentValue(response: Awaited<ReturnType<typeof handleMcpRequest>>) {
  return JSON.parse(payload(response).content[0].text) as Record<string, unknown>;
}

let services: Services;

beforeAll(() => {
  db = openDb(root);
  seedAnalyzedLibrary();
  services = makeServices();
});

afterAll(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('MCP JSON-RPC protocol', () => {
  it('initializes with the requested protocol version and tool capability', async () => {
    const response = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      services,
    );
    expect(response).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mora' } },
    });
  });

  it('falls back to the current protocol version for an unknown one', async () => {
    const response = await call(services, 'initialize', { protocolVersion: '1999-01-01' });
    expect(response).toMatchObject({ result: { protocolVersion: '2025-06-18' } });
  });

  it('accepts notifications/initialized without a response', async () => {
    expect(await call(services, 'notifications/initialized')).toBeNull();
  });

  it('answers ping', async () => {
    expect(await call(services, 'ping')).toMatchObject({ result: {} });
  });

  it('lists every tool with a JSON Schema', async () => {
    const response = await call(services, 'tools/list');
    const result = payload(response) as unknown as { tools: { name: string; inputSchema: { type: string; properties: Record<string, unknown> } }[] };
    const names = result.tools.map((tool) => tool.name);
    expect(names).toEqual(['search', 'now_playing', 'play_track', 'queue_add', 'queue_clear', 'pause', 'resume', 'next', 'build_set']);
    expect(names).toEqual(TOOLS.map((tool) => tool.name));
    for (const tool of result.tools) expect(tool.inputSchema.type).toBe('object');
  });

  it('reports parse and invalid-request errors', async () => {
    expect(await handleMcpRequest('{not json', services)).toMatchObject({ id: null, error: { code: -32700 } });
    expect(await handleMcpRequest([], services)).toMatchObject({ error: { code: -32600 } });
    expect(await handleMcpRequest({ jsonrpc: '2.0', id: 2 }, services)).toMatchObject({ error: { code: -32600 } });
    expect(await handleMcpRequest({ jsonrpc: '1.0', id: 2, method: 'ping' }, services)).toMatchObject({ error: { code: -32600 } });
    expect(await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'does/not/exist' }, services)).toMatchObject({ error: { code: -32601 } });
    expect(await call(services, 'tools/call', { name: 'missing', arguments: {} })).toMatchObject({ error: { code: -32602 } });
    expect(await call(services, 'tools/call', { name: 'search', arguments: 'nope' })).toMatchObject({ error: { code: -32602 } });
  });

  it('rejects invalid tool arguments with -32602', async () => {
    expect(await call(services, 'tools/call', { name: 'search', arguments: { query: '' } })).toMatchObject({ error: { code: -32602 } });
    expect(await call(services, 'tools/call', { name: 'search', arguments: { query: 'x', limit: 0 } })).toMatchObject({ error: { code: -32602 } });
    expect(await call(services, 'tools/call', { name: 'queue_add', arguments: { trackIds: 'nope' } })).toMatchObject({ error: { code: -32602 } });
    expect(await call(services, 'tools/call', { name: 'build_set', arguments: { mood: 'wild' } })).toMatchObject({ error: { code: -32602 } });
    expect(await call(services, 'tools/call', { name: 'build_set', arguments: { mood: 'calm', durationMin: 3 } })).toMatchObject({ error: { code: -32602 } });
  });
});

describe('MCP tools', () => {
  it('search returns library matches and normalized online results', async () => {
    const response = await call(services, 'tools/call', { name: 'search', arguments: { query: 'Северный свет', limit: 10 } });
    const value = contentValue(response) as { results: Record<string, unknown>[] };
    expect(value.results.length).toBeGreaterThan(0);
    const local = value.results.find((result) => result.provider === 'local');
    expect(local).toMatchObject({ trackId: 'local-1', title: 'Северный свет', artist: 'Ночная Смена', duration: 245 });
    expect(Object.keys(local!)).not.toContain('token');

    const online = await call(services, 'tools/call', { name: 'search', arguments: { query: 'sunrise' } });
    const onlineValue = contentValue(online) as { results: Record<string, unknown>[] };
    expect(onlineValue.results).toContainEqual(expect.objectContaining({ provider: 'ytmusic', title: 'Sunrise', trackId: 'local-2' }));
  });

  it('search survives a failing online source', async () => {
    const response = await call(services, 'tools/call', { name: 'search', arguments: { query: 'broken' } });
    expect(payload(response).content[0].type).toBe('text');
  });

  it('now_playing returns null before any play and the latest play afterwards', async () => {
    const empty = await call(services, 'tools/call', { name: 'now_playing', arguments: {} });
    expect(contentValue(empty)).toEqual({ track: null });

    const insertTrack = db.prepare(
      `INSERT INTO tracks(id, content_hash, title, artist, album, duration, provider, status, added_at, updated_at, saved)
       VALUES ('np-1', 'hash-np-1', 'Late Night', 'Test Artist', 'Test Album', 180, 'local', 'ok', ?, ?, 1)`,
    );
    insertTrack.run(Date.now(), Date.now());
    db.prepare('INSERT INTO plays(track_id, started_at, ended_at, played_ms, duration_ms) VALUES (?, ?, NULL, ?, ?)').run('np-1', Date.now(), 42_000, 180_000);
    const playing = await call(services, 'tools/call', { name: 'now_playing', arguments: {} });
    expect(contentValue(playing)).toMatchObject({ track: { trackId: 'np-1', title: 'Late Night', artist: 'Test Artist', playing: true } });
  });

  it('play_track emits the remote command for a resolved track', async () => {
    commands.length = 0;
    emitted.length = 0;
    const response = await call(services, 'tools/call', { name: 'play_track', arguments: { trackId: 'local-1' } });
    expect(contentValue(response)).toMatchObject({ trackId: 'local-1', command: 'play-track' });
    expect(commands).toContainEqual({ command: 'play-track', value: { trackIds: ['local-1'] } });
    expect(emitted).toContainEqual({ type: 'remote', command: 'play-track', value: { trackIds: ['local-1'] } });
  });

  it('play_track resolves a query against the library and reports missing tracks', async () => {
    commands.length = 0;
    const byQuery = await call(services, 'tools/call', { name: 'play_track', arguments: { query: 'slow sunrise' } });
    expect(contentValue(byQuery)).toMatchObject({ trackId: 'local-2' });
    const missing = await call(services, 'tools/call', { name: 'play_track', arguments: { trackId: 'does-not-exist' } });
    expect(payload(missing).isError).toBe(true);
  });

  it('queue_add filters unknown ids and sends queue-add', async () => {
    commands.length = 0;
    const response = await call(services, 'tools/call', { name: 'queue_add', arguments: { trackIds: ['local-1', 'missing', 'local-3'] } });
    expect(contentValue(response)).toMatchObject({ added: 2, trackIds: ['local-1', 'local-3'] });
    expect(commands).toContainEqual({ command: 'queue-add', value: { trackIds: ['local-1', 'local-3'] } });
  });

  it('maps queue_clear, pause, resume and next to remote commands', async () => {
    commands.length = 0;
    await call(services, 'tools/call', { name: 'queue_clear', arguments: {} });
    await call(services, 'tools/call', { name: 'pause', arguments: {} });
    await call(services, 'tools/call', { name: 'resume', arguments: {} });
    await call(services, 'tools/call', { name: 'next', arguments: {} });
    expect(commands.map((c) => c.command)).toEqual(['queue-clear', 'pause', 'play', 'next']);
  });

  it('build_set composes an analyzed set, caps it by duration and queues it', async () => {
    commands.length = 0;
    emitted.length = 0;
    const response = await call(services, 'tools/call', { name: 'build_set', arguments: { mood: 'energetic', durationMin: 10 } });
    const value = contentValue(response) as { tracks: { trackId: string; bpm: number | null; energy: number | null }[]; totalMinutes: number; mood: string; queued: boolean };
    expect(value.mood).toBe('energetic');
    expect(value.queued).toBe(true);
    // 10 minutes with ~4-minute tracks never selects more than the target allows.
    expect(value.totalMinutes).toBeLessThanOrEqual(10);
    expect(value.tracks.length).toBeGreaterThan(0);
    expect(value.tracks[0]).toHaveProperty('bpm');
    const queued = commands.find((c) => c.command === 'queue-add');
    expect(queued).toBeTruthy();
    expect((queued!.value as { trackIds: string[] }).trackIds).toEqual(value.tracks.map((track) => track.trackId));
    expect(emitted).toContainEqual(expect.objectContaining({ type: 'remote', command: 'queue-add' }));
  });

  it('build_set starts from the seed track when it is analyzed', async () => {
    commands.length = 0;
    const response = await call(services, 'tools/call', { name: 'build_set', arguments: { mood: 'calm', durationMin: 10, seedTrackId: 'bs-hot' } });
    const value = contentValue(response) as { tracks: { trackId: string }[] };
    expect(value.tracks[0].trackId).toBe('bs-hot');
    const seeded = await call(services, 'tools/call', { name: 'build_set', arguments: { mood: 'calm', seedTrackId: 'missing-seed' } });
    expect(payload(seeded).isError).toBe(true);
  });
});

describe('MCP HTTP endpoint', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = Fastify();
    registerMcpRoutes(app, services);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  function post(body: unknown, headers: Record<string, string> = {}) {
    return app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json', ...headers }, payload: typeof body === 'string' ? body : JSON.stringify(body) });
  }

  it('hides the endpoint while disabled (404)', async () => {
    kvSet(db, 'mcp', { enabled: false });
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(404);
  });

  it('serves initialize over HTTP when enabled without a token', async () => {
    kvSet(db, 'mcp', { enabled: true, token: null });
    const response = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.json()).toMatchObject({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'mora' } } });
  });

  it('accepts only JSON content type', async () => {
    kvSet(db, 'mcp', { enabled: true, token: null });
    const response = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'text/plain' }, payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    expect(response.statusCode).toBe(415);
  });

  it('requires the token when one is configured', async () => {
    const token = 'test-token-0123456789abcdef';
    kvSet(db, 'mcp', { enabled: true, token });
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(401);
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: 'Bearer wrong-token-0123456789' })).statusCode).toBe(401);
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: `Bearer ${token}` })).statusCode).toBe(200);
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'x-mcp-token': token })).statusCode).toBe(200);
  });

  it('returns -32700 for malformed JSON and 204 for notifications', async () => {
    kvSet(db, 'mcp', { enabled: true, token: null });
    const malformed = await post('{oops');
    expect(malformed.statusCode).toBe(200);
    expect(malformed.json()).toMatchObject({ id: null, error: { code: -32700 } });
    const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notification.statusCode).toBe(204);
    expect(notification.body).toBe('');
  });

  it('rejects GET on the endpoint with 405', async () => {
    const response = await app.inject({ method: 'GET', url: '/mcp' });
    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe('POST');
  });

  it('exposes config for the settings UI without leaking it through tools/list', async () => {
    const config = await app.inject({ method: 'GET', url: '/api/mcp/config' });
    expect(config.json()).toMatchObject({ enabled: true, endpoint: 'http://127.0.0.1:4730/mcp', protocolVersion: '2025-06-18' });
    const updated = await app.inject({ method: 'PUT', url: '/api/mcp/config', payload: { enabled: true, regenerate: true } });
    const updatedBody = updated.json() as { token: string; enabled: boolean };
    expect(updatedBody.enabled).toBe(true);
    expect(typeof updatedBody.token).toBe('string');
    expect(updatedBody.token.length).toBeGreaterThanOrEqual(16);
    const listed = await post({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, { authorization: `Bearer ${updatedBody.token}` });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(updatedBody.token);
  });
});
