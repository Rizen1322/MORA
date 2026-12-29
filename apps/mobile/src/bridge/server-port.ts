import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { FromWorker, ToWorker } from '../shared/protocol.ts';
import { completeSqliteImage } from '../shared/sqlite-image.ts';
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
    if (status.booted) throw new Error('Не удалось подтвердить состояние перенесённой медиатеки');
    try { await importFromOpfs(progress); }
    catch (e) {
      console.warn('[server] перенос медиатеки не удался, остаётся WebView', e);
      await Native.serverImportReset().catch(() => {}); // give the partial copy's space back
      return null;
    }
  }
  const early: FromWorker[] = [];
  // until the page listens, messages wait (the server may answer before listen() is called)
  let onMessage: (m: FromWorker) => void = (m) => early.push(m);
  let failure: string | null = null;
  let onError: (text: string) => void = (text) => { failure = text; };
  let settle!: (outcome: string) => void;
  const first = new Promise<string>((r) => (settle = r));
  const listener = await Native.addListener('server', (m) => {
    const msg = decode(m) as FromWorker;
    if (msg.t === 'boot-error') { settle(msg.error); onError(msg.error); return; }
    if (msg.t === 'ready') settle('ready');
    onMessage(msg);
  });
  let outcome: string;
  const timeoutMessage = 'нет ответа за 60 с';
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>(resolve => {
    timer = setTimeout(() => { expired = true; resolve(timeoutMessage); }, 60_000);
  });
  const start = async () => {
    await Native.serverStart();
    if (expired) return timeoutMessage;
    // The server opens the library only after this key; the page's copy waits until a port is chosen.
    const key = await secretKey();
    if (expired) return timeoutMessage;
    await Native.serverSend({ message: { t: 'secret-key', key } });
    return first;
  };
  try {
    outcome = await Promise.race([start(), timeout]);
  } catch (error) {
    await listener.remove();
    throw error;
  } finally { clearTimeout(timer); }
  if (outcome !== 'ready') {
    await listener.remove();
    if (status.booted) throw new Error(outcome);
    // A late ready may have made this copy authoritative since serverStatus.
    await Native.serverAbandon();
    console.warn('[server] сервер приложения не запустился, остаётся WebView:', outcome);
    return null;
  }
  // Bodies may need an async read (Blob); a chain keeps messages in the order they were posted.
  let chain = Promise.resolve();
  return {
    post: (m) => {
      chain = chain.then(async () => Native.serverSend({ message: await encode(m) })).catch(e => {
        if (m.t === 'req') onMessage({ t: 'fail', id: m.id, error: String(e?.message ?? e) });
        else console.warn('[server]', e);
      });
    },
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
  catch (error) { if ((error as Error).name !== 'NotFoundError') throw error; }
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
  // Only a complete image can be migrated. The worker can recover interrupted saves.
  const db = '/data/automix.sqlite';
  const image = files.find((f) => f.path === db) ?? files.find((f) => f.path === `${db}.saving`);
  if (image) {
    const header = new Uint8Array(await image.file.slice(0, 100).arrayBuffer());
    if (!completeSqliteImage(header, image.file.size)) throw new Error('Необходимо восстановить медиатеку перед переносом');
    image.path = db;
  }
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
