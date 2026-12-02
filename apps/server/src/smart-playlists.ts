import type { TrackDTO } from './library.ts';

export interface SmartRules {
  genre?: string;
  yearFrom?: number;
  yearTo?: number;
  liked?: boolean;
  minPlays?: number;
  notPlayedDays?: number;
  bpmMin?: number;
  bpmMax?: number;
  energyMin?: number;
  energyMax?: number;
  camelot?: string[];
  minRhythm?: number;
  lufsMin?: number;
  lufsMax?: number;
}

export interface SmartPlaylistPreset {
  id: string;
  name: string;
  description: string;
  rules: SmartRules;
}

export const SMART_PLAYLIST_PRESETS: SmartPlaylistPreset[] = [
  {
    id: 'preset-workout',
    name: 'Зал / Бег 135–175 BPM',
    description: 'Энергичные треки с высоким темпом для тренировок',
    rules: { bpmMin: 135, bpmMax: 175, energyMin: 0.5 },
  },
  {
    id: 'preset-night-chill',
    name: 'Ночной чилл < 100 BPM',
    description: 'Спокойные композиции с мягким темпом',
    rules: { bpmMax: 100, energyMax: 0.55 },
  },
  {
    id: 'preset-forgotten-likes',
    name: 'Забытые лайки 60+ дней',
    description: 'Любимые треки, которые не включались больше 60 дней',
    rules: { liked: true, notPlayedDays: 60 },
  },
  {
    id: 'preset-dj-ready',
    name: 'Готово к идеальному сведению',
    description: 'Проанализированные треки с устойчивым ритмом для клубного микса',
    rules: { minRhythm: 0.45, bpmMin: 80, bpmMax: 165 },
  },
];

const ALLOWED_RULE_KEYS = new Set([
  'genre', 'yearFrom', 'yearTo', 'liked', 'minPlays', 'notPlayedDays',
  'bpmMin', 'bpmMax', 'energyMin', 'energyMax', 'camelot', 'minRhythm', 'lufsMin', 'lufsMax',
]);

const finiteIn = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

export function validateSmartRules(value: unknown): SmartRules {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Неверные правила плейлиста');
  const rules = value as SmartRules;
  if (Object.keys(rules).some(key => !ALLOWED_RULE_KEYS.has(key))
    || (rules.genre !== undefined && (typeof rules.genre !== 'string' || rules.genre.length > 100))
    || (rules.liked !== undefined && typeof rules.liked !== 'boolean')
    || [rules.yearFrom, rules.yearTo, rules.minPlays, rules.notPlayedDays].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0 || n > 1000000))
    || (rules.yearFrom !== undefined && rules.yearTo !== undefined && rules.yearFrom > rules.yearTo)
    || (rules.bpmMin !== undefined && !finiteIn(rules.bpmMin, 20, 400))
    || (rules.bpmMax !== undefined && !finiteIn(rules.bpmMax, 20, 400))
    || (rules.bpmMin !== undefined && rules.bpmMax !== undefined && rules.bpmMin > rules.bpmMax)
    || (rules.energyMin !== undefined && !finiteIn(rules.energyMin, 0, 1))
    || (rules.energyMax !== undefined && !finiteIn(rules.energyMax, 0, 1))
    || (rules.energyMin !== undefined && rules.energyMax !== undefined && rules.energyMin > rules.energyMax)
    || (rules.minRhythm !== undefined && !finiteIn(rules.minRhythm, 0, 1))
    || (rules.lufsMin !== undefined && !finiteIn(rules.lufsMin, -60, 0))
    || (rules.lufsMax !== undefined && !finiteIn(rules.lufsMax, -60, 0))
    || (rules.lufsMin !== undefined && rules.lufsMax !== undefined && rules.lufsMin > rules.lufsMax)
    || (rules.camelot !== undefined && (!Array.isArray(rules.camelot) || rules.camelot.length > 24 || rules.camelot.some(c => typeof c !== 'string' || !/^(?:[1-9]|1[0-2])[AB]$/i.test(c))))
  ) throw Error('Неверные правила плейлиста');
  return rules;
}

export function matchesSmartRules(
  track: Pick<TrackDTO, 'genre' | 'year' | 'reaction' | 'playCount' | 'lastPlayedAt'> & { analysis?: TrackDTO['analysis'] },
  rules: SmartRules,
  now = Date.now(),
): boolean {
  const a = track.analysis;
  const hasBpm = typeof a?.bpm === 'number' && Number.isFinite(a.bpm);
  const hasEnergy = typeof a?.energy === 'number' && Number.isFinite(a.energy);
  const hasRhythm = typeof a?.rhythm === 'number' && Number.isFinite(a.rhythm);
  const hasLufs = typeof a?.lufs === 'number' && Number.isFinite(a.lufs);
  return (!rules.genre || track.genre.toLocaleLowerCase('ru').includes(rules.genre.toLocaleLowerCase('ru')))
    && (rules.yearFrom === undefined || (track.year !== null && track.year >= rules.yearFrom))
    && (rules.yearTo === undefined || (track.year !== null && track.year <= rules.yearTo))
    && (rules.liked === undefined || (track.reaction > 0) === rules.liked)
    && (rules.minPlays === undefined || track.playCount >= rules.minPlays)
    && (rules.notPlayedDays === undefined || track.lastPlayedAt === null || now - track.lastPlayedAt >= rules.notPlayedDays * 86400000)
    && (rules.bpmMin === undefined || (hasBpm && a!.bpm! >= rules.bpmMin))
    && (rules.bpmMax === undefined || (hasBpm && a!.bpm! <= rules.bpmMax))
    && (rules.energyMin === undefined || (hasEnergy && a!.energy! >= rules.energyMin))
    && (rules.energyMax === undefined || (hasEnergy && a!.energy! <= rules.energyMax))
    && (!rules.camelot?.length || (typeof a?.camelot === 'string' && rules.camelot.some(c => c.toUpperCase() === a.camelot!.toUpperCase())))
    && (rules.minRhythm === undefined || (hasRhythm && a!.rhythm! >= rules.minRhythm))
    && (rules.lufsMin === undefined || (hasLufs && a!.lufs! >= rules.lufsMin))
    && (rules.lufsMax === undefined || (hasLufs && a!.lufs! <= rules.lufsMax));
}

export function duplicateValues(rows: { id: string; play_count: number; skip_count: number; last_played_at: number | null; reaction: number }[]) {
  if (rows.length < 2) throw Error('Дубликаты не найдены');
  const keep = [...rows].sort((a, b) => b.play_count - a.play_count || a.id.localeCompare(b.id))[0].id;
  return { keep, playCount: rows.reduce((n, row) => n + row.play_count, 0), skipCount: rows.reduce((n, row) => n + row.skip_count, 0),
    lastPlayedAt: Math.max(0, ...rows.map(row => row.last_played_at ?? 0)) || null,
    reaction: rows.some(row => row.reaction > 0) ? 1 : rows.some(row => row.reaction < 0) ? -1 : 0 };
}

const LOSSLESS_CODECS = new Set(['flac', 'alac', 'wav', 'aiff', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'wv', 'ape']);
const normText = (s: string) => s.toLocaleLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();

export interface FuzzyDuplicateGroup {
  key: string;
  recommendedKeepId: string;
  tracks: TrackDTO[];
}

export function findFuzzyDuplicates(dtos: TrackDTO[], hashOf: (id: string) => string): FuzzyDuplicateGroup[] {
  const buckets = new Map<string, TrackDTO[]>();
  for (const t of dtos) {
    const title = normText(t.title);
    const artist = normText(t.artist);
    if (!title) continue;
    const key = `${artist}|${title}`;
    let list = buckets.get(key);
    if (!list) { list = []; buckets.set(key, list); }
    list.push(t);
  }
  const out: FuzzyDuplicateGroup[] = [];
  for (const [key, list] of buckets) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.duration - b.duration);
    const clusters: TrackDTO[][] = [];
    let current: TrackDTO[] = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      if (Math.abs(sorted[i].duration - current[0].duration) <= 4) {
        current.push(sorted[i]);
      } else {
        if (current.length >= 2) clusters.push(current);
        current = [sorted[i]];
      }
    }
    if (current.length >= 2) clusters.push(current);
    for (const cluster of clusters) {
      // Skip clusters whose tracks are all exact hash duplicates (already in exact `groups`).
      const hashes = new Set(cluster.map((t) => hashOf(t.id)));
      if (hashes.size === 1 && /^[a-f0-9]{64}$/.test([...hashes][0])) continue;
      const qualityScore = (t: TrackDTO) => {
        const codec = (t.codec ?? '').toLowerCase();
        const lossless = LOSSLESS_CODECS.has(codec) ? 10_000_000 : 0;
        const bitrate = t.bitrate ?? 0;
        const sr = t.sampleRate ?? 0;
        const local = t.provider === 'local' ? 1000 : 0;
        return lossless + bitrate + sr / 100 + local + t.playCount * 10;
      };
      const recommendedKeepId = [...cluster].sort((a, b) => qualityScore(b) - qualityScore(a) || a.id.localeCompare(b.id))[0].id;
      out.push({ key, recommendedKeepId, tracks: cluster });
    }
  }
  return out;
}
