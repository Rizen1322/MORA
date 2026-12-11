import fsp from 'node:fs/promises';
import path from 'node:path';
import { networkFetch } from '../rust-network.ts';

/**
 * Restored-audio catalog for Yandex Music.
 *
 * The official catalog sometimes returns previews or refuses a recording. The
 * UnCensored project publishes an index and a small set of mirrors with the
 * same Yandex track ID. This resolver only builds candidate URLs; it never
 * trusts metadata from the catalog and never downloads anything by itself.
 *
 * Priority is explicit and fixed: the project's own verified catalog first,
 * then its two external fallback catalogs. A candidate is downloaded by
 * YandexAudio, probed and duration-checked before it can replace the normal
 * stream. Any failure silently returns to the normal provider path.
 */
export type UncensoredOrigin = 'own' | 'fck' | 'fk';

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
  urls?: { own: string; fck: string; fk: string };
  fetchText?: (url: string, signal: AbortSignal) => Promise<string>;
  head?: (url: string, signal: AbortSignal) => Promise<boolean>;
}

const CACHE_VERSION = 1;
const CACHE_FILE = 'uncensored-catalog-v1.json';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 10 * 60 * 1000;
const PROBE_TTL_MS = 10 * 60 * 1000;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_BYTES = 128 * 1024 * 1024;

const OWN_PATH = '/Iakovyt/Yandex-Music-UnCensored-Data/refs/heads/main/tracks/';
const FCK_PATH = '/Hazzz895/FckCensorData/refs/heads/main/tracks/';
const FK_PATH = /^\/fcensor-data\/FkCensorData_\d{2}\/refs\/heads\/main\/tracks\/(\d{1,24})(?:\.mp3)?$/;
const OWN_BASE = `https://raw.githubusercontent.com${OWN_PATH}`;
const FCK_BASE = `https://raw.githubusercontent.com${FCK_PATH}`;

const DEFAULT_URLS = {
  own: 'https://raw.githubusercontent.com/Iakovyt/Yandex-Music-UnCensored-Data/refs/heads/main/catalog.json',
  fck: 'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/list_v2.json',
  fk: 'https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json',
};

/** A catalog may only point at the three audited repositories. */
export function validateUncensoredMediaUrl(value: string, expectedId?: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Некорректный адрес восстановленного аудио'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('Некорректный адрес восстановленного аудио');
  }
  if (url.hostname !== 'raw.githubusercontent.com') throw new Error('Неподдерживаемый источник восстановленного аудио');
  if (url.pathname.includes('..') || url.search || url.hash) throw new Error('Некорректный адрес восстановленного аудио');
  let id: string | null = null;
  if (url.pathname.startsWith(OWN_PATH) || url.pathname.startsWith(FCK_PATH)) {
    const prefix = url.pathname.startsWith(OWN_PATH) ? OWN_PATH : FCK_PATH;
    const name = url.pathname.slice(prefix.length);
    if (/^\d{1,24}(?:\.mp3)?$/.test(name)) id = name.replace(/\.mp3$/, '');
  } else {
    id = FK_PATH.exec(url.pathname)?.[1] ?? null;
  }
  if (!id) throw new Error('Неподдерживаемый источник восстановленного аудио');
  if (expectedId !== undefined && id !== expectedId) throw new Error('Адрес аудио не совпадает с треком');
  return url;
}

function mediaUrl(template: string, id: string): string | null {
  if (typeof template !== 'string' || !template.endsWith('/%%')) return null;
  const origin: UncensoredOrigin | null = template.startsWith(OWN_BASE.slice(8))
    ? 'own' : template.startsWith(FCK_BASE.slice(8))
      ? 'fck' : /^raw\.githubusercontent\.com\/fcensor-data\/FkCensorData_\d{2}\/refs\/heads\/main\/tracks\/%%$/.test(template)
        ? 'fk' : null;
  if (!origin) return null;
  try { return validateUncensoredMediaUrl(`https://${template.slice(0, -2)}${id}`, id).href; } catch { return null; }
}

function numericId(value: unknown): string | null {
  const id = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : null;
  return id && /^\d{1,24}$/.test(id) ? id : null;
}

/** Adds a candidate only when the URL is one of the audited repositories. */
function add(entries: Map<string, UncensoredCandidate[]>, id: string, url: string, origin: UncensoredOrigin): void {
  try { validateUncensoredMediaUrl(url, id); } catch { return; }
  const list = entries.get(id) ?? [];
  if (list.some((item) => item.url === url)) return;
  if (list.length < 4) list.push({ url, origin });
  entries.set(id, list);
}

export class YandexUncensored {
  private snapshot: Snapshot | null = null;
  private loading: Promise<Snapshot> | null = null;
  private error: string | null = null;
  private failed = new Map<string, number>();
  private probed = new Map<string, { ok: boolean; at: number }>();
  private readonly cacheFile: string;
  private readonly urls: { own: string; fck: string; fk: string };
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly fetchText: (url: string, signal: AbortSignal) => Promise<string>;
  private readonly head: (url: string, signal: AbortSignal) => Promise<boolean>;

  constructor(private readonly options: Options) {
    this.cacheFile = path.join(options.dataDir, 'remote', 'yandex', CACHE_FILE);
    this.urls = options.urls ?? DEFAULT_URLS;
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
    const snapshot = await this.load(signal).catch(() => null);
    if (!snapshot) return [];
    const current = this.now();
    return (snapshot.entries.get(id) ?? [])
      .filter((item) => (!origin || item.origin === origin) && (this.failed.get(item.url) ?? 0) <= current)
      .map((item) => item.url);
  }

  /**
   * The first candidate is verified by HEAD for the phone's progressive and
   * background loader where a mid-stream fallback is not safe. The remaining
   * URLs are kept as unchecked fallbacks for the in-app loader.
   */
  async nativeCandidates(id: string, signal?: AbortSignal): Promise<string[]> {
    const urls = await this.candidates(id, signal);
    for (let index = 0; index < urls.length; index++) {
      const url = urls[index];
      const cached = this.probed.get(url);
      const ok = cached && this.now() - cached.at < PROBE_TTL_MS ? cached.ok : await this.reachable(url, signal);
      if (ok) return [url, ...urls.slice(index + 1)];
      if (signal?.aborted) break;
    }
    return [];
  }

  failedUrl(url: string): void {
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
    const pending = this.beginLoad();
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
      const fresh = await this.fetchSnapshot(current);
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

  private async fetchSnapshot(at: number): Promise<Snapshot> {
    const [own, fck, fk] = await Promise.allSettled([
      this.fetchText(this.urls.own, AbortSignal.timeout(8000)),
      this.fetchText(this.urls.fck, AbortSignal.timeout(8000)),
      this.fetchText(this.urls.fk, AbortSignal.timeout(8000)),
    ]);
    if (own.status === 'rejected' && fck.status === 'rejected' && fk.status === 'rejected') {
      throw own.reason instanceof Error ? own.reason : new Error('Каталог восстановленных треков недоступен');
    }
    return this.parse([
      own.status === 'fulfilled' ? ['own', own.value] as const : null,
      fck.status === 'fulfilled' ? ['fck', fck.value] as const : null,
      fk.status === 'fulfilled' ? ['fk', fk.value] as const : null,
    ].filter((item): item is readonly ['own' | 'fck' | 'fk', string] => item !== null), at);
  }

  private parse(documents: readonly (readonly ['own' | 'fck' | 'fk', string])[], at: number): Snapshot {
    const entries = new Map<string, UncensoredCandidate[]>();
    const counts = { own: 0, fck: 0, fk: 0 };
    for (const [origin, text] of documents) {
      let body: unknown;
      try { body = JSON.parse(text); } catch { continue; }
      if (!body || typeof body !== 'object') continue;
      if (origin === 'own') {
        const tracks = (body as { tracks?: unknown }).tracks;
        if (!Array.isArray(tracks)) continue;
        const seen = new Set<string>();
        for (const row of tracks) {
          if (!row || typeof row !== 'object') continue;
          const record = row as Record<string, unknown>;
          if (record.status !== 'verified') continue;
          const id = numericId(record.id);
          const url = typeof record.url === 'string' ? record.url : '';
          if (!id || !url) continue;
          const before = entries.get(id)?.length ?? 0;
          add(entries, id, url, 'own');
          if ((entries.get(id)?.length ?? 0) > before) seen.add(id);
        }
        counts.own += seen.size;
        continue;
      }
      const sources = (body as { sources?: unknown }).sources;
      if (!Array.isArray(sources)) continue;
      const seen = new Set<string>();
      for (const source of sources) {
        if (!source || typeof source !== 'object') continue;
        const storages = (source as { tracksStorages?: unknown }).tracksStorages;
        if (!Array.isArray(storages)) continue;
        for (const storage of storages) {
          if (!storage || typeof storage !== 'object') continue;
          const template = (storage as { urlTemplate?: unknown }).urlTemplate;
          const ids = (storage as { trackIds?: unknown }).trackIds;
          if (typeof template !== 'string' || !Array.isArray(ids)) continue;
          for (const item of ids) {
            const raw = item && typeof item === 'object' ? (item as { id?: unknown }).id : item;
            const id = numericId(raw);
            if (!id) continue;
            const url = mediaUrl(template, id);
            if (!url) continue;
            const before = entries.get(id)?.length ?? 0;
            add(entries, id, url, origin);
            if ((entries.get(id)?.length ?? 0) > before) seen.add(id);
          }
        }
      }
      counts[origin] += seen.size;
    }
    return { at, entries, counts };
  }

  private async reachable(url: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const ok = await this.head(url, signal
        ? AbortSignal.any([signal, AbortSignal.timeout(2500)])
        : AbortSignal.timeout(2500));
      this.probed.set(url, { ok, at: this.now() });
      return ok;
    } catch {
      // A timeout or a cancelled handoff must not mark a working file as dead.
      return false;
    }
  }

  private async headRequest(url: string, signal: AbortSignal): Promise<boolean> {
    const checked = validateUncensoredMediaUrl(url);
    const response = await networkFetch(checked, { method: 'HEAD', redirect: 'follow', signal });
    const length = Number(response.headers.get('content-length') ?? 0);
    await response.body?.cancel().catch(() => {});
    return response.ok && (!Number.isFinite(length) || length === 0 || (length > 1024 && length <= MAX_AUDIO_BYTES));
  }

  private async readText(url: string, signal: AbortSignal): Promise<string> {
    if (!/^https:\/\/raw\.githubusercontent\.com\//.test(url)) throw new Error('Некорректный адрес каталога');
    const response = await networkFetch(url, { redirect: 'follow', signal });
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
          const origin = candidate.origin === 'own' || candidate.origin === 'fck' || candidate.origin === 'fk' ? candidate.origin : null;
          if (!origin) continue;
          add(entries, id, candidate.url, origin);
        }
      }
      const counts = body.counts && typeof body.counts === 'object'
        ? body.counts as { own?: unknown; fck?: unknown; fk?: unknown } : {};
      return {
        at: body.at,
        entries,
        counts: {
          own: typeof counts.own === 'number' ? counts.own : 0,
          fck: typeof counts.fck === 'number' ? counts.fck : 0,
          fk: typeof counts.fk === 'number' ? counts.fk : 0,
        },
      };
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
