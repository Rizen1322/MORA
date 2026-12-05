import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';

/**
 * Boots the real Fastify application (no workers) and checks that the new
 * integrations are actually mounted: MCP, scrobbling, auto-tagging, settings.
 * FFmpeg is never executed because no media is imported.
 */
describe('server integration surfaces', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automix-integration-'));
  let app: Awaited<ReturnType<typeof createApp>>;
  let mcpToken = '';

  beforeAll(async () => {
    app = await createApp({
      dataDir: path.join(dir, 'data'),
      analysisWorkers: 1,
      stemsPython: null,
      port: 0,
      host: '127.0.0.1',
    }, { startWorkers: false, deferVerifySources: true });
  });

  afterAll(async () => {
    await app?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('serves health and settings', async () => {
    const health = await app.app.inject({ method: 'GET', url: '/api/health', headers: { host: '127.0.0.1:5000' } });
    expect(health.statusCode).toBe(200);
    expect(health.json().ok).toBe(true);
    const settings = await app.app.inject({ method: 'GET', url: '/api/settings', headers: { host: '127.0.0.1:5000' } });
    expect(settings.statusCode).toBe(200);
    expect(settings.json().automix).toBeTruthy();
  });

  it('mounts the MCP endpoint disabled by default and protects it with a token', async () => {
    const config = await app.app.inject({ method: 'GET', url: '/api/mcp/config', headers: { host: '127.0.0.1:5000' } });
    expect(config.statusCode).toBe(200);
    expect(config.json().enabled).toBe(false);

    const disabled = await app.app.inject({
      method: 'POST', url: '/mcp', headers: { host: '127.0.0.1:5000', 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    expect(disabled.statusCode).toBe(404);

    const enabled = await app.app.inject({
      method: 'PUT', url: '/api/mcp/config', headers: { host: '127.0.0.1:5000', 'content-type': 'application/json' },
      payload: { enabled: true, regenerate: true },
    });
    expect(enabled.statusCode).toBe(200);
    mcpToken = enabled.json().token;
    expect(typeof mcpToken).toBe('string');
    expect(mcpToken.length).toBeGreaterThanOrEqual(16);

    const unauthorized = await app.app.inject({
      method: 'POST', url: '/mcp', headers: { host: '127.0.0.1:5000', 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    expect(unauthorized.statusCode).toBe(401);

    const initialize = await app.app.inject({
      method: 'POST', url: '/mcp',
      headers: { host: '127.0.0.1:5000', 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    });
    expect(initialize.statusCode).toBe(200);
    expect(initialize.json().result.serverInfo.name).toBe('mora');

    const tools = await app.app.inject({
      method: 'POST', url: '/mcp',
      headers: { host: '127.0.0.1:5000', 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    expect(tools.statusCode).toBe(200);
    const names = tools.json().result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['search', 'play_track', 'queue_add', 'build_set', 'now_playing']));

    const now = await app.app.inject({
      method: 'POST', url: '/mcp',
      headers: { host: '127.0.0.1:5000', 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      payload: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'now_playing', arguments: {} } },
    });
    expect(now.statusCode).toBe(200);
    expect(now.json().result.content[0].type).toBe('text');
    expect(now.json().result.content[0].text).toBeTruthy();

    const unknown = await app.app.inject({
      method: 'POST', url: '/mcp',
      headers: { host: '127.0.0.1:5000', 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      payload: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json().error.code).toBe(-32602);
  });

  it('mounts scrobbling and auto-tagging routes', async () => {
    const scrobble = await app.app.inject({ method: 'GET', url: '/api/scrobble/config', headers: { host: '127.0.0.1:5000' } });
    expect(scrobble.statusCode).toBe(200);
    expect(scrobble.json().config.enabled).toBe(false);
    expect(scrobble.json().config.lastfm).toBeTruthy();

    const autotag = await app.app.inject({ method: 'GET', url: '/api/tracks/missing/autotag', headers: { host: '127.0.0.1:5000' } });
    expect(autotag.statusCode).toBe(404);
  });
});
