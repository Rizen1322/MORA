import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { startLanListener } from '../lan.ts';

it('serves paired phones while keeping Desktop endpoints and credentials private', async () => {
  const app = Fastify();
  const desktopToken = 'internal-desktop-token';
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers['x-access-token'] !== desktopToken) return reply.code(401).send();
  });
  app.get('/api/lan/info', async () => ({ token: desktopToken }));
  app.post('/api/handoff', async request => ({ snapshot: request.body }));
  app.get('/api/settings', async () => ({ ok: true }));
  await app.ready();
  const lan = await startLanListener(app, desktopToken);
  try {
    const { port, token } = lan.info();
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'x-access-token': token };
    expect(token).not.toBe(desktopToken);
    expect((await fetch(base + '/api/lan/info')).status).toBe(401);
    expect((await fetch(base + '/api/lan/info', { headers: { 'x-access-token': desktopToken } })).status).toBe(401);
    expect((await fetch(base + '/api/lan/info', { headers: { ...headers, origin: 'https://example.com' } })).status).toBe(401);
    expect(await (await fetch(base + '/api/lan/info', { headers })).json()).toMatchObject({ port, token });
    expect((await fetch(base + '/api/settings', { headers })).status).toBe(404);
    const snapshot = { trackId: 'track', positionSec: 32, queueTrackIds: ['track'] };
    const response = await fetch(base + '/api/handoff', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(snapshot),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ snapshot });
  } finally {
    await lan.close();
    await app.close();
  }
});
