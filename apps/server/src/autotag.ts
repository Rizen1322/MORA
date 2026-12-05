import { setTimeout as delay } from 'node:timers/promises';
import { normalizeTrackText } from '@automix/core';
import { kvSet, q, type Db } from './db.ts';
import type { EventHub } from './events.ts';
import type { Library, TrackRow } from './library.ts';
import { searchYtm } from './public/ytmusic.ts';
import { networkFetch as fetch } from './rust-network.ts';

/**
 * MusicBrainz metadata lookup and application to the MORA library.
 *
 * `applyCandidate` always corrects the database row; with `writeFile: true` a
 * single local file is also rewritten through `Library.writeTags`, which
 * copies to a temp file, writes tags, migrates the analysis row to the new
 * content hash and rolls back on failure.
 */

export const MUSICBRAINZ_ROOT = 'https://musicbrainz.org/ws/2';
export const COVER_ART_ROOT = 'https://coverartarchive.org/release';
/** Release ids accepted for Cover Art Archive URLs; anything else is rejected outright. */
export const COVER_RELEASE_ID = /^[0-9a-f-]{36}$/;
export const YTM_COVER_HOSTS = new Set(['lh3.googleusercontent.com', 'i.ytimg.com']);
export const MIN_MUSICBRAINZ_SCORE = 60;
export const SEARCH_LIMIT = 8;
/** Reported for local tracks: only the library record changed, not the audio file. */
export const LOCAL_ONLY_WARNING = 'tags changed in library only';

const MORA_VERSION = process.env.MORA_VERSION ?? '0.4.49';
const MORA_CONTACT = process.env.MORA_CONTACT ?? 'https://github.com/Rizen1322/MORA';
/** MusicBrainz requires an application name/version plus a contact. */
export const MUSICBRAINZ_USER_AGENT = `MORA/${MORA_VERSION} ( ${MORA_CONTACT} )`;

const REQUEST_TIMEOUT_MS = 8000;
const MIN_REQUEST_INTERVAL_MS = 1000;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_ENTRIES = 32;
const COVER_TIMEOUT_MS = 8000;
const COVER_MAX_BYTES = 8 * 1024 * 1024;
const SEARCH_QUERY_MAX = 200;

export class AutoTagInputError extends Error {}

export interface AutoTagSearchTrack {
  title: string;
  artist: string;
}

export interface AutoTagCandidate {
  id: string;
  source?: 'musicbrainz' | 'ytmusic';
  title: string;
  artist: string;
  album: string;
  albumArtist?: string;
  year?: number;
  trackNo?: number;
  discNo?: number;
  /** Optional: MusicBrainz search does not return genres, but the store/apply path accepts one. */
  genre?: string;
  score: number;
  releaseId?: string;
  coverUrl?: string;
  /** First release's country, informational only. */
  country?: string;
}

export interface AutoTagSearchOptions {
  /** Free-text override for the generated MusicBrainz query. */
  query?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface AutoTagApplyEnv {
  db: Db;
  lib: Library;
  events?: Pick<EventHub, 'emit'>;
  now?: () => number;
}

export interface AutoTagApplyResult {
  track: TrackRow;
  /** `LOCAL_ONLY_WARNING` for local files: the audio tags were not written. */
  warning?: string;
  /** Set when a cover could not be downloaded; metadata was applied anyway. */
  coverWarning?: string;
  provenance: { candidateId: string; appliedAt: number };
}

export interface AutoTagApplyOptions {
  /** Rewrite the local audio file's tags. Defaults to false (library row only). */
  writeFile?: boolean;
}

// ------------------------------------------------------------------ parsing

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const text = (value: unknown, max = 300): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const boundedInt = (value: unknown, min: number, max: number): number | undefined => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,4}$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  return Number.isInteger(n) && n >= min && n <= max ? (n as number) : undefined;
};

const yearFromDate = (value: unknown): number | undefined => {
  const match = typeof value === 'string' ? /^(\d{4})/.exec(value) : null;
  const year = match ? Number(match[1]) : Number.NaN;
  return Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : undefined;
};

/** Joins a MusicBrainz artist-credit array, keeping join phrases ("A feat. B"). */
function creditText(value: unknown): string {
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const credit = record(value[index]);
    if (!credit) continue;
    const artist = record(credit.artist);
    const name = text(credit.name) || (artist ? text(artist.name) : '');
    if (!name) continue;
    // Join phrases already carry their own spacing; a missing one gets a plain space.
    const join = typeof credit.joinphrase === 'string' ? credit.joinphrase.slice(0, 40) : index === value.length - 1 ? '' : ' ';
    parts.push(name + join);
  }
  return parts.join('').trim().slice(0, 300);
}

/** First release of the recording: album title, year, album artist, disc/track number. */
function releaseFields(value: unknown): Pick<AutoTagCandidate, 'album' | 'albumArtist' | 'year' | 'trackNo' | 'discNo' | 'releaseId' | 'country' | 'coverUrl'> {
  const releases = Array.isArray(value) ? value : [];
  const release = record(releases[0]);
  if (!release) return { album: '' };
  const rawReleaseId = typeof release.id === 'string' ? release.id.trim() : '';
  const releaseId = COVER_RELEASE_ID.test(rawReleaseId) ? rawReleaseId : '';
  const mediaList = Array.isArray(release.media) ? release.media : [];
  const media = record(mediaList[0]);
  const tracks = media && Array.isArray(media.track) ? media.track : [];
  const track = record(tracks[0]);
  const discNo = media ? boundedInt(media.position, 1, 999) : undefined;
  const trackNo = track ? boundedInt(track.position, 1, 999) ?? boundedInt(track.number, 1, 999) : undefined;
  const albumArtist = creditText(release['artist-credit']);
  const country = text(release.country, 60);
  const year = yearFromDate(release.date);
  return {
    album: text(release.title),
    ...(albumArtist ? { albumArtist } : {}),
    ...(year ? { year } : {}),
    ...(trackNo ? { trackNo } : {}),
    ...(discNo ? { discNo } : {}),
    ...(country ? { country } : {}),
    ...(releaseId ? { releaseId, coverUrl: `${COVER_ART_ROOT}/${releaseId}/front-250` } : {}),
  };
}

/** Parses a `recording` search response; keeps only fields the UI/apply can use. */
export function parseMusicBrainzRecordings(json: unknown): AutoTagCandidate[] {
  const root = record(json);
  const recordings = root && Array.isArray(root.recordings) ? root.recordings : [];
  const out: AutoTagCandidate[] = [];
  for (const raw of recordings) {
    const recording = record(raw);
    if (!recording) continue;
    const id = text(recording.id, 64);
    const title = text(recording.title);
    if (!id || !title) continue;
    const score = typeof recording.score === 'number' && Number.isFinite(recording.score)
      ? Math.max(0, Math.min(100, Math.round(recording.score)))
      : 0;
    out.push({
      id,
      source: 'musicbrainz',
      title,
      artist: creditText(recording['artist-credit']),
      score,
      ...releaseFields(recording.releases),
    });
  }
  return out;
}

// ------------------------------------------------------------------ ranking

/** Case, ё/е, punctuation and "feat." are folded by the shared normaliser. */
function words(value: string): string[] {
  return normalizeTrackText(value).split(' ').filter((word) => word && word !== 'feat');
}

function textSimilarity(a: string, b: string): number {
  const left = words(a);
  const right = words(b);
  if (!left.length || !right.length) return 0;
  if (left.join(' ') === right.join(' ')) return 1;
  const setA = new Set(left);
  const setB = new Set(right);
  let common = 0;
  for (const word of setA) if (setB.has(word)) common++;
  return (2 * common) / (setA.size + setB.size);
}

function relevance(track: AutoTagSearchTrack, candidate: AutoTagCandidate): number {
  const title = textSimilarity(track.title, candidate.title);
  const artist = textSimilarity(track.artist, candidate.artist);
  return title * 0.5 + artist * 0.3 + (candidate.score / 100) * 0.2;
}

/** Drops MusicBrainz matches below 60 and orders the rest by title/artist similarity. */
export function rankCandidates(track: AutoTagSearchTrack, candidates: AutoTagCandidate[], limit = SEARCH_LIMIT): AutoTagCandidate[] {
  const boundedLimit = Math.max(1, Math.min(SEARCH_LIMIT, Math.trunc(limit) || SEARCH_LIMIT));
  return candidates
    .filter((candidate) => candidate.score >= MIN_MUSICBRAINZ_SCORE)
    .map((candidate, index) => ({ candidate, index, score: relevance(track, candidate) }))
    .sort((a, b) => b.score - a.score || b.candidate.score - a.candidate.score || a.index - b.index)
    .slice(0, boundedLimit)
    .map((entry) => entry.candidate);
}

// ------------------------------------------------------------------ requests

interface CacheEntry {
  at: number;
  items: AutoTagCandidate[];
}

const searchCache = new Map<string, CacheEntry>();
let lastMusicBrainzRequest = 0;
let requestChain: Promise<unknown> = Promise.resolve();

function cacheRead(key: string): AutoTagCandidate[] | null {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  // LRU: a used entry moves to the end.
  searchCache.delete(key);
  searchCache.set(key, hit);
  return hit.items.map((item) => ({ ...item }));
}

function cacheWrite(key: string, items: AutoTagCandidate[]): void {
  searchCache.delete(key);
  searchCache.set(key, { at: Date.now(), items: items.map((item) => ({ ...item })) });
  while (searchCache.size > CACHE_MAX_ENTRIES) {
    const oldest = searchCache.keys().next().value;
    if (!oldest) break;
    searchCache.delete(oldest);
  }
}

/** Serialises MusicBrainz calls so they are at least one second apart. */
function enqueueMusicBrainz<T>(job: () => Promise<T>): Promise<T> {
  const run = requestChain.then(async () => {
    const wait = lastMusicBrainzRequest + MIN_REQUEST_INTERVAL_MS - Date.now();
    if (wait > 0) await delay(wait);
    try {
      return await job();
    } finally {
      lastMusicBrainzRequest = Date.now();
    }
  });
  requestChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function quotedField(value: string): string {
  return `"${value.replace(/[\\"]/g, ' ').replace(/\s+/g, ' ').trim()}"`;
}

function sanitizeFreeQuery(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f"\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SEARCH_QUERY_MAX);
}

/** A Lucene query built only from the track's own fields, or a sanitised user override. */
export function buildMusicBrainzQuery(track: AutoTagSearchTrack, override?: string): string {
  const free = typeof override === 'string' ? sanitizeFreeQuery(override) : '';
  if (free) return free;
  const parts: string[] = [];
  const title = (track.title ?? '').trim();
  const artist = (track.artist ?? '').trim();
  if (title) parts.push(`recording:${quotedField(title)}`);
  if (artist) parts.push(`artist:${quotedField(artist)}`);
  return parts.join(' AND ');
}

export function isAllowedYtmCoverUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && YTM_COVER_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function searchYtmCandidates(track: AutoTagSearchTrack, override?: string, signal?: AbortSignal): Promise<AutoTagCandidate[]> {
  const free = typeof override === 'string' ? sanitizeFreeQuery(override) : '';
  const query = free || [track.title, track.artist].map((s) => (s ?? '').trim()).filter(Boolean).join(' ');
  if (!query) return [];
  try {
    const items = await searchYtm(query, 'song', signal);
    return items.map((item) => {
      const titleSim = textSimilarity(track.title, item.title);
      const artistSim = textSimilarity(track.artist, item.artist);
      const base = free && !track.title && !track.artist ? 0.7 : titleSim * 0.65 + artistSim * 0.35;
      const score = Math.round(60 + Math.max(0, Math.min(1, base)) * 35);
      const coverUrl = item.thumbnail && isAllowedYtmCoverUrl(item.thumbnail) ? item.thumbnail : undefined;
      return {
        id: `ytm:${item.videoId}`,
        source: 'ytmusic' as const,
        title: item.title,
        artist: item.artist,
        album: item.album,
        score,
        ...(coverUrl ? { coverUrl } : {}),
      };
    });
  } catch {
    return [];
  }
}

export async function searchCandidates(track: AutoTagSearchTrack, opts: AutoTagSearchOptions = {}): Promise<AutoTagCandidate[]> {
  const query = buildMusicBrainzQuery(track, opts.query);
  if (!query) throw new AutoTagInputError('Недостаточно сведений для поиска: заполните название или исполнителя');
  const limit = Math.max(1, Math.min(SEARCH_LIMIT, Math.trunc(opts.limit ?? SEARCH_LIMIT) || SEARCH_LIMIT));
  const key = `${limit}:${normalizeTrackText(query)}`;
  const cached = cacheRead(key);
  if (cached) return cached;

  const url = new URL(`${MUSICBRAINZ_ROOT}/recording`);
  url.searchParams.set('query', query);
  url.searchParams.set('fmt', 'json');
  url.searchParams.set('limit', String(SEARCH_LIMIT));

  const mbPromise = enqueueMusicBrainz(async () => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const res = await fetch(url, {
      headers: { 'User-Agent': MUSICBRAINZ_USER_AGENT, Accept: 'application/json' },
      signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`MusicBrainz ответил ${res.status}`);
    const json = await res.json().catch(() => {
      throw new Error('MusicBrainz вернул некорректный ответ');
    });
    return parseMusicBrainzRecordings(json);
  });

  const [mbResult, ytmResult] = await Promise.allSettled([
    mbPromise,
    searchYtmCandidates(track, opts.query, opts.signal),
  ]);

  const ytm = ytmResult.status === 'fulfilled' ? ytmResult.value : [];
  if (mbResult.status === 'rejected' && ytm.length === 0) throw mbResult.reason;
  const mb = mbResult.status === 'fulfilled' ? mbResult.value : [];

  const seen = new Set<string>();
  const merged: AutoTagCandidate[] = [];
  for (const item of [...mb, ...ytm]) {
    const dedupKey = `${normalizeTrackText(item.title)}|${normalizeTrackText(item.artist)}|${normalizeTrackText(item.album)}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    merged.push(item);
  }

  const ranked = rankCandidates(track, merged, limit);
  cacheWrite(key, ranked);
  return ranked.map((item) => ({ ...item }));
}

// ------------------------------------------------------------------ cover

async function downloadCover(candidate: Pick<AutoTagCandidate, 'releaseId' | 'coverUrl'>): Promise<{ data: Buffer; format: string } | null> {
  let url: string;
  let sourceLabel: string;
  if (candidate.releaseId) {
    // Defence in depth: the URL is only ever built from a validated release id.
    if (!COVER_RELEASE_ID.test(candidate.releaseId)) throw new Error('недопустимый идентификатор релиза');
    url = `${COVER_ART_ROOT}/${candidate.releaseId}/front-250`;
    sourceLabel = 'Cover Art Archive';
  } else if (candidate.coverUrl && isAllowedYtmCoverUrl(candidate.coverUrl)) {
    url = candidate.coverUrl;
    sourceLabel = 'YT Music';
  } else {
    return null;
  }
  const res = await fetch(url, {
    headers: { 'User-Agent': MUSICBRAINZ_USER_AGENT, Accept: 'image/*' },
    signal: AbortSignal.timeout(COVER_TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`${sourceLabel} ответил ${res.status}`);
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('image/')) throw new Error(`${sourceLabel} вернул не изображение`);
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > COVER_MAX_BYTES) throw new Error('обложка слишком большая');
  const data = Buffer.from(await res.arrayBuffer());
  if (!data.length || data.length > COVER_MAX_BYTES) throw new Error('обложка слишком большая');
  return { data, format: type };
}

// ------------------------------------------------------------------ validation

function candidateText(value: unknown, field: string, max: number, required: boolean): string {
  if (value === undefined || value === null) {
    if (required) throw new AutoTagInputError(`Некорректный кандидат: не указано поле «${field}»`);
    return '';
  }
  if (typeof value !== 'string') throw new AutoTagInputError(`Некорректный кандидат: поле «${field}» должно быть строкой`);
  const result = value.trim();
  if (required && !result) throw new AutoTagInputError(`Некорректный кандидат: поле «${field}» пустое`);
  if (result.length > max) throw new AutoTagInputError(`Некорректный кандидат: поле «${field}» слишком длинное`);
  return result;
}

function candidateInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new AutoTagInputError(`Некорректный кандидат: поле «${field}» вне диапазона ${min}–${max}`);
  return value;
}

/**
 * Accepts only the fields the library can store. Cover URLs supplied by a
 * client are ignored entirely: a cover is downloaded later from a Cover Art
 * Archive URL built from the validated `releaseId` (SSRF-safe).
 */
export function validateCandidate(raw: unknown): AutoTagCandidate {
  const input = record(raw);
  if (!input) throw new AutoTagInputError('Некорректный кандидат');
  const id = candidateText(input.id, 'id', 64, true);
  const title = candidateText(input.title, 'title', 300, true);
  const artist = candidateText(input.artist, 'artist', 300, false);
  const album = candidateText(input.album, 'album', 300, false);
  const albumArtist = input.albumArtist === undefined || input.albumArtist === null
    ? undefined
    : candidateText(input.albumArtist, 'albumArtist', 300, false) || undefined;
  const genre = input.genre === undefined || input.genre === null
    ? undefined
    : candidateText(input.genre, 'genre', 100, false);
  const year = candidateInt(input.year, 'year', 1900, 2100);
  const trackNo = candidateInt(input.trackNo, 'trackNo', 1, 999);
  const discNo = candidateInt(input.discNo, 'discNo', 1, 999);
  let score = 0;
  if (input.score !== undefined && input.score !== null) {
    if (typeof input.score !== 'number' || !Number.isFinite(input.score) || input.score < 0 || input.score > 100)
      throw new AutoTagInputError('Некорректный кандидат: поле «score» вне диапазона 0–100');
    score = Math.round(input.score);
  }
  let releaseId: string | undefined;
  if (input.releaseId !== undefined && input.releaseId !== null) {
    if (typeof input.releaseId !== 'string' || !COVER_RELEASE_ID.test(input.releaseId))
      throw new AutoTagInputError('Некорректный кандидат: недопустимый идентификатор релиза');
    releaseId = input.releaseId;
  }
  const source = input.source === 'musicbrainz' || input.source === 'ytmusic' ? input.source : undefined;
  const coverUrl = !releaseId && typeof input.coverUrl === 'string' && isAllowedYtmCoverUrl(input.coverUrl)
    ? input.coverUrl : undefined;
  return {
    id,
    ...(source ? { source } : {}),
    title,
    artist,
    album,
    score,
    ...(albumArtist ? { albumArtist } : {}),
    ...(genre !== undefined ? { genre } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(trackNo !== undefined ? { trackNo } : {}),
    ...(discNo !== undefined ? { discNo } : {}),
    ...(releaseId ? { releaseId } : {}),
    ...(coverUrl ? { coverUrl } : {}),
  };
}

// ------------------------------------------------------------------ apply

export class AutoTagger {
  private readonly db: Db;
  private readonly lib: Library;
  private readonly events?: Pick<EventHub, 'emit'>;
  private readonly now: () => number;

  constructor(env: AutoTagApplyEnv) {
    this.db = env.db;
    this.lib = env.lib;
    this.events = env.events;
    this.now = env.now ?? Date.now;
  }

  searchCandidates(track: AutoTagSearchTrack, opts: AutoTagSearchOptions = {}): Promise<AutoTagCandidate[]> {
    return searchCandidates(track, opts);
  }

  /**
   * Corrects the library row; with `writeFile` also rewrites the local file's
   * tags. A file write failure never loses the metadata correction: the row is
   * updated anyway and the caller gets a warning.
   */
  async applyCandidate(trackId: string, raw: unknown, options: AutoTagApplyOptions = {}): Promise<AutoTagApplyResult> {
    const candidate = validateCandidate(raw);
    const track = this.lib.get(trackId);
    if (!track) throw new AutoTagInputError('трек не найден');

    const appliedAt = this.now();
    let cover: { data: Buffer; format: string } | null = null;
    let coverWarning: string | undefined;
    if (candidate.releaseId || candidate.coverUrl) {
      try {
        cover = await downloadCover(candidate);
      } catch (error) {
        // Metadata is still worth applying; the cover is only a nice extra.
        coverWarning = `Обложка не загружена: ${(error as Error).message}`;
      }
    }

    let writeWarning: string | undefined;
    if (options.writeFile === true && track.provider === 'local') {
      try {
        await this.lib.writeTags(trackId, {
          title: candidate.title,
          artist: candidate.artist,
          ...(candidate.album ? { album: candidate.album } : {}),
          albumArtist: candidate.albumArtist ?? candidate.artist,
          ...(candidate.genre ? { genre: candidate.genre } : {}),
          ...(candidate.year !== undefined ? { year: candidate.year } : {}),
          ...(candidate.trackNo !== undefined ? { trackNo: candidate.trackNo } : {}),
          ...(candidate.discNo !== undefined ? { discNo: candidate.discNo } : {}),
          ...(cover ? { artwork: { data: cover.data, mime: cover.format } } : {}),
        });
        kvSet(this.db, `autotag:${trackId}`, { candidateId: candidate.id, appliedAt });
        const written = this.lib.get(trackId);
        if (!written) throw new AutoTagInputError('трек не найден');
        return {
          track: written,
          ...(coverWarning ? { coverWarning } : {}),
          provenance: { candidateId: candidate.id, appliedAt },
        };
      } catch (error) {
        // Read-only file, unsupported container, several sources or a concurrent
        // tag write. The row correction below is still useful.
        writeWarning = `Теги в файл не записаны: ${(error as Error).message}`;
      }
    }

    let coverId: string | null = null;
    if (cover) {
      try {
        coverId = await this.lib.saveCover(cover.data, cover.format);
      } catch (error) {
        coverWarning = `Обложка не загружена: ${(error as Error).message}`;
      }
    }

    if (!this.lib.get(trackId)) throw new AutoTagInputError('трек не найден');
    q(
      this.db,
      `UPDATE tracks SET title = ?, artist = ?, album = ?, album_artist = ?, year = ?, track_no = ?, disc_no = ?,
       genre = ?, cover_id = ?, updated_at = ? WHERE id = ?`,
    ).run(
      candidate.title,
      candidate.artist,
      candidate.album || track.album,
      candidate.albumArtist ?? candidate.artist,
      candidate.year ?? track.year,
      candidate.trackNo ?? track.track_no,
      candidate.discNo ?? track.disc_no,
      candidate.genre || track.genre,
      coverId ?? track.cover_id,
      appliedAt,
      trackId,
    );
    kvSet(this.db, `autotag:${trackId}`, { candidateId: candidate.id, appliedAt });
    this.events?.emit({ type: 'library', reason: 'updated', trackId });

    const updated = this.lib.get(trackId);
    if (!updated) throw new AutoTagInputError('трек не найден');
    return {
      track: updated,
      ...(writeWarning ? { warning: writeWarning } : track.provider === 'local' ? { warning: LOCAL_ONLY_WARNING } : {}),
      ...(coverWarning ? { coverWarning } : {}),
      provenance: { candidateId: candidate.id, appliedAt },
    };
  }
}
