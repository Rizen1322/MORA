import { describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// Exercise the real httpJson → worker fetch → native RPC path, with the JSC
// AbortSignal implementation. A Node-only test misses its retained listeners.
const mobile = fileURLToPath(new URL('..', import.meta.url));
const code = (await build({
  stdin: {
    resolveDir: mobile,
    contents: [
      "import './src/jsc/prelude.ts';",
      "import { httpJson } from '../server/src/providers/types.ts';",
      "import { outboundFetch, onRpcResult } from './src/worker/rpc.ts';",
      'Object.assign(globalThis, { fetch: outboundFetch, httpJson, onRpcResult });',
    ].join('\n'),
  },
  plugins: [{
    name: 'mobile-transport',
    setup(b) {
      b.onResolve({ filter: /rust-network\.ts$/ }, () => ({ path: fileURLToPath(new URL('../src/worker/replace/rust-network.ts', import.meta.url)) }));
    },
  }],
  bundle: true, write: false, platform: 'browser', format: 'iife', target: 'safari16.4', external: ['node:*'],
})).outputFiles[0].text;

function fixture() {
  const context = vm.createContext({});
  const realm = vm.runInContext('globalThis', context);
  const timers = new Map<number, number>();
  const sent: { id: number; t: string; args?: { timeoutMs?: number } }[] = [];
  realm.moraHost = {
    log() {}, post(message: typeof sent[number]) { sent.push(message); },
    timer(id: number, ms: number) { timers.set(id, ms); },
    clearTimer(id: number) { timers.delete(id); }, now: () => 0,
  };
  vm.runInContext(code, context);
  const owner = new realm.AbortController();
  const signal = owner.signal;
  const listeners = new Set<unknown>();
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type: string, fn: unknown, opts: unknown) => {
    if (type === 'abort') listeners.add(fn);
    add(type, fn, opts);
  };
  signal.removeEventListener = (type: string, fn: unknown) => {
    if (type === 'abort') listeners.delete(fn);
    remove(type, fn);
  };
  const request = () => realm.httpJson('https://fixture.invalid/metadata', { signal, timeoutMs: 2300 });
  function reply(id: number, ok = true, networkCode?: string) {
    const body = new realm.TextEncoder().encode('{"ready":true}').buffer;
    realm.onRpcResult({ t: 'rpc-res', id, ok, value: { status: 200, body, headers: {} }, error: 'fixture unavailable', networkCode });
  }
  function expire() {
    for (const id of [...timers.keys()]) { timers.delete(id); realm.__moraTimer(id); }
  }
  return { owner, timers, listeners, request, sent, reply, expire };
}

describe('iOS provider request lifetime', () => {
  it('leaves no deadline or parent listener per completed metadata request', async () => {
    const f = fixture();
    for (let i = 0; i < 100; i++) {
      const result = f.request();
      f.reply(f.sent[i].id);
      expect((await result).body.ready).toBe(true);
    }
    expect({ timers: f.timers.size, listeners: f.listeners.size }).toEqual({ timers: 0, listeners: 0 });
    f.owner.abort();
    expect(f.sent).toHaveLength(100);
  });
  it('propagates the budget to URLSession and releases it on network failure', async () => {
    const f = fixture(), result = f.request();
    f.reply(f.sent[0].id, false);
    await expect(result).rejects.toThrow('fixture unavailable');
    expect(f.sent[0].args?.timeoutMs).toBe(2300);
    expect(f.timers.size + f.listeners.size).toBe(0);
  });
  it.each(['dns', 'tls', 'offline', 'connection', 'timeout'])('preserves the URLSession %s category', async networkCode => {
    const f = fixture(), result = f.request();
    f.reply(f.sent[0].id, false, networkCode);
    await expect(result).rejects.toMatchObject({ networkCode });
    expect(f.timers.size + f.listeners.size).toBe(0);
  });
  it('cancels native work once, preserves caller reason and ignores a late reply', async () => {
    const f = fixture(), result = f.request(), reason = new Error('replaced');
    f.owner.abort(reason);
    await expect(result).rejects.toBe(reason);
    f.reply(f.sent[0].id);
    await expect(f.request()).rejects.toBe(reason);
    expect(f.sent.map(m => m.t)).toEqual(['rpc', 'rpc-abort']);
    expect(f.timers.size + f.listeners.size).toBe(0);
  });
  it('distinguishes deadline from caller cancellation and keeps the parent usable', async () => {
    const f = fixture(), result = f.request();
    f.expire();
    await expect(result).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(f.sent.map(m => m.t)).toEqual(['rpc', 'rpc-abort']);
    expect(f.owner.signal.aborted).toBe(false);
    expect(f.listeners.size).toBe(0);
    const next = f.request();
    f.reply(f.sent[2].id);
    expect((await next).body.ready).toBe(true);
  });
});
