import { networkFetch as fetch } from './rust-network.ts';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { matchConfidence, versionLabels } from './public/match.ts';

/**
 * Song lyrics for the interface (karaoke view). Timed lines from LRCLIB
 * (https://lrclib.net/docs) or a local .lrc/.txt next to the audio file.
 * These timings are for display only: AutoMix keeps using its own measured
 * vocal activity, never these lines.
 */

export interface LyricLine { t: number; text: string; words?: TimedLyricWord[] }
export interface TimedLyricWord { t: number; end: number; text: string }
export interface TimedLyricLine extends LyricLine { words: TimedLyricWord[] }
export interface Lyrics {
  status: 'synced' | 'plain' | 'none';
  lines: LyricLine[];
  plain: string;
  source: 'lrclib' | 'file' | 'tag' | 'edit' | 'lyrics.ovh' | 'yandex' | 'netease' | null;
  lrc?: string;
  translation?: string;
  romanized?: string;
  /** What was matched, so the listener can judge a wrong match. */
  matched?: { title: string; artist: string; duration: number | null };
}

/** Reads real local Whisper timestamps; never estimates word timing from line duration. */
export function parseWhisperLyrics(raw: unknown, duration: number): TimedLyricLine[] | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as { version?: unknown; words?: unknown; lines?: unknown };
  if (data.version !== 'whisper-words-1' || !Array.isArray(data.words) || !Array.isArray(data.lines) || !data.words.length) return null;
  const words = data.words as { start?: unknown; end?: unknown; word?: unknown }[];
  if (!words.every((w) => Number.isFinite(w?.start) && Number.isFinite(w?.end) && (w.start as number) >= 0
    && (w.end as number) > (w.start as number) && (w.end as number) <= duration + 1 && typeof w.word === 'string' && w.word.trim())) return null;
  const segments = data.lines as { start?: unknown; end?: unknown; text?: unknown }[];
  if (!segments.every((l) => Number.isFinite(l?.start) && Number.isFinite(l?.end) && (l.start as number) >= 0
    && (l.end as number) > (l.start as number) && (l.end as number) <= duration + 1 && typeof l.text === 'string')) return null;
  if (words.some((w, i) => i > 0 && (w.start as number) < (words[i - 1].start as number))) return null;
  return segments.flatMap((line) => {
    const lineWords = words.filter((w) => (w.start as number) >= (line.start as number) - 0.01 && (w.end as number) <= (line.end as number) + 0.01);
    if (!lineWords.length) return [];
    return [{ t: line.start as number, text: line.text as string,
      words: lineWords.map((w) => ({ t: w.start as number, end: w.end as number, text: w.word as string })) }];
  });
}

const UA = 'MORA/0.1 (local desktop music player)';
const NONE: Lyrics = { status: 'none', lines: [], plain: '', source: null };

function isNeteaseJsonLine(line: string): boolean {
  const stripped = line.replace(/^\s*(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+\s*/, '').trim();
  if (!stripped.startsWith('{') || !stripped.endsWith('}') || !stripped.includes('"t"') || !stripped.includes('"c"')) return false;
  try {
    const parsed = JSON.parse(stripped) as { t?: unknown; c?: unknown };
    return typeof parsed?.t === 'number' && Array.isArray(parsed.c);
  } catch {
    return false;
  }
}

export function stripNeteaseMetadata(text: string): string {
  return text.split(/\r?\n/).filter(line => !isNeteaseJsonLine(line)).join('\n');
}

export function sanitizeLyrics(lyrics: Lyrics): Lyrics {
  const lines = lyrics.lines.filter(line => !isNeteaseJsonLine(line.text));
  const plain = lines.length && lines.length !== lyrics.lines.length
    ? lines.map(line => line.text).join('\n')
    : stripNeteaseMetadata(lyrics.plain).trim();
  const lrc = lyrics.lrc !== undefined ? stripNeteaseMetadata(lyrics.lrc) : undefined;
  const status: Lyrics['status'] = lines.length ? 'synced' : plain.trim() ? 'plain' : 'none';
  return { ...lyrics, status, lines, plain, ...(lrc !== undefined ? { lrc } : {}) };
}

export function lyricsFromText(text: string, source: Lyrics['source']): Lyrics {
  const cleaned = stripNeteaseMetadata(text);
  const lines = parseLrc(cleaned);
  return { status: lines.length ? 'synced' : cleaned.trim() ? 'plain' : 'none', lines,
    plain: lines.length ? lines.map(line => line.text).join('\n') : cleaned.trim(), source, ...(lines.length ? { lrc: cleaned } : {}) };
}

/** Parses LRC: [mm:ss.xx] lines, several stamps per line, [offset:+/-ms]. */
export function parseLrc(text: string): LyricLine[] {
  const cleaned = stripNeteaseMetadata(text);
  const offset = Number(/\[offset:\s*([+-]?\d+)\s*\]/i.exec(cleaned)?.[1] ?? 0) / 1000;
  const out: LyricLine[] = [];
  for (const raw of cleaned.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    if (!stamps.length) continue;
    const body = raw.replace(/\[[^\]]*\]/g, '');
    const markers = [...body.matchAll(/<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>/g)];
    const seconds = (m: RegExpMatchArray) => Number(m[1]) * 60 + Number(m[2].replace(':', '.'));
    const text = body.replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
    const original = seconds(stamps[0]);
    for (const stamp of stamps) {
      const shift = seconds(stamp) - original - offset;
      const words = markers.slice(0, -1).flatMap((marker, index) => {
        const next = markers[index + 1];
        const word = body.slice(marker.index! + marker[0].length, next.index);
        const t = Math.max(0, seconds(marker) + shift);
        const end = Math.max(0, seconds(next) + shift);
        return word.trim() && end > t ? [{ t, end, text: word }] : [];
      });
      out.push({ t: Math.max(0, seconds(stamp) - offset), text,
        ...(words.length && words.map(word => word.text).join('').trim() === text ? { words } : {}) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Removes upload decorations ("Official Video", "Lyrics", "HD") but keeps version words. */
export function cleanTitle(title: string): string {
  return title
    .replace(/[([](?:official\s*(?:music\s*)?(?:video|audio|clip|lyric video)|lyrics?|lyric video|hd|hq|4k|audio|video|клип|премьера[^)\]]*)[)\]]/gi, '')
    .replace(/\s{2,}/g, ' ').trim();
}

interface LrclibRow { trackName: string; artistName: string; albumName?: string; duration?: number; syncedLyrics?: string | null; plainLyrics?: string | null; instrumental?: boolean }

async function lrclib(pathname: string, params: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
  const url = new URL(`https://lrclib.net${pathname}`);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  // A cold connection or a temporary LRCLIB failure should not require a UI retry.
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      res = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
      if (attempt === 0 && (res.status === 408 || res.status >= 500)) {
        await res.body?.cancel();
        await delay(350, undefined, { signal });
        continue;
      }
      break;
    } catch (e) {
      if (signal?.aborted || attempt > 0 || !(e instanceof TypeError || (e as Error).name === 'TimeoutError')) throw e;
      await delay(350, undefined, { signal });
    }
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Сервис текстов ответил ${res.status}`);
  const text = await res.text();
  if (text.length > 2 << 20) throw new Error('Слишком большой ответ сервиса текстов');
  return JSON.parse(text);
}

function fromRow(r: LrclibRow): Lyrics {
  const lines = r.syncedLyrics ? parseLrc(r.syncedLyrics) : [];
  const plain = r.plainLyrics ?? lines.map((l) => l.text).join('\n');
  return { status: lines.length ? 'synced' : plain.trim() ? 'plain' : 'none', lines, plain, source: 'lrclib',
    ...(r.syncedLyrics ? { lrc: r.syncedLyrics } : {}), matched: { title: r.trackName, artist: r.artistName, duration: r.duration ?? null } };
}

/** NetEase YRC stores absolute start and duration in milliseconds for every sung token. */
export function parseYrc(raw: string, duration: number): TimedLyricLine[] {
  const lines: TimedLyricLine[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (isNeteaseJsonLine(line)) continue;
    const header = /^\[(\d+),(\d+)\]/.exec(line);
    if (!header) continue;
    const t = Number(header[1]) / 1000;
    if (t > duration + 2) continue;
    const body = line.slice(header[0].length);
    const markers = [...body.matchAll(/\((\d+),(\d+),\d+\)/g)];
    const words = markers.flatMap((marker, index) => {
      const start = Number(marker[1]) / 1000;
      const next = markers[index + 1];
      const end = Math.min(start + Number(marker[2]) / 1000, next ? Number(next[1]) / 1000 : Infinity);
      const text = body.slice(marker.index! + marker[0].length, next?.index);
      return text && start >= t - 0.1 && end > start && end <= duration + 2 ? [{ t: start, end, text }] : [];
    });
    const text = words.map(word => word.text).join('').trim();
    if (text) lines.push({ t, words, text });
  }
  return lines.sort((a, b) => a.t - b.t);
}

async function neteaseLyrics(title: string, artist: string, duration: number, signal: AbortSignal): Promise<Lyrics | null> {
  if (!(duration > 0)) return null;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4200)]);
  const read = async (path: string, params: Record<string, string>) => {
    const response = await fetch(new URL(`https://music.163.com${path}?${new URLSearchParams(params)}`), {
      redirect: 'error', signal: deadline, headers: { 'User-Agent': UA },
    }, 500_000, 3);
    if (!response.ok) return null;
    const body = await response.text();
    return body.length <= 400_000 ? JSON.parse(body) : null;
  };
  const response = await read('/api/cloudsearch/pc', { s: `${title} ${artist}`, type: '1', limit: '8' });
  const songs = response?.result?.songs;
  if (!Array.isArray(songs)) return null;
  const best = songs.flatMap(song => {
    if (!Number.isSafeInteger(song?.id) || typeof song.name !== 'string' || !Number.isFinite(song.dt)
        || Math.abs(song.dt / 1000 - duration) > 4 || !Array.isArray(song.ar)) return [];
    const names = song.ar.flatMap((a: { name?: unknown } | null) => typeof a?.name === 'string' ? [a.name] : []).join(', ');
    if (!names) return [];
    const score = matchConfidence({ title, artist, duration }, {
      title: song.name, artist: names, duration: song.dt / 1000, labels: versionLabels(song.name),
    });
    return [{ id: String(song.id), title: song.name as string, artist: names, duration: song.dt / 1000, score }];
  }).sort((a, b) => b.score - a.score)[0];
  if (!best || best.score < 0.82) return null;
  const data = await read('/api/song/lyric/v1', { id: best.id, lv: '-1', yv: '-1', tv: '-1', rv: '-1' });
  const lrc = typeof data?.lrc?.lyric === 'string' ? lyricsFromText(data.lrc.lyric, 'netease') : null;
  const words = typeof data?.yrc?.lyric === 'string' ? parseYrc(data.yrc.lyric, duration) : [];
  const { title: matchedTitle, artist: matchedArtist, duration: matchedDuration } = best;
  const matched = { title: matchedTitle, artist: matchedArtist, duration: matchedDuration };
  if (words.length >= 2) {
    return { status: 'synced', source: 'netease', lines: words, plain: words.map(line => line.text).join('\n'), matched };
  }
  return lrc && lrc.status !== 'none' ? { ...lrc, matched } : null;
}

/**
 * Exact lookup by artist, title and duration first; otherwise a search where a
 * candidate must match the artist/title and lie within 4 s of the recording.
 * The first search hit is never taken blindly.
 */
export async function findLyrics(q: { title: string; artist: string; album?: string; duration: number }, signal?: AbortSignal,
  catalog?: (signal: AbortSignal) => Promise<Lyrics | null>): Promise<Lyrics> {
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(12000);
  const raceSignal = AbortSignal.any(signal ? [signal, deadline, stop.signal] : [deadline, stop.signal]);
  raceSignal.throwIfAborted();
  const title = cleanTitle(q.title);
  const artist = q.artist.split(/;|,|&| feat\.? | ft\.? /i)[0].trim();
  let lookupError: unknown;
  if (!title || !artist) return NONE;
  const usable = (value: unknown): value is LrclibRow => {
    const row = value as LrclibRow | null;
    return !!row && typeof row.trackName === 'string' && typeof row.artistName === 'string'
      && (typeof row.syncedLyrics === 'string' || typeof row.plainLyrics === 'string');
  };
  const failed = (error: unknown) => { lookupError = error; return null; };
  const exact = lrclib('/api/get', { track_name: title, artist_name: artist, album_name: q.album ?? '',
    duration: q.duration ? String(Math.round(q.duration)) : '' }, raceSignal)
    .then(row => usable(row) ? fromRow(row) : null).catch(failed);
  const search = Promise.race([exact, delay(180, null, { signal: raceSignal })]).then(async result => {
    if (result?.status === 'synced') return null;
    const found = await lrclib('/api/search', { track_name: title, artist_name: artist }, raceSignal);
    if (!Array.isArray(found)) return null;
    const best = found.filter(usable)
      .filter(row => !q.duration || !row.duration || Math.abs(row.duration - q.duration) <= 4)
      .map(row => ({ row, score: matchConfidence({ title, artist, duration: q.duration },
        { title: row.trackName, artist: row.artistName, duration: row.duration, labels: versionLabels(row.trackName) }) + (row.syncedLyrics ? 0.05 : 0) }))
      .sort((a, b) => b.score - a.score)[0];
    return best && best.score >= 0.7 ? fromRow(best.row) : null;
  }).catch(failed);
  const backup = Promise.race([Promise.all([exact, search]), delay(650, null, { signal: raceSignal })]).then(async results => {
    if (results?.some(result => result && result.status !== 'none')) return null;
    raceSignal.throwIfAborted();
    const response = await fetch(`https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`, {
      redirect: 'error', signal: AbortSignal.any([raceSignal, AbortSignal.timeout(2400)]), headers: { 'User-Agent': UA },
    }, 400_000, 3);
    if (!response.ok) return null;
    const body = await response.text();
    if (body.length > 200_000) return null;
    const result = JSON.parse(body);
    return typeof result.lyrics === 'string' && result.lyrics.trim() ? lyricsFromText(result.lyrics, 'lyrics.ovh') : null;
  }).catch(() => null);
  const pending = new Map<number, Promise<{ index: number; lyrics: Lyrics | null }>>();
  const syncedBackup = delay(220, undefined, { signal: raceSignal })
    .then(() => neteaseLyrics(title, artist, q.duration, raceSignal)).catch(() => null);
  const sources = [exact, ...(catalog ? [catalog(raceSignal).catch(() => null)] : []), search, syncedBackup, backup];
  sources.forEach((source, index) => pending.set(index, source.then(lyrics => ({ index, lyrics }))));
  let best: Lyrics | null = null;
  let quality = 0;
  let priority = Infinity;
  const grace = new AbortController();
  try {
    while (pending.size > (best ? 1 : 0)) {
      const { index, lyrics } = await Promise.race(pending.values());
      if (index === -1) break;
      pending.delete(index);
      if (!lyrics || lyrics.status === 'none') continue;
      if (lyrics.lines.some(line => line.words?.length)) return lyrics;
      const rank = lyrics.status === 'synced' ? 2 : 1;
      if (rank < quality || (rank === quality && index >= priority)) continue;
      if (!best) pending.set(-1, delay(1350, { index: -1, lyrics: null }, { signal: grace.signal }).catch(() => ({ index: -1, lyrics: null })));
      best = lyrics;
      quality = rank;
      priority = index;
      if (pending.size === 1) break;
    }
    if (best) return best;
    if (lookupError) throw lookupError;
    return NONE;
  } finally { stop.abort(); grace.abort(); }
}

/** .lrc or .txt with the same base name as a local audio file. */
export async function sidecarLyrics(audioFile: string): Promise<Lyrics | null> {
  const base = audioFile.slice(0, -path.extname(audioFile).length);
  for (const ext of ['.lrc', '.LRC', '.txt']) {
    const f = base + ext;
    if (!fs.existsSync(f)) continue;
    const text = await fsp.readFile(f, 'utf8');
    if (text.length > 1 << 20) continue;
    return lyricsFromText(text, 'file');
  }
  return null;
}
