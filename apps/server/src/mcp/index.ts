import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../app.ts';
import { kvGet, kvSet, type Db } from '../db.ts';
import { callTool, TOOLS, type McpToolOptions } from './tools.ts';

/**
 * Dependency-free, stateless Streamable-HTTP MCP endpoint.
 *
 * One POST carries one JSON-RPC 2.0 message; notifications are answered with 204
 * and the server keeps no session or transport state. Tools act on the running
 * MORA instance: reads come from the database, playback commands go through the
 * same remote-event lane the LAN remote uses.
 */

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set([MCP_PROTOCOL_VERSION, '2024-11-05']);
const MCP_KV_KEY = 'mcp';
const MIN_TOKEN_LENGTH = 16;
const MAX_TOKEN_LENGTH = 256;

export interface McpConfig {
  enabled: boolean;
  token: string | null;
}

export interface McpHandlerOptions extends McpToolOptions {
  /** Optional override of the client-facing endpoint URL (used in the settings panel). */
  endpoint?: string;
}

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: unknown;
  method: string;
  params?: unknown;
}

interface JsonRpcError {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

interface JsonRpcResult {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export type JsonRpcResponse = JsonRpcError | JsonRpcResult;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcError {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function resultResponse(id: JsonRpcId, result: unknown): JsonRpcResult {
  return { jsonrpc: '2.0', id, result };
}

/** Reads the stored MCP settings; damaged/absent values mean "disabled". */
export function readMcpConfig(db: Db): McpConfig {
  const raw = kvGet<unknown>(db, MCP_KV_KEY, {});
  if (!isPlainObject(raw)) return { enabled: false, token: null };
  const token = typeof raw.token === 'string' && raw.token.length >= MIN_TOKEN_LENGTH && raw.token.length <= MAX_TOKEN_LENGTH ? raw.token : null;
  return { enabled: raw.enabled === true, token };
}

function writeMcpConfig(db: Db, config: McpConfig): void {
  kvSet(db, MCP_KV_KEY, config.token ? { enabled: config.enabled, token: config.token } : { enabled: config.enabled });
}

/** Compares two strings without an early exit; length is the only visible difference. */
function safeEqual(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function headerValue(headers: Record<string, unknown>, name: string): unknown {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function presentedToken(request: FastifyRequest): string | null {
  const authorization = headerValue(request.headers as unknown as Record<string, unknown>, 'authorization');
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) return match[1].trim();
  }
  const header = headerValue(request.headers as unknown as Record<string, unknown>, 'x-mcp-token');
  return typeof header === 'string' && header.trim() ? header.trim() : null;
}

function authorized(request: FastifyRequest, token: string): boolean {
  const presented = presentedToken(request);
  return presented !== null && safeEqual(presented, token);
}

function protocolVersionFrom(params: unknown): string {
  const requested = isPlainObject(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
  return requested && SUPPORTED_PROTOCOLS.has(requested) ? requested : MCP_PROTOCOL_VERSION;
}

function parseBody(body: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  if (typeof body !== 'string') return { ok: true, value: body };
  if (!body.trim()) return { ok: false, message: 'Empty JSON-RPC body' };
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false, message: 'Parse error: invalid JSON' };
  }
}

function toolContent(value: unknown): unknown {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) ?? 'null' }] };
}

function toolErrorContent(message: string): unknown {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Handles one JSON-RPC message. A raw string is parsed here so the HTTP layer can
 * return a proper -32700 response instead of a generic 400. Returns null for
 * notifications, which the route answers with 204.
 */
export async function handleMcpRequest(body: unknown, s: Services, opts: McpHandlerOptions = {}): Promise<JsonRpcResponse | null> {
  const parsed = parseBody(body);
  if (!parsed.ok) return errorResponse(null, PARSE_ERROR, parsed.message);
  const message = parsed.value;
  if (Array.isArray(message)) return errorResponse(null, INVALID_REQUEST, 'Batch requests are not supported');
  if (!isPlainObject(message)) return errorResponse(null, INVALID_REQUEST, 'Request must be a JSON object');
  const request = message as Partial<JsonRpcRequest> & Record<string, unknown>;
  if (request.jsonrpc !== '2.0') return errorResponse(null, INVALID_REQUEST, 'jsonrpc must be "2.0"');
  if (typeof request.method !== 'string' || !request.method) return errorResponse(null, INVALID_REQUEST, 'method must be a non-empty string');
  const id = request.id;
  const isNotification = !('id' in request);
  if (!isNotification && !validId(id)) return errorResponse(null, INVALID_REQUEST, 'id must be a string, number or null');
  const requestId: JsonRpcId = isNotification ? null : (id as JsonRpcId);

  const respond = (payload: JsonRpcResponse | null): JsonRpcResponse | null => (isNotification ? null : payload);

  try {
    switch (request.method) {
      case 'initialize':
        return respond(resultResponse(requestId, {
          protocolVersion: protocolVersionFrom(request.params),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mora', version: '0.1.0' },
          instructions: 'MORA is a local music library with AutoMix transitions. Use search to find tracks, play_track or queue_add to control the open MORA client, and build_set to queue an analyzed set for a mood.',
        }));
      case 'ping':
        return respond(resultResponse(requestId, {}));
      case 'tools/list': {
        if (request.params !== undefined && request.params !== null && !isPlainObject(request.params)) {
          return respond(errorResponse(requestId, INVALID_PARAMS, 'params must be an object'));
        }
        return respond(resultResponse(requestId, { tools: TOOLS }));
      }
      case 'tools/call': {
        if (!isPlainObject(request.params)) return respond(errorResponse(requestId, INVALID_PARAMS, 'params must be an object with name and arguments'));
        const name = request.params.name;
        if (typeof name !== 'string' || !name) return respond(errorResponse(requestId, INVALID_PARAMS, 'params.name must be a tool name'));
        if (!TOOLS.some((tool) => tool.name === name)) return respond(errorResponse(requestId, INVALID_PARAMS, `Unknown tool: ${name}`));
        const args = request.params.arguments ?? {};
        if (!isPlainObject(args)) return respond(errorResponse(requestId, INVALID_PARAMS, 'params.arguments must be an object'));
        const outcome = await callTool(name, args, s, opts);
        if (outcome.kind === 'invalid') return respond(errorResponse(requestId, INVALID_PARAMS, outcome.message));
        if (outcome.kind === 'error') return respond(resultResponse(requestId, toolErrorContent(outcome.message)));
        return respond(resultResponse(requestId, toolContent(outcome.value)));
      }
      default:
        if (request.method.startsWith('notifications/')) return null;
        return respond(errorResponse(requestId, METHOD_NOT_FOUND, `Method not found: ${request.method}`));
    }
  } catch {
    // Never leak internal error details (paths, URLs with credentials) to the client.
    return respond(errorResponse(requestId, INTERNAL_ERROR, 'Internal error'));
  }
}

function generateToken(): string {
  return randomBytes(24).toString('hex');
}

function endpointUrl(app: FastifyInstance, s: Services): string {
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : s.cfg.port;
  return `http://127.0.0.1:${port}/mcp`;
}

function configPayload(app: FastifyInstance, s: Services) {
  const config = readMcpConfig(s.db);
  return {
    enabled: config.enabled,
    hasToken: !!config.token,
    token: config.token,
    endpoint: endpointUrl(app, s),
    protocolVersion: MCP_PROTOCOL_VERSION,
  };
}

function hideReply(reply: FastifyReply) {
  return reply.code(404).send({ error: 'Not found' });
}

export function registerMcpRoutes(app: FastifyInstance, s: Services, opts: McpHandlerOptions = {}): void {
  app.get('/api/mcp/config', async () => configPayload(app, s));

  app.put<{ Body: { enabled?: unknown; token?: unknown; regenerate?: unknown } }>('/api/mcp/config', async (req, reply) => {
    const body = req.body;
    if (!isPlainObject(body)) return reply.code(400).send({ error: 'Некорректные настройки MCP' });
    const current = readMcpConfig(s.db);
    let enabled = current.enabled;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') return reply.code(400).send({ error: 'enabled должен быть логическим значением' });
      enabled = body.enabled;
    }
    let token = current.token;
    if (body.regenerate === true) {
      token = generateToken();
    } else if (body.token !== undefined) {
      if (body.token === null || body.token === '') token = null;
      else if (typeof body.token !== 'string' || body.token.length < MIN_TOKEN_LENGTH || body.token.length > MAX_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(body.token)) {
        return reply.code(400).send({ error: `Токен должен содержать ${MIN_TOKEN_LENGTH}–${MAX_TOKEN_LENGTH} печатных символов без пробелов` });
      } else token = body.token;
    }
    writeMcpConfig(s.db, { enabled, token });
    return configPayload(app, s);
  });

  // The MCP transport gets its own encapsulated JSON parser so malformed JSON is
  // reported as a JSON-RPC -32700 response (Fastify's default would answer 400).
  void app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));

    scope.post('/mcp', async (request, reply) => {
      const config = readMcpConfig(s.db);
      if (!config.enabled) return hideReply(reply);
      // Only real JSON requests: this also keeps plain <form>/text POSTs from other pages out
      // when the app listens on a LAN address.
      const contentType = String(request.headers['content-type'] ?? '');
      if (!/^application\/json\s*(;|$)/i.test(contentType)) return reply.code(415).send({ error: 'Content-Type must be application/json' });
      const origin = request.headers.origin;
      if (origin) {
        let same = false;
        try { same = new URL(origin).host === String(request.headers.host ?? ''); } catch { /* malformed or "null" origin */ }
        if (!same) return reply.code(403).send({ error: 'Forbidden' });
      }
      if (config.token && !authorized(request, config.token)) {
        reply.header('WWW-Authenticate', 'Bearer realm="mora"');
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      const response = await handleMcpRequest(request.body, s, opts);
      if (response === null) return reply.code(204).send();
      return reply.type('application/json').send(response);
    });

    scope.get('/mcp', async (_request, reply) => {
      const config = readMcpConfig(s.db);
      if (!config.enabled) return hideReply(reply);
      reply.header('Allow', 'POST');
      return reply.code(405).send({ error: 'Method Not Allowed' });
    });
  });
}
