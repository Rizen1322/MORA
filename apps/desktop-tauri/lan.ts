import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import type { FastifyInstance } from 'fastify';

const publicRoutes = new Set([
  'GET /api/lan/sync-bundle', 'POST /api/lan/sync-bundle',
  'GET /api/lan/tracks',
  'GET /api/handoff', 'POST /api/handoff',
  'GET /api/remote/state', 'POST /api/remote/command',
]);

export async function startLanListener(app: FastifyInstance, desktopToken: string, previous?: { token: string; port: number }) {
  const token = previous && /^[a-f0-9]{48}$/.test(previous.token) && previous.token !== desktopToken
    ? previous.token : randomBytes(24).toString('hex');
  const preferredPort = previous && Number.isInteger(previous.port) && previous.port > 0 && previous.port <= 65535
    ? previous.port : 0;
  const key = Buffer.from(token);
  const info = () => {
    const port = (server.address() as AddressInfo).port;
    const hosts = [...new Set(Object.values(os.networkInterfaces()).flatMap(entries =>
      (entries ?? []).filter(entry => entry.family === 'IPv4' && !entry.internal).map(entry => entry.address),
    ))];
    const deviceName = os.hostname() || 'MORA';
    const qrPayload = JSON.stringify({ type: 'mora-lan', hosts, port, token, deviceName });
    return { hosts, port, token, deviceName, qrPayload };
  };
  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0];
    const route = `${request.method} ${path}`;
    response.setHeader('Cache-Control', 'no-store');
    const supplied = request.headers['x-access-token'];
    const bytes = typeof supplied === 'string' ? Buffer.from(supplied) : null;
    if (request.headers.origin || !bytes || bytes.length !== key.length || !timingSafeEqual(bytes, key)) {
      response.writeHead(401).end();
    } else if (route === 'GET /api/lan/info') {
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify(info()));
    } else if (publicRoutes.has(route) || /^(GET|PUT) \/api\/lan\/tracks\/[a-f0-9]{64}\/(audio|analysis)$/.test(route)) {
      request.url = route === 'GET /api/lan/sync-bundle' && request.url?.endsWith('?analysis=0')
        ? '/api/lan/sync-bundle?analysis=0' : path;
      request.headers.host = '127.0.0.1';
      request.headers['x-access-token'] = desktopToken;
      app.routing(request, response);
    } else {
      response.writeHead(404).end();
    }
  });
  const listen = (port: number) => new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', failed); resolve(); };
    server.once('error', failed);
    server.once('listening', ready);
    server.listen(port, '0.0.0.0');
  });
  try { await listen(preferredPort); }
  catch (error) {
    if (!preferredPort || !['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    await listen(0);
  }
  return {
    info,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
