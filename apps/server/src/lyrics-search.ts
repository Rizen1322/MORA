import { sanitizeLyrics, type Lyrics } from './lyrics.ts';

export interface LyricSearchDocument {
  trackId: string;
  recordingId: string;
  offsetMs: number;
  lyrics: Lyrics;
}

export interface LyricSearchHit {
  trackId: string;
  recordingId: string;
  text: string;
  position: number | null;
  start: number;
  end: number;
}

function tokens(text: string) {
  return [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].map(match => ({
    value: match[0].normalize('NFC').toLowerCase().replace(/ё/g, 'е'),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export function createLyricSearch(documents: Iterable<LyricSearchDocument>) {
  const index = new Map<string, { hit: Omit<LyricSearchHit, 'start' | 'end'>; words: ReturnType<typeof tokens> }[]>();
  let indexedTracks = 0;
  for (const { trackId, recordingId, offsetMs, lyrics } of documents) {
    const clean = sanitizeLyrics(lyrics);
    const lines = clean.status === 'synced' ? clean.lines : clean.plain.split(/\r?\n/).map(text => ({ text, t: null }));
    let indexed = false;
    for (const { text, t } of lines) {
      const words = tokens(text);
      if (!words.length) continue;
      indexed = true;
      const line = { words, hit: { trackId, recordingId, text, position: t === null ? null : Math.max(0, t - offsetMs / 1000) } };
      for (const word of new Set(words.map(token => token.value))) {
        const bucket = index.get(word);
        if (bucket) bucket.push(line);
        else index.set(word, [line]);
      }
    }
    if (indexed) indexedTracks++;
  }
  return {
    indexedTracks,
    find(query: string, limit = 100): LyricSearchHit[] {
      const phrase = tokens(query).map(token => token.value);
      if (!phrase.length) return [];
      const matches = new Map<string, LyricSearchHit>();
      for (const { words, hit } of index.get(phrase[0]) ?? []) {
        if (matches.has(hit.trackId)) continue;
        const index = words.findIndex((_, i) => phrase.every((word, j) => words[i + j]?.value === word));
        if (index < 0) continue;
        matches.set(hit.trackId, { ...hit, start: words[index].start, end: words[index + phrase.length - 1].end });
        if (matches.size === limit) break;
      }
      return [...matches.values()];
    },
  };
}
