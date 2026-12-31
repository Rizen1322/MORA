import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { FromWorker, ToWorker } from '../shared/protocol.ts';
import { secretKey } from './native.ts';

/**
 * Where the page's /api requests go: the server worker in this WebView, or apps/server in the
 * app process (ios/App/App/NativeServer.swift) once the library has moved there. Both speak the
 * worker protocol of ../shared/protocol.ts.
 */
export interface ServerPort {
  post(m: ToWorker, transfer?: Transferable[]): void;
  listen(onMessage: (m: FromWorker) => void, onError: (text: string) => void): void;
}

export function workerPort(): ServerPort {
  const w = new Worker(new URL('./server-worker.js', document.baseURI));
  // Each server receives one storage handshake. Never enqueue a second
  // Keychain read for a worker that is not being started.
  void secretKey().then(key => w.postMessage({ t: 'secret-key', key }));
  return {
    post: (m, transfer = []) => w.postMessage(m, transfer),
    listen: (onMessage, onError) => { w.onmessage = (e) => onMessage(e.data); w.onerror = (e) => onError(e.message); },
  };
}

interface NativeServer {
  serverStatus(): Promise<{ ready: boolean; booted: boolean }>;
  serverAbandon(): Promise<void>;
  serverImportReset(): Promise<void>;
  serverImport(o: { path: string; offset: number; data: string }): Promise<void>;
  serverImportDone(): Promise<void>;
  serverStart(): Promise<void>;
  serverSend(o: { message: unknown }): Promise<void>;
  addListener(ev: 'server', fn: (m: unknown) => void): Promise<PluginListenerHandle>;
}
const Native = registerPlugin<NativeServer>('MoraAudio');

// Capacitor messages are JSON: binary parts travel as {"$b64": …} (NativeServerPlugin.swift).
const b64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
async function encode(root: unknown): Promise<unknown> {
  const leaf = async (v: unknown): Promise<{ done: true; value: unknown } | { done: false }> => {
    if (v instanceof ArrayBuffer) return { done: true, value: { $b64: b64(new Uint8Array(v)) } };
    if (ArrayBuffer.isView(v)) return { done: true, value: { $b64: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } };
    if (v instanceof Blob) return { done: true, value: { $b64: b64(new Uint8Array(await v.arrayBuffer())) } };
    if (!v || typeof v !== 'object') return { done: true, value: v };
    return { done: false };
  };
  const first = await leaf(root);
  if (first.done) return first.value;
  const result: unknown = Array.isArray(root) ? [] : {};
  const stack: Array<{ src: unknown; dst: Record<string, unknown> | unknown[] }> = [{ src: root, dst: result as Record<string, unknown> | unknown[] }];
  while (stack.length) {
    const { src, dst } = stack.pop()!;
    if (Array.isArray(src)) {
      const out = dst as unknown[];
      for (let i = 0; i < src.length; i++) {
        const res = await leaf(src[i]);
        if (res.done) out[i] = res.value;
        else { const child: unknown = Array.isArray(src[i]) ? [] : {}; out[i] = child; stack.push({ src: src[i], dst: child as Record<string, unknown> | unknown[] }); }
      }
    } else {
      const out = dst as Record<string, unknown>;
      for (const [k, x] of Object.entries(src as Record<string, unknown>)) {
        const res = await leaf(x);
        if (res.done) out[k] = res.value;
        else { const child: unknown = Array.isArray(x) ? [] : {}; out[k] = child; stack.push({ src: x, dst: child as Record<string, unknown> | unknown[] }); }
      }
    }
  }
  return result;
}
function decode(root: unknown): unknown {
  const leaf = (v: unknown): { done: true; value: unknown } | { done: false } => {
    if (!v || typeof v !== 'object') return { done: true, value: v };
    if (!Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.$b64 === 'string' && Object.keys(o).length === 1) {
        const s = atob(o.$b64);
        const out = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return { done: true, value: out.buffer };
      }
    }
    return { done: false };
  };
  const first = leaf(root);
  if (first.done) return first.value;
  const result: unknown = Array.isArray(root) ? [] : {};
  const stack: Array<{ src: unknown; dst: Record<string, unknown> | unknown[] }> = [{ src: root, dst: result as Record<string, unknown> | unknown[] }];
  while (stack.length) {
    const { src, dst } = stack.pop()!;
    if (Array.isArray(src)) {
      const out = dst as unknown[];
      for (let i = 0; i < src.length; i++) {
        const res = leaf(src[i]);
        if (res.done) out[i] = res.value;
        else { const child: unknown = Array.isArray(src[i]) ? [] : {}; out[i] = child; stack.push({ src: src[i], dst: child as Record<string, unknown> | unknown[] }); }
      }
    } else {
      const out = dst as Record<string, unknown>;
      for (const [k, x] of Object.entries(src as Record<string, unknown>)) {
        const res = leaf(x);
        if (res.done) out[k] = res.value;
        else { const child: unknown = Array.isArray(x) ? [] : {}; out[k] = child; stack.push({ src: x, dst: child as Record<string, unknown> | unknown[] }); }
      }
    }
  }
  return result;
}

/**
 * The app-process server, after moving the library out of OPFS on first use. null sends the page back to
 * the worker, which is safe only while OPFS is still the current library: when the move failed, or when
 * the moved copy's server has never reached `ready` (so it has served nothing). After a first `ready`
 * OPFS is stale and a failing server is shown as an error instead.
 */
export async function nativePort(progress: (text: string | null) => void): Promise<ServerPort | null> {
  const status = await Native.serverStatus();
  if (!status.ready) {
    if (status.booted) throw new Error('Не удалось подтвердить состояние медиатеки. Перезапустите приложение.');
    try { await importFromOpfs(progress); }
    catch {
      // A competing page might have already handed this library to Swift.
      // Never fall back to the previous copy after such a handoff.
      const current = await Native.serverStatus();
      if (current.ready || current.booted) throw new Error('Состояние медиатеки изменилось. Перезапустите приложение.');
      console.warn('[server] перенос медиатеки не удался, остаётся WebView');
      await Native.serverImportReset().catch(() => {}); // give the partial copy's space back
      return null;
    }
  }
  const early: FromWorker[] = [];
  // until the page listens, messages wait (the server may answer before listen() is called)
  let onMessage: (m: FromWorker) => void = (m) => early.push(m);
  let failure: string | null = null;
  let onError: (text: string) => void = (text) => { failure = text; };
  let settle!: (outcome: 'ready' | 'failed') => void;
  const first = new Promise<'ready' | 'failed'>((r) => (settle = r));
  const listener = await Native.addListener('server', (m) => {
    const msg = decode(m) as FromWorker;
    if (msg.t === 'boot-error') { settle('failed'); onError(msg.error); return; }
    if (msg.t === 'ready') settle('ready');
    onMessage(msg);
  });
  let connected = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Native.serverStart();
    // The server opens the library only after this key.
    await Native.serverSend({ message: { t: 'secret-key', key: await secretKey() } });
    const outcome = await Promise.race([first, new Promise<'timeout'>(resolve => {
      deadline = setTimeout(() => resolve('timeout'), 60_000);
    })]);
    if (outcome !== 'ready') {
      if (status.booted) {
        throw new Error(outcome === 'timeout'
          ? 'Медиатека не ответила за 60 секунд. Перезапустите приложение.'
          : 'Не удалось открыть медиатеку в приложении. Повторите запуск.');
      }
      // Swift owns the final decision. A late ready may have committed the
      // new copy since serverStatus was read. A refusal must stop fallback.
      try { await Native.serverAbandon(); }
      catch { throw new Error('Не удалось подтвердить откат переноса. Перезапустите приложение.'); }
      return null;
    }
    connected = true;
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    if (!connected) await listener.remove().catch(() => {});
  }
  // Bodies may need an async read (Blob); a chain keeps messages in the order they were posted.
  let chain = Promise.resolve();
  return {
    post: (m) => { chain = chain.then(async () => Native.serverSend({ message: await encode(m) })).catch((e) => console.warn('[server]', e)); },
    listen: (m, e) => {
      onMessage = m; onError = e;
      for (const x of early.splice(0)) m(x);
      if (failure) e(failure);
    },
  };
}

const CHUNK = 4 << 20;
/**
 * Copies the worker's files from OPFS to the app (once). The decoded-PCM caches are left behind; the
 * originals stay in OPFS. Anything that fails leaves the app on the worker, with nothing changed.
 */
async function importFromOpfs(progress: (text: string | null) => void): Promise<void> {
  await Native.serverImportReset();
  let root: FileSystemDirectoryHandle | null = null;
  const storage = await navigator.storage.getDirectory();
  try { root = await storage.getDirectoryHandle('mora'); }
  catch (error) {
    // Only absence of this directory denotes a first installation.
    if ((error as Error)?.name !== 'NotFoundError') throw error;
  }
  const files: { path: string; file: File }[] = [];
  const walk = async (dir: FileSystemDirectoryHandle, at: string): Promise<void> => {
    for await (const [name, h] of (dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
      const path = `${at}/${name}`;
      // decoded PCM is found by scanning its folder (server pcmCache.ts) and the session cache is wiped at start: neither is library data
      if (h.kind === 'directory') { if (path !== '/data/cache/pcm' && path !== '/data/session-cache') await walk(h as FileSystemDirectoryHandle, path); }
      else files.push({ path, file: await (h as FileSystemFileHandle).getFile() });
    }
  };
  if (root) await walk(root, '');
  // A save interrupted between write and rename (worker/shims/sqlite.ts) leaves only the temp image.
  const db = '/data/automix.sqlite';
  const saving = files.find((f) => f.path === `${db}.saving`);
  if (saving && !files.some((f) => f.path === db)) saving.path = db;
  const copy = files.filter((f) => !f.path.endsWith('.saving'));
  const total = copy.reduce((n, f) => n + f.file.size, 0);
  let done = 0;
  try {
    for (const { path, file } of copy) {
      for (let offset = 0; offset < file.size || offset === 0; offset += CHUNK) {
        const part = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
        await Native.serverImport({ path, offset, data: b64(part) });
        done += part.byteLength;
        if (total > CHUNK) progress(`Переносим медиатеку в приложение… ${Math.floor((done / total) * 100)}%`);
        if (!file.size) break;
      }
    }
    await Native.serverImportDone();
  } finally { progress(null); }
}
