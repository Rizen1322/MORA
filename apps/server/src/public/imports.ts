import crypto from 'node:crypto';
import { kvGet, kvSet, q, tx, type Db } from '../db.ts';
import type { EventHub } from '../events.ts';
import type { Library } from '../library.ts';
import { fetchCollection, parseCollectionFile, type Collection, type CollectionItem } from './collections.ts';
import { matchConfidence, normalize, versionLabels } from './match.ts';
import { canonicalUrl, type PublicMusic, type PublicTrack } from './provider.ts';
import type { YtDlp } from './ytdlp.ts';

/**
 * Collection import: metadata first, then a match per item, then a preview
 * report, and only after the listener confirms, a playlist. Order and repeats
 * are kept; uncertain and missing items stay visible with their position so
 * they can be resolved by hand. Jobs survive restarts; creating twice updates
 * the same playlist instead of making copies.
 */

export interface Candidate { provider: 'youtube' | 'soundcloud'; externalId: string; title: string; artist: string; duration: number; coverUrl: string | null; labels: { tag: string; origin: 'source' | 'title' }[] }
export interface ImportRow extends CollectionItem {
  status: 'pending' | 'matched' | 'uncertain' | 'missing';
  confidence: number;
  /** "source" = the collection pointed at the recording; "user" = picked by hand. */
  how?: 'auto' | 'source' | 'user';
  candidate?: Candidate;
  trackId?: string | null;
  /** playlist_tracks.id of this row's entry; survives manual reordering. */
  entryId?: number;
}
export interface ImportJob {
  id: string;
  key: string;
  name: string;
  source: Collection['source'] | 'yandex';
  cover: string | null;
  total: number | null;
  complete: boolean;
  note?: string;
  state: 'matching' | 'ready' | 'creating' | 'done' | 'failed';
  error: string | null;
  rows: ImportRow[];
  playlistId: string | null;
  createdAt: number;
}

const MATCHED = 0.8;
const UNCERTAIN = 0.55;
const KEEP_JOBS = 20;

interface YandexSource {
  owner?: string;
  kind: string;
  keepUnavailable: boolean;
  entryIds: number[];
}
interface StoredPlaylistEntry {
  entryId: number;
  trackId: string;
  title: string;
  artist: string;
  provider: string;
}
interface YandexPlaylistPreview {
  id: string;
  added: { title: string; artist: string; position: number }[];
  removed: { title: string; artist: string; position: number }[];
  moved: { title: string; artist: string; from: number; to: number }[];
  unavailable: number;
  local: number;
  linking: boolean;
}
interface PendingPlaylistRefresh {
  preview: YandexPlaylistPreview;
  source: YandexSource;
  baseline: string;
  next: { trackId: string; entryId?: number; fromYandex?: boolean }[];
  removed: number[];
  expires: number;
  current: () => boolean;
}

export class Imports {
  private jobs = new Map<string, ImportJob>();
  private running = new Set<string>();
  private reading = new Map<string, Promise<ImportJob>>();
  private refreshes = new Map<string, PendingPlaylistRefresh>();
  /** One search per distinct song across all imports in this session. */
  private searchCache = new Map<string, Promise<PublicTrack[]>>();

  constructor(private readonly db: Db, private readonly lib: Library, private readonly music: PublicMusic, private readonly ytdlp: YtDlp, private readonly events: EventHub) {
    for (const j of kvGet<ImportJob[]>(db, 'imports.jobs', [])) if (j?.id) this.jobs.set(j.id, j);
  }

  start(): void { for (const j of this.jobs.values()) if (j.state === 'matching') void this.match(j); }

  list(): Omit<ImportJob, 'rows'>[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map(({ rows, ...rest }) => ({ ...rest, counts: counts(rows) } as Omit<ImportJob, 'rows'>));
  }
  get(id: string): ImportJob | undefined { return this.jobs.get(id); }
  status(id: string) {
    const job = this.get(id);
    return job && { state: job.state, counts: counts(job.rows) };
  }

  private save(): void {
    const jobs = [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
    // Memory keeps what disk keeps: the 20 newest reports, plus any still matching.
    for (const old of jobs.slice(KEEP_JOBS)) if (!this.running.has(old.id)) this.jobs.delete(old.id);
    kvSet(this.db, 'imports.jobs', jobs.slice(0, KEEP_JOBS));
  }
  private progress(j: ImportJob, rows: ImportRow[]): void {
    const done = j.rows.filter((r) => r.status !== 'pending').length;
    this.events.emit({ type: 'import', jobId: j.id, done, total: j.rows.length, errors: j.rows.filter((r) => r.status === 'missing').length, finished: j.state !== 'matching', rows, state: j.state, error: j.error });
  }

  /** Same link or same file returns the existing job (no duplicate imports). */
  async fromUrl(url: string): Promise<ImportJob> {
    const key = `url:${url.trim()}`;
    const existing = [...this.jobs.values()].find((j) => j.key === key && j.state !== 'failed');
    if (existing) return existing;
    const pending = this.reading.get(key);
    if (pending) return pending;
    const read = fetchCollection(url, this.ytdlp).then(collection => this.create(key, collection)).finally(() => this.reading.delete(key));
    this.reading.set(key, read);
    return read;
  }

  async fromYandexPlaylist(owner: string | undefined, kind: string, load: () => Promise<{ name: string; ids: string[]; current: () => boolean }>): Promise<ImportJob> {
    const key = `yandex:${owner?.toLowerCase() ?? ''}:${kind.toLowerCase()}`;
    const existing = [...this.jobs.values()].find(job => job.key === key && job.state !== 'failed');
    if (existing) return existing;
    const pending = this.reading.get(key);
    if (pending) return pending;
    const read = load().then(playlist => {
      if (!playlist.current()) throw new Error('Подключение Яндекса изменилось');
      if (!playlist.ids.length) throw new Error('В плейлисте Яндекса нет треков');
      const rows = playlist.ids.map((trackId, position): ImportRow => {
        const track = this.lib.get(trackId);
        const available = !!track && track.status !== 'missing';
        return { position, title: track?.title || 'Недоступный трек', artist: track?.artist || '', album: track?.album,
          duration: track?.duration, status: available ? 'matched' : 'missing', how: 'source', confidence: available ? 1 : 0, trackId };
      });
      const job: ImportJob = { id: crypto.randomUUID(), key, name: playlist.name, source: 'yandex', cover: null,
        total: rows.length, complete: true, state: 'ready', error: null, rows, playlistId: null, createdAt: Date.now() };
      this.jobs.set(job.id, job);
      this.save();
      return job;
    }).finally(() => this.reading.delete(key));
    this.reading.set(key, read);
    return read;
  }

  fromFile(name: string, text: string): ImportJob {
    const key = `file:${crypto.createHash('sha1').update(text).digest('hex')}`;
    const existing = [...this.jobs.values()].find((j) => j.key === key && j.state !== 'failed');
    return existing ?? this.create(key, parseCollectionFile(name, text));
  }

  private create(key: string, c: Collection): ImportJob {
    const job: ImportJob = {
      id: crypto.randomUUID(), key, name: c.name.slice(0, 200), source: c.source, cover: c.cover, total: c.total, complete: c.complete, note: c.note,
      state: 'matching', error: null, rows: c.items.slice(0, 5000).map((i) => ({ ...i, status: 'pending', confidence: 0 })), playlistId: null, createdAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    this.save();
    void this.match(job);
    return job;
  }

  private search(item: CollectionItem): Promise<PublicTrack[]> {
    const k = normalize(`${item.artist} ${item.title}`);
    let p = this.searchCache.get(k);
    if (!p) {
      p = this.music.search('ytmusic', `${item.artist} ${item.title}`.trim()).then(async (r) => r.length ? r : this.music.search('youtube', `${item.artist} ${item.title}`.trim()));
      p.catch(() => this.searchCache.delete(k));
      this.searchCache.set(k, p);
    }
    return p;
  }

  private async matchRow(row: ImportRow): Promise<void> {
    if (row.source) {
      row.status = 'matched'; row.confidence = 1; row.how = 'source';
      row.candidate = { provider: row.source.provider, externalId: row.source.externalId, title: row.title, artist: row.artist, duration: row.duration ?? 0, coverUrl: null, labels: versionLabels(row.title) };
      return;
    }
    const results = await this.search(row);
    const scored = results.slice(0, 10).map((r) => ({ r, s: matchConfidence(row, { title: r.title, artist: r.artist, duration: r.duration, labels: r.labels, kind: r.kind }) })).sort((a, b) => b.s - a.s);
    const best = scored[0];
    if (!best || best.s < UNCERTAIN) { row.status = 'missing'; row.confidence = best?.s ?? 0; return; }
    row.status = best.s >= MATCHED ? 'matched' : 'uncertain';
    row.confidence = Math.round(best.s * 100) / 100;
    row.how = 'auto';
    row.candidate = { provider: best.r.audioProvider, externalId: best.r.externalId, title: best.r.title, artist: best.r.artist, duration: best.r.duration, coverUrl: best.r.coverUrl, labels: best.r.labels };
  }

  private async match(j: ImportJob): Promise<void> {
    if (this.running.has(j.id)) return;
    this.running.add(j.id);
    const changed: ImportRow[] = [];
    const publish = () => this.progress(j, changed.splice(0));
    const ticker = setInterval(() => { if (changed.length) publish(); }, 420);
    ticker.unref?.();
    try {
      let next = 0, since = 0;
      const worker = async () => {
        while (next < j.rows.length) {
          const row = j.rows[next++];
          if (row.status !== 'pending') continue;
          try { await this.matchRow(row); }
          catch {
            // A transient source timeout/429 should not silently become "not found".
            await new Promise((resolve) => setTimeout(resolve, 350));
            try { await this.matchRow(row); }
            catch { row.status = 'missing'; row.confidence = 0; }
          }
          changed.push(row);
          if (++since % 50 === 0) { this.save(); publish(); }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      j.state = j.playlistId ? 'done' : 'ready';
    } catch (e) {
      j.state = 'failed'; j.error = (e as Error).message;
    } finally {
      clearInterval(ticker);
      this.running.delete(j.id);
      // Search results are shared only between imports matching at the same time.
      if (!this.running.size) this.searchCache.clear();
      this.save();
      publish();
    }
  }

  /** Listener's own choice for one position (resolves uncertain/missing rows). */
  resolve(id: string, position: number, choice: { trackId: string } | Candidate | null): ImportJob {
    const j = this.jobs.get(id);
    const row = j?.rows.find((r) => r.position === position);
    if (!j || !row) throw new Error('Позиция импорта не найдена');
    const previousEntryId = row.entryId;
    if (choice === null) {
      row.status = 'missing'; row.candidate = undefined; row.trackId = null;
      if (j.playlistId && row.entryId !== undefined) q(this.db, 'DELETE FROM playlist_tracks WHERE playlist_id = ? AND id = ?').run(j.playlistId, row.entryId);
      row.entryId = undefined;
    }
    else if ('trackId' in choice) { if (!this.lib.get(choice.trackId)) throw new Error('Трек не найден'); row.status = 'matched'; row.how = 'user'; row.trackId = choice.trackId; row.confidence = 1; }
    else { row.status = 'matched'; row.how = 'user'; row.candidate = choice; row.trackId = null; row.confidence = 1; }
    if (j.playlistId && row.status === 'matched') this.place(j, row);
    if (j.source === 'yandex' && j.playlistId) {
      const source = this.yandexSource(j.playlistId);
      if (source && previousEntryId !== row.entryId) {
        this.saveYandexSource(j.playlistId, { ...source, entryIds: [...source.entryIds.filter(entry => entry !== previousEntryId), ...(row.entryId === undefined ? [] : [row.entryId])] });
      }
    }
    this.save();
    return j;
  }

  private trackFor(row: ImportRow): string | null {
    if (row.trackId && this.lib.get(row.trackId)) return row.trackId;
    const c = row.candidate;
    if (!c) return null;
    const known = this.music.known(c.provider, [c.externalId]).get(c.externalId);
    if (known) { this.lib.setSaved(known, true); return known; }
    // No download yet: the audio is fetched when the track first plays (or when downloaded).
    return this.lib.addRemote({
      provider: c.provider, externalId: c.externalId, title: c.title, artist: c.artist, duration: c.duration || row.duration || 0,
      meta: { pageUrl: canonicalUrl(c.provider, c.externalId), canonicalUrl: canonicalUrl(c.provider, c.externalId), coverUrl: c.coverUrl, metadataSource: 'import', uploader: c.artist, explicit: c.labels.some((l) => l.tag === 'explicit' && l.origin === 'source'), labels: c.labels, artistId: null, albumId: null },
    }).id;
  }

  /** Inserts one row at its original position, never twice. */
  private place(j: ImportJob, row: ImportRow): void {
    const trackId = this.trackFor(row);
    if (!trackId || !j.playlistId) return;
    row.trackId = trackId;
    const pos = row.position * 10;
    // Jobs saved before entryId existed still find their entry by the original position.
    const entry = (row.entryId !== undefined
      ? q(this.db, 'SELECT id FROM playlist_tracks WHERE playlist_id = ? AND id = ?').get(j.playlistId, row.entryId)
      : q(this.db, 'SELECT id FROM playlist_tracks WHERE playlist_id = ? AND position = ?').get(j.playlistId, pos)) as { id: number } | undefined;
    if (entry) {
      q(this.db, 'UPDATE playlist_tracks SET track_id = ? WHERE id = ?').run(trackId, entry.id);
      row.entryId = entry.id;
    } else {
      row.entryId = Number(q(this.db, 'INSERT INTO playlist_tracks(playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)').run(j.playlistId, trackId, pos, Date.now()).lastInsertRowid);
    }
  }

  /** Creates the playlist once; later calls fill in rows resolved since. */
  createPlaylist(id: string, includeUncertain: boolean, allowPartial = false): ImportJob {
    const j = this.jobs.get(id);
    if (!j) throw new Error('Импорт не найден');
    if (j.state === 'matching') throw new Error('Сопоставление ещё идёт');
    if (j.complete === false && !allowPartial) throw new Error('Подтвердите создание плейлиста из доступной части списка');
    if (j.source === 'yandex' && j.playlistId && this.yandexSource(j.playlistId)) return j;
    j.state = 'creating';
    tx(this.db, () => {
      if (!j.playlistId || !q(this.db, 'SELECT 1 FROM playlists WHERE id = ?').get(j.playlistId)) {
        j.playlistId = crypto.randomUUID();
        const now = Date.now();
        q(this.db, 'INSERT INTO playlists(id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(j.playlistId, j.name, `Импорт: ${j.source}`, now, now);
      }
      for (const row of j.rows) if (row.status === 'matched' || (includeUncertain && row.status === 'uncertain')) this.place(j, row);
      if (j.source === 'yandex') {
        const source = this.yandexSourceFromJob(j);
        if (source) this.saveYandexSource(j.playlistId, source);
      }
      q(this.db, 'UPDATE playlists SET updated_at = ? WHERE id = ?').run(Date.now(), j.playlistId);
    });
    j.state = 'done';
    this.save();
    this.events.emit({ type: 'playlists' });
    return j;
  }

  private yandexSourceFromJob(job: ImportJob): YandexSource | undefined {
    const match = /^yandex:([^:]*):([^:]+)$/.exec(job.key);
    if (!match) return;
    return { owner: match[1] || undefined, kind: match[2], keepUnavailable: false,
      entryIds: job.rows.flatMap(row => row.entryId === undefined ? [] : [row.entryId]) };
  }

  yandexSource(playlistId: string): YandexSource | undefined {
    const saved = q(this.db, 'SELECT owner, kind, keep_unavailable, entry_ids FROM yandex_playlist_sources WHERE playlist_id = ?')
      .get(playlistId) as { owner: string | null; kind: string; keep_unavailable: number; entry_ids: string } | undefined;
    if (saved) return { owner: saved.owner ?? undefined, kind: saved.kind, keepUnavailable: !!saved.keep_unavailable,
      entryIds: JSON.parse(saved.entry_ids) as number[] };
    const job = [...this.jobs.values()].find(item => item.source === 'yandex' && item.playlistId === playlistId && item.state === 'done');
    return job && this.yandexSourceFromJob(job);
  }

  saveYandexSource(playlistId: string, source: YandexSource): void {
    q(this.db, `INSERT INTO yandex_playlist_sources (playlist_id, owner, kind, keep_unavailable, entry_ids) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(playlist_id) DO UPDATE SET owner=excluded.owner, kind=excluded.kind, keep_unavailable=excluded.keep_unavailable, entry_ids=excluded.entry_ids`)
      .run(playlistId, source.owner ?? null, source.kind, Number(source.keepUnavailable), JSON.stringify(source.entryIds));
  }

  private playlistEntries(playlistId: string): StoredPlaylistEntry[] {
    return q(this.db, `SELECT p.id AS entryId, p.track_id AS trackId, t.title, t.artist, t.provider
      FROM playlist_tracks p JOIN tracks t ON t.id=p.track_id WHERE p.playlist_id=? ORDER BY p.position,p.id`).all(playlistId) as unknown as StoredPlaylistEntry[];
  }

  private revision(source: YandexSource, entries: StoredPlaylistEntry[]): string {
    return JSON.stringify([source, entries.map(({ entryId, trackId }) => [entryId, trackId])]);
  }

  async previewYandexRefresh(playlistId: string, link: Pick<YandexSource, 'owner' | 'kind'> | null, load: (source: YandexSource) =>
    Promise<{ slots: { id: string; available: boolean }[]; current: () => boolean }>): Promise<YandexPlaylistPreview> {
    const saved = this.yandexSource(playlistId);
    const source = saved ?? (link && { ...link, keepUnavailable: true, entryIds: [] });
    if (!source || !q(this.db, 'SELECT 1 FROM playlists WHERE id=?').get(playlistId)) throw Error('У плейлиста нет сохранённого источника Яндекса');
    const remote = await load(source);
    if (!remote.current()) throw Error('Подключение Яндекса изменилось');
    const entries = this.playlistEntries(playlistId);
    if (!saved) source.entryIds = entries.filter(entry => entry.provider === 'yandex').map(entry => entry.entryId);
    const owned = new Set(source.entryIds);
    const existing = new Map<string, { entry: StoredPlaylistEntry; position: number }[]>();
    const oldSourceOrder = entries.filter(entry => owned.has(entry.entryId));
    const local = entries.filter(entry => !owned.has(entry.entryId));
    oldSourceOrder.forEach((entry, position) => {
      const matches = existing.get(entry.trackId) ?? [];
      matches.push({ entry, position: position + 1 });
      existing.set(entry.trackId, matches);
    });
    const preview: YandexPlaylistPreview = { id: crypto.randomUUID(), added: [], removed: [], moved: [],
      unavailable: remote.slots.filter(slot => !slot.available).length, local: local.length, linking: !saved };
    const offsets = new Map<string, number>();
    const newSourceOrder: PendingPlaylistRefresh['next'] = [];
    const keptIds: number[] = [];
    const keptPositions = new Map<number, { entry: StoredPlaylistEntry; position: number }>();
    for (const slot of remote.slots) {
      const offset = offsets.get(slot.id) ?? 0;
      const match = existing.get(slot.id)?.[offset];
      offsets.set(slot.id, offset + 1);
      if (match) {
        keptIds.push(match.entry.entryId);
        keptPositions.set(match.entry.entryId, { entry: match.entry, position: newSourceOrder.length + 1 });
        newSourceOrder.push({ ...match.entry, fromYandex: true });
      } else if (slot.available || source.keepUnavailable) {
        const track = this.lib.get(slot.id);
        preview.added.push({ title: track?.title || 'Недоступный трек', artist: track?.artist || '', position: newSourceOrder.length + 1 });
        newSourceOrder.push({ trackId: slot.id, fromYandex: true });
      }
    }
    const removed: number[] = [];
    const keptBefore = oldSourceOrder.filter(entry => keptPositions.has(entry.entryId));
    const oldPositions = new Map(oldSourceOrder.map((entry, index) => [entry.entryId, index + 1]));
    oldSourceOrder.forEach((entry, index) => {
      if (keptPositions.has(entry.entryId)) return;
      removed.push(entry.entryId);
      preview.removed.push({ title: entry.title, artist: entry.artist, position: index + 1 });
    });
    keptIds.forEach((entryId, index) => {
      const entry = keptBefore[index];
      if (entry.entryId === entryId) return;
      const { entry: moved, position } = keptPositions.get(entryId)!;
      preview.moved.push({ title: moved.title, artist: moved.artist, from: oldPositions.get(entryId)!, to: position });
    });
    const now = Date.now();
    for (const [id, pending] of this.refreshes) if (pending.expires <= now) this.refreshes.delete(id);
    const lastSourceSlot = oldSourceOrder.at(-1)?.entryId;
    let cursor = 0;
    const next = entries.flatMap<PendingPlaylistRefresh['next'][number]>(entry => {
      if (!owned.has(entry.entryId)) return [entry];
      if (entry.entryId === lastSourceSlot) {
        const remaining = newSourceOrder.slice(cursor);
        cursor = newSourceOrder.length;
        return remaining;
      }
      const replacement = newSourceOrder[cursor++];
      return replacement ? [replacement] : [];
    });
    if (lastSourceSlot === undefined) next.push(...newSourceOrder);
    this.refreshes.set(playlistId, { preview, source, baseline: this.revision(source, entries), next,
      removed, expires: now + 15 * 60_000, current: remote.current });
    return preview;
  }

  applyYandexRefresh(playlistId: string, previewId: string): void {
    const pending = this.refreshes.get(playlistId);
    if (!pending || pending.preview.id !== previewId || pending.expires <= Date.now() || !pending.current()) throw Error('Предпросмотр устарел. Проверьте обновления снова.');
    const saved = this.yandexSource(playlistId);
    const source = saved ?? (pending.preview.linking ? pending.source : undefined);
    if (!source || (!!saved === pending.preview.linking) || !q(this.db, 'SELECT 1 FROM playlists WHERE id=?').get(playlistId)
      || pending.baseline !== this.revision(source, this.playlistEntries(playlistId))) throw Error('Плейлист изменился. Проверьте обновления снова.');
    const { added, removed, moved } = pending.preview;
    if (added.length || removed.length || moved.length) {
      tx(this.db, () => {
        const now = Date.now();
        const remove = q(this.db, 'DELETE FROM playlist_tracks WHERE playlist_id=? AND id=?');
        const move = q(this.db, 'UPDATE playlist_tracks SET position=? WHERE playlist_id=? AND id=?');
        const insert = q(this.db, 'INSERT INTO playlist_tracks (playlist_id,track_id,position,added_at) VALUES (?,?,?,?)');
        for (const id of pending.removed) remove.run(playlistId, id);
        const entryIds: number[] = [];
        pending.next.forEach(({ entryId, trackId, fromYandex }, index) => {
          if (entryId !== undefined) move.run(index * 10, playlistId, entryId);
          else {
            this.lib.setSaved(trackId, true);
            entryId = Number(insert.run(playlistId, trackId, index * 10, now).lastInsertRowid);
          }
          if (fromYandex) entryIds.push(entryId);
        });
        this.saveYandexSource(playlistId, { ...source, entryIds });
        q(this.db, 'UPDATE playlists SET updated_at=? WHERE id=?').run(now, playlistId);
      });
      this.events.emit({ type: 'playlists' });
      this.events.emit({ type: 'library', reason: 'yandex-playlist-refresh' });
    } else if (pending.preview.linking) {
      this.saveYandexSource(playlistId, source);
      this.events.emit({ type: 'playlists' });
    }
    this.refreshes.delete(playlistId);
  }

  remove(id: string): void { this.jobs.delete(id); this.save(); }
}

export function counts(rows: ImportRow[]): { matched: number; uncertain: number; missing: number; pending: number } {
  const c = { matched: 0, uncertain: 0, missing: 0, pending: 0 };
  for (const r of rows) c[r.status]++;
  return c;
}
