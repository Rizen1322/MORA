import fsp from 'node:fs/promises';
import path from 'node:path';
import { networkFetch } from '../rust-network.ts';

export type UncensoredOrigin = 'fck' | 'fk';

export interface UncensoredCandidate {
  url: string;
  origin: UncensoredOrigin;
}

export interface UncensoredStatus {
  enabled: boolean;
  ready: boolean;
  loading: boolean;
  entries: number;
  counts: { own: number; fck: number; fk: number };
  fetchedAt: number | null;
  error: string | null;
}

interface Snapshot {
  at: number;
  entries: Map<string, UncensoredCandidate[]>;
  counts: { own: number; fck: number; fk: number };
}

interface Options {
  dataDir: string;
  enabled: () => boolean;
  now?: () => number;
  cacheTtlMs?: number;
  fetchText?: (url: string, signal: AbortSignal) => Promise<string>;
  head?: (url: string, signal: AbortSignal) => Promise<boolean>;
}

const CACHE_VERSION = 3;
const CACHE_FILE = 'uncensored-catalog-v3.json';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 10 * 60 * 1000;
const PROBE_TTL_MS = 10 * 60 * 1000;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_BYTES = 128 * 1024 * 1024;

const FCK_PATH = '/Hazzz895/FckCensorData/refs/heads/main/tracks/';
const FK_PATH = /^\/fcensor-data\/FkCensorData_\d{2}\/refs\/heads\/main\/tracks\/(\d{1,24})(?:\.mp3)?$/;
const FK_TEMPLATE = /^raw\.githubusercontent\.com\/fcensor-data\/FkCensorData_\d{2}\/refs\/heads\/main\/tracks\/%%$/;
const FK_INDEX = 'https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json';
const FCK_INDEX = 'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/list_v2.json';

export function validateUncensoredMediaUrl(value: string, expectedId?: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Некорректный адрес восстановленного аудио'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('Некорректный адрес восстановленного аудио');
  }
  if (url.hostname !== 'raw.githubusercontent.com') throw new Error('Неподдерживаемый источник восстановленного аудио');
  if (url.pathname.includes('..') || url.search || url.hash) throw new Error('Некорректный адрес восстановленного аудио');
  const id = url.pathname.startsWith(FCK_PATH)
    ? /^(\d{1,24})(?:\.mp3)?$/.exec(url.pathname.slice(FCK_PATH.length))?.[1] : FK_PATH.exec(url.pathname)?.[1];
  if (!id) throw new Error('Неподдерживаемый источник восстановленного аудио');
  if (expectedId !== undefined && id !== expectedId) throw new Error('Адрес аудио не совпадает с треком');
  return url;
}

function numericId(value: unknown): string | null {
  const id = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : null;
  return id && /^\d{1,24}$/.test(id) ? id : null;
}

/** Adds a candidate only when the URL is in the selected repository. */
function add(entries: Map<string, UncensoredCandidate[]>, id: string, url: string, origin: UncensoredOrigin): void {
  try {
    const checked = validateUncensoredMediaUrl(url, id);
    if (checked.pathname.startsWith(FCK_PATH) !== (origin === 'fck')) return;
  } catch { return; }
  const list = entries.get(id) ?? [];
  if (list.some((item) => item.origin === origin)) return;
  list.push({ url, origin });
  entries.set(id, list);
}

function snapshotOf(at: number, entries: Snapshot['entries']): Snapshot {
  const counts = { own: 0, fck: 0, fk: 0 };
  for (const list of entries.values()) for (const item of list) counts[item.origin]++;
  return { at, entries, counts };
}

export class YandexUncensored {
  private snapshot: Snapshot | null = null;
  private loading: Promise<Snapshot> | null = null;
  private error: string | null = null;
  private failed = new Map<string, number>();
  private probed = new Map<string, { ok: boolean; at: number }>();
  private readonly cacheFile: string;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly fetchText: (url: string, signal: AbortSignal) => Promise<string>;
  private readonly head: (url: string, signal: AbortSignal) => Promise<boolean>;

  constructor(private readonly options: Options) {
    this.cacheFile = path.join(options.dataDir, 'remote', 'yandex', CACHE_FILE);
    this.now = options.now ?? Date.now;
    this.cacheTtlMs = options.cacheTtlMs ?? CACHE_TTL_MS;
    this.fetchText = options.fetchText ?? ((url, signal) => this.readText(url, signal));
    this.head = options.head ?? ((url, signal) => this.headRequest(url, signal));
  }

  status(): UncensoredStatus {
    return {
      enabled: this.options.enabled(),
      ready: this.snapshot !== null,
      loading: this.loading !== null,
      entries: this.snapshot?.entries.size ?? 0,
      counts: this.snapshot?.counts ?? { own: 0, fck: 0, fk: 0 },
      fetchedAt: this.snapshot?.at ?? null,
      error: this.error,
    };
  }

  /** Starts loading in the background; a disabled toggle never touches the network. */
  warm(): void {
    if (!this.options.enabled() || this.snapshot) return;
    void this.beginLoad().catch(() => {});
  }

  reset(): void {
    this.snapshot = null;
    this.error = null;
    this.failed.clear();
    this.probed.clear();
  }

  /** Candidate URLs for a Yandex base track ID, in playback priority order. */
  async candidates(id: string, signal?: AbortSignal, origin?: UncensoredOrigin): Promise<string[]> {
    if (!this.options.enabled() || !/^\d{1,24}$/.test(id)) return [];
    let snapshot = await this.load(signal).catch(() => null);
    // A miss in an expired snapshot should see the already running refresh.
    if (snapshot && !snapshot.entries.has(id) && this.loading && this.now() - snapshot.at >= this.cacheTtlMs) {
      snapshot = await this.waitFor(this.loading, signal).catch(() => snapshot);
    }
    if (!snapshot || !this.options.enabled() || signal?.aborted) return [];
    const current = this.now();
    return (snapshot.entries.get(id) ?? [])
      .filter((item) => (!origin || item.origin === origin) && (this.failed.get(item.url) ?? 0) <= current)
      .map((item) => item.url);
  }

  /** Hand the native loader the first reachable recording in catalog order. */
  async nativeCandidates(id: string, signal?: AbortSignal): Promise<string[]> {
    for (const url of await this.candidates(id, signal)) {
      if (!this.options.enabled() || signal?.aborted) break;
      const cached = this.probed.get(url);
      const ok = cached && this.now() - cached.at < PROBE_TTL_MS ? cached.ok : await this.reachable(url, signal);
      if (ok && this.options.enabled() && !signal?.aborted && (this.failed.get(url) ?? 0) <= this.now()) return [url];
    }
    return [];
  }

  failedUrl(url: string): void {
    this.probed.delete(url);
    this.failed.set(url, this.now() + FAILURE_TTL_MS);
  }

  succeeded(url: string): void {
    this.failed.delete(url);
    this.probed.set(url, { ok: true, at: this.now() });
  }

  private beginLoad(): Promise<Snapshot> {
    if (!this.loading) this.loading = this.loadOnce().finally(() => { this.loading = null; });
    return this.loading;
  }

  private async load(signal?: AbortSignal): Promise<Snapshot> {
    if (this.snapshot) {
      // Keep a long-running app fresh without delaying any lookup.
      if (this.now() - this.snapshot.at >= this.cacheTtlMs && !this.loading) void this.beginLoad().catch(() => {});
      return this.snapshot;
    }
    return this.waitFor(this.beginLoad(), signal);
  }

  private waitFor(pending: Promise<Snapshot>, signal?: AbortSignal): Promise<Snapshot> {
    if (!signal) return pending;
    if (signal.aborted) throw new Error('Отменено');
    return new Promise<Snapshot>((resolve, reject) => {
      const onAbort = () => reject(new Error('Отменено'));
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  private async loadOnce(): Promise<Snapshot> {
    const disk = await this.readCache();
    const current = this.now();
    if (disk && current - disk.at < this.cacheTtlMs) {
      this.snapshot = disk;
      this.error = null;
      return disk;
    }
    try {
      const fresh = await this.fetchSnapshot(current, this.snapshot ?? disk);
      this.snapshot = fresh;
      this.error = null;
      await this.writeCache(fresh);
      return fresh;
    } catch (error) {
      this.error = error instanceof Error ? error.message.slice(0, 200) : 'Каталог недоступен';
      if (disk) {
        // A stale but structurally valid snapshot is better than losing the feature.
        this.snapshot = disk;
        return disk;
      }
      throw error;
    }
  }

  private async fetchSnapshot(at: number, previous: Snapshot | null): Promise<Snapshot> {
    const origins = ['fck', 'fk'] as const;
    const results = await Promise.allSettled(origins.map(origin => this.fetchCatalog(origin)));
    if (results[0].status === 'rejected' && results[1].status === 'rejected') throw results[0].reason;
    const entries: Snapshot['entries'] = new Map();
    for (const [index, result] of results.entries()) {
      const origin = origins[index];
      const source = result.status === 'fulfilled' ? result.value : previous?.entries;
      if (!source) continue;
      for (const [id, list] of source) {
        for (const item of list) if (item.origin === origin) add(entries, id, item.url, item.origin);
      }
    }
    // Retry a missing catalog soon without dropping the other catalog or its cached matches.
    const partial = results.some(result => result.status === 'rejected');
    return snapshotOf(partial ? at - Math.max(0, this.cacheTtlMs - FAILURE_TTL_MS) : at, entries);
  }

  private async fetchCatalog(origin: UncensoredOrigin): Promise<Snapshot['entries']> {
    const text = await this.fetchText(origin === 'fck' ? FCK_INDEX : FK_INDEX, AbortSignal.timeout(8000));
    const body = JSON.parse(text) as { sources?: unknown };
    const sources = body?.sources;
    if (!Array.isArray(sources)) throw new Error('Некорректный каталог восстановленных треков');
    const entries = new Map<string, UncensoredCandidate[]>();
    for (const source of sources) {
      if (!source || typeof source !== 'object') continue;
      const storages = (source as { tracksStorages?: unknown }).tracksStorages;
      if (!Array.isArray(storages)) continue;
      for (const storage of storages) {
        if (!storage || typeof storage !== 'object') continue;
        const template = (storage as { urlTemplate?: unknown }).urlTemplate;
        const ids = (storage as { trackIds?: unknown }).trackIds;
        if (typeof template !== 'string' || !Array.isArray(ids)) continue;
        if (origin === 'fck' ? template !== 'raw.githubusercontent.com' + FCK_PATH + '%%' : !FK_TEMPLATE.test(template)) continue;
        const base = 'https://' + template.slice(0, -2);
        for (const item of ids) {
          const raw = item && typeof item === 'object' ? (item as { id?: unknown }).id : item;
          const id = numericId(raw);
          if (!id) continue;
          add(entries, id, base + id, origin);
        }
      }
    }
    if (!entries.size) throw new Error('Пустой каталог восстановленных треков');
    return entries;
  }

  private async reachable(url: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const ok = await this.head(url, signal
        ? AbortSignal.any([signal, AbortSignal.timeout(2500)])
        : AbortSignal.timeout(2500));
      // HEAD can fail transiently (429, 5xx). Only a confirmed good response is reusable.
      if (ok && !signal?.aborted) this.probed.set(url, { ok, at: this.now() });
      return ok;
    } catch {
      // A timeout or a cancelled handoff must not mark a working file as dead.
      return false;
    }
  }

  private async headRequest(url: string, signal: AbortSignal): Promise<boolean> {
    const checked = validateUncensoredMediaUrl(url);
    const response = await networkFetch(checked, { method: 'HEAD', redirect: 'error', signal });
    const length = Number(response.headers.get('content-length') ?? 0);
    await response.body?.cancel().catch(() => {});
    return response.ok && (!Number.isFinite(length) || length === 0 || (length > 1024 && length <= MAX_AUDIO_BYTES));
  }

  private async readText(url: string, signal: AbortSignal): Promise<string> {
    if (!/^https:\/\/raw\.githubusercontent\.com\//.test(url)) throw new Error('Некорректный адрес каталога');
    const response = await networkFetch(url, { redirect: 'error', signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Каталог восстановленных треков недоступен (HTTP ${response.status})`);
    }
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > MAX_CATALOG_BYTES) throw new Error('Каталог восстановленных треков слишком большой');
        parts.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return Buffer.concat(parts.map((part) => Buffer.from(part))).toString('utf8');
  }

  private async readCache(): Promise<Snapshot | null> {
    try {
      const text = await fsp.readFile(this.cacheFile, 'utf8');
      if (text.length > MAX_CATALOG_BYTES) return null;
      const body = JSON.parse(text) as { v?: unknown; at?: unknown; entries?: unknown; counts?: unknown };
      if (body.v !== CACHE_VERSION || typeof body.at !== 'number' || !Array.isArray(body.entries)) return null;
      const entries = new Map<string, UncensoredCandidate[]>();
      for (const row of body.entries) {
        if (!Array.isArray(row) || row.length !== 2) continue;
        const id = numericId(row[0]);
        if (!id || !Array.isArray(row[1])) continue;
        for (const item of row[1]) {
          if (!item || typeof item !== 'object') continue;
          const candidate = item as { url?: unknown; origin?: unknown };
          if (typeof candidate.url !== 'string') continue;
          if (candidate.origin === 'fck' || candidate.origin === 'fk') add(entries, id, candidate.url, candidate.origin);
        }
      }
      return snapshotOf(body.at, entries);
    } catch { return null; }
  }

  private async writeCache(snapshot: Snapshot): Promise<void> {
    try {
      await fsp.mkdir(path.dirname(this.cacheFile), { recursive: true });
      const temp = `${this.cacheFile}.${Math.random().toString(16).slice(2)}.tmp`;
      const body = JSON.stringify({
        v: CACHE_VERSION,
        at: snapshot.at,
        counts: snapshot.counts,
        entries: [...snapshot.entries].map(([id, list]) => [id, list]),
      });
      await fsp.writeFile(temp, body);
      await fsp.rm(this.cacheFile, { force: true });
      await fsp.rename(temp, this.cacheFile);
    } catch { /* cache is an optimization; the next start refetches */ }
  }
}
