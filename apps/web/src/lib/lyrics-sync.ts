import type { Lyrics } from './api.ts';

export type TimedWordLine = NonNullable<Lyrics['wordLines']>[number];

const HEADER_RE = /^\s*\[[a-z]+:[^\]]*\]\s*$/i;
const LEADING_STAMPS_RE = /^((?:\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+)\s*(.*)$/;
const STAMP_RE = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
const WORD_STAMP_RE = /<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>/g;

function parseSeconds(minutes: string, sec: string): number {
  return Number(minutes) * 60 + Number(sec.replace(':', '.'));
}

export function formatLrcStamp(seconds: number, word = false): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const value = `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
  return word ? `<${value}>` : `[${value}]`;
}

/** Estimates per-word karaoke intervals for any lyric line without explicit word timestamps. */
export function estimateLyricWords(
  line: Lyrics['lines'][number],
  next: number | undefined,
  duration: number,
): TimedWordLine {
  if (line.words?.length) return { ...line, words: line.words };
  const tokens = line.text.match(/\s*\S+\s*/gu) ?? [];
  const weights = tokens.map((token) => Math.max(1, [...token.trim()].length));
  const weight = weights.reduce((sum, length) => sum + length, 0);
  const boundary = next ?? (duration > line.t ? duration : Infinity);
  const span = Math.min(boundary - line.t, Math.max(0.65, tokens.length * 0.62));
  if (!weight || span <= 0) return { ...line, words: [] };
  let time = line.t;
  const words = tokens.map((text, index) => {
    const t = time;
    time += (span * weights[index]) / weight;
    return { t, end: time, text };
  });
  return { ...line, words };
}

/** Parses LRC lines (with optional `<mm:ss.xx>` word stamps) into sorted timed lines. */
export function parseLrcLines(text: string): Lyrics['lines'] {
  const out: Lyrics['lines'] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || HEADER_RE.test(rawLine)) continue;
    const match = LEADING_STAMPS_RE.exec(rawLine);
    if (!match) continue;
    const stamps = [...match[1].matchAll(STAMP_RE)];
    if (!stamps.length) continue;

    const body = match[2];
    const cleanText = body.replace(WORD_STAMP_RE, '').replace(/\s+/g, ' ').trim();
    for (const stamp of stamps) {
      const t = parseSeconds(stamp[1], stamp[2]);
      if (Number.isFinite(t)) {
        out.push({ t, text: cleanText });
      }
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/**
 * Builds word-synced lines for translated or romanized lyrics.
 * Uses the variant's own `[mm:ss.xx]` LRC timestamps when present, or aligns
 * line-by-line with the original synced `baseLines` timestamps.
 */
export function buildVariantWordLines(
  variantText: string,
  baseLines: Lyrics['lines'],
  duration: number,
): { synced: boolean; lines: TimedWordLine[] } {
  const parsed = parseLrcLines(variantText);
  if (parsed.length > 0) {
    return {
      synced: true,
      lines: parsed.map((line, idx) => estimateLyricWords(line, parsed[idx + 1]?.t, duration)),
    };
  }

  if (!baseLines.length) {
    return { synced: false, lines: [] };
  }

  const rawLines = variantText
    .split(/\r?\n/)
    .filter((line) => !HEADER_RE.test(line));

  // Direct 1:1 row mapping when total line count matches (preserves empty instrumental rows).
  if (rawLines.length === baseLines.length) {
    const mapped = baseLines.map((base, idx) => {
      const clean = rawLines[idx].replace(WORD_STAMP_RE, '').trim();
      return estimateLyricWords({ t: base.t, text: clean }, baseLines[idx + 1]?.t, duration);
    });
    return { synced: true, lines: mapped };
  }

  // Fallback: map non-empty variant lines 1:1 onto non-empty base lines.
  const nonEmptyVariant = rawLines.map((l) => l.replace(WORD_STAMP_RE, '').trim()).filter(Boolean);
  const nonEmptyBase = baseLines.filter((l) => l.text.trim().length > 0);
  if (!nonEmptyVariant.length || !nonEmptyBase.length) {
    return { synced: false, lines: [] };
  }

  const pairedCount = Math.min(nonEmptyVariant.length, nonEmptyBase.length);
  const lines: TimedWordLine[] = [];
  for (let i = 0; i < pairedCount; i++) {
    const base = nonEmptyBase[i];
    const nextT = nonEmptyBase[i + 1]?.t;
    lines.push(estimateLyricWords({ t: base.t, text: nonEmptyVariant[i] }, nextT, duration));
  }
  return { synced: lines.length > 0, lines };
}

/** Finds the closest synced secondary line (translation/romanized) for Dual mode. */
export function matchSecondaryLine(
  baseLine: { t: number },
  index: number,
  secondaryLines: TimedWordLine[],
): TimedWordLine | undefined {
  if (!secondaryLines.length) return undefined;
  const direct = secondaryLines[index];
  if (direct && Math.abs(direct.t - baseLine.t) <= 1.2) return direct;
  let best: TimedWordLine | undefined;
  let bestDiff = 1.2;
  for (const cand of secondaryLines) {
    const diff = Math.abs(cand.t - baseLine.t);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = cand;
    }
  }
  return best;
}

/** Attaches timestamps from the original LRC text to a plain translation/romanization text. */
export function copyTimestampsFromOriginal(originalLrc: string, plainVariant: string): string {
  const origLines = originalLrc.split(/\r?\n/).filter((l) => !HEADER_RE.test(l));
  const timedOrig = origLines.filter((l) => LEADING_STAMPS_RE.test(l) && l.replace(LEADING_STAMPS_RE, '$2').trim().length > 0);
  const variantLines = plainVariant.split(/\r?\n/).map((l) => l.replace(LEADING_STAMPS_RE, '$2').trim()).filter(Boolean);
  if (!timedOrig.length || !variantLines.length) return plainVariant;

  const stamped: string[] = [];
  let vi = 0;
  for (const orig of origLines) {
    const m = LEADING_STAMPS_RE.exec(orig);
    if (!m) continue;
    const prefix = m[1].trim();
    const body = m[2].replace(WORD_STAMP_RE, '').trim();
    if (!body) {
      stamped.push(prefix);
      continue;
    }
    if (vi < variantLines.length) {
      stamped.push(`${prefix}${variantLines[vi++]}`);
    }
  }
  while (vi < variantLines.length) {
    stamped.push(variantLines[vi++]);
  }
  return stamped.join('\n');
}

/** Shifts all `[mm:ss.xx]` and `<mm:ss.xx>` timestamps in LRC text by `deltaSeconds`. */
export function shiftLrcTimestamps(text: string, deltaSeconds: number): string {
  return text
    .replace(STAMP_RE, (_, m, s) => formatLrcStamp(Math.max(0, parseSeconds(m, s) + deltaSeconds), false))
    .replace(WORD_STAMP_RE, (_, m, s) => formatLrcStamp(Math.max(0, parseSeconds(m, s) + deltaSeconds), true));
}

// --- Multi-script romanization preserving LRC timestamps ---

const CYRILLIC_MAP: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  є: 'ye', і: 'i', ї: 'yi', ґ: 'g', ў: 'w',
};

const GREEK_MAP: Record<string, string> = {
  α: 'a', ά: 'a', β: 'v', γ: 'g', δ: 'd', ε: 'e', έ: 'e', ζ: 'z', η: 'i', ή: 'i',
  θ: 'th', ι: 'i', ί: 'i', ϊ: 'i', ΐ: 'i', κ: 'k', λ: 'l', μ: 'm', ν: 'n', ξ: 'x',
  ο: 'o', ό: 'o', π: 'p', ρ: 'r', σ: 's', ς: 's', τ: 't', υ: 'y', ύ: 'y', ϋ: 'y',
  φ: 'f', χ: 'ch', ψ: 'ps', ω: 'o', ώ: 'o',
};

const HANGUL_INITIAL = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const HANGUL_MEDIAL = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const HANGUL_FINAL = ['', 'k', 'k', 'ks', 'n', 'nj', 'nh', 't', 'l', 'lk', 'lm', 'lb', 'ls', 'lt', 'lp', 'lh', 'm', 'p', 'ps', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 'h'];

const KANA_DIGRAPHS: Record<string, string> = {
  きゃ: 'kya', きゅ: 'kyu', きょ: 'kyo', しゃ: 'sha', しゅ: 'shu', しょ: 'sho',
  ちゃ: 'cha', ちゅ: 'chu', ちょ: 'cho', にゃ: 'nya', にゅ: 'nyu', にょ: 'nyo',
  ひゃ: 'hya', ひゅ: 'hyu', ひょ: 'hyo', みゃ: 'mya', みゅ: 'myu', みょ: 'myo',
  りゃ: 'rya', りゅ: 'ryu', りょ: 'ryo', ぎゃ: 'gya', ぎゅ: 'gyu', ぎょ: 'gyo',
  じゃ: 'ja', じゅ: 'ju', じょ: 'jo', びゃ: 'bya', びゅ: 'byu', びょ: 'byo',
  ぴゃ: 'pya', ぴゅ: 'pyu', ぴょ: 'pyo',
  キャ: 'kya', キュ: 'kyu', キョ: 'kyo', シャ: 'sha', シュ: 'shu', ショ: 'sho',
  チャ: 'cha', チュ: 'chu', チョ: 'cho', ニャ: 'nya', ニュ: 'nyu', ニョ: 'nyo',
  ヒャ: 'hya', ヒュ: 'hyu', ヒョ: 'hyo', ミャ: 'mya', ミュ: 'myu', ミョ: 'myo',
  リャ: 'rya', リュ: 'ryu', リョ: 'ryo', ギャ: 'gya', ギュ: 'gyu', ギョ: 'gyo',
  ジャ: 'ja', ジュ: 'ju', ジョ: 'jo', ビャ: 'bya', ビュ: 'byu', ビョ: 'byo',
  ピャ: 'pya', ピュ: 'pyu', ピョ: 'pyo',
};

const KANA_MONO: Record<string, string> = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o', か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so', た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no', は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo', や: 'ya', ゆ: 'yu', よ: 'yo',
  ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro', わ: 'wa', を: 'o', ん: 'n',
  が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go', ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do', ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
  ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o',
  ア: 'a', イ: 'i', ウ: 'u', エ: 'e', オ: 'o', カ: 'ka', キ: 'ki', ク: 'ku', ケ: 'ke', コ: 'ko',
  サ: 'sa', シ: 'shi', ス: 'su', セ: 'se', ソ: 'so', タ: 'ta', チ: 'chi', ツ: 'tsu', テ: 'te', ト: 'to',
  ナ: 'na', ニ: 'ni', ヌ: 'nu', ネ: 'ne', ノ: 'no', ハ: 'ha', ヒ: 'hi', フ: 'fu', ヘ: 'he', ホ: 'ho',
  マ: 'ma', ミ: 'mi', ム: 'mu', メ: 'me', モ: 'mo', ヤ: 'ya', ユ: 'yu', ヨ: 'yo',
  ラ: 'ra', リ: 'ri', ル: 'ru', レ: 're', ロ: 'ro', ワ: 'wa', ヲ: 'o', ン: 'n',
  ガ: 'ga', ギ: 'gi', グ: 'gu', ゲ: 'ge', ゴ: 'go', ザ: 'za', ジ: 'ji', ズ: 'zu', ゼ: 'ze', ゾ: 'zo',
  ダ: 'da', ヂ: 'ji', ヅ: 'zu', デ: 'de', ド: 'do', バ: 'ba', ビ: 'bi', ブ: 'bu', ベ: 'be', ボ: 'bo',
  パ: 'pa', ピ: 'pi', プ: 'pu', ペ: 'pe', ポ: 'po',
  ァ: 'a', ィ: 'i', ゥ: 'u', ェ: 'e', ォ: 'o', ヴ: 'vu',
};

function romanizePlainSegment(segment: string): string {
  let out = '';
  let lastVowel = '';
  const chars = [...segment];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const code = ch.codePointAt(0)!;

    // Korean Hangul syllable decomposition
    if (code >= 0xac00 && code <= 0xd7a3) {
      const s = code - 0xac00;
      const ini = Math.floor(s / (21 * 28));
      const med = Math.floor((s % (21 * 28)) / 28);
      const fin = s % 28;
      const rom = `${HANGUL_INITIAL[ini]}${HANGUL_MEDIAL[med]}${HANGUL_FINAL[fin]}`;
      out += rom;
      lastVowel = '';
      continue;
    }

    // Japanese Kana gemination (っ / ッ)
    if (ch === 'っ' || ch === 'ッ') {
      const next = chars[i + 1] ? (KANA_DIGRAPHS[chars[i + 1] + (chars[i + 2] ?? '')] ?? KANA_MONO[chars[i + 1]]) : '';
      if (next && /^[a-z]/i.test(next)) out += next[0];
      continue;
    }

    // Japanese long vowel mark (ー)
    if (ch === 'ー') {
      if (lastVowel) out += lastVowel;
      continue;
    }

    // Japanese digraphs
    if (i + 1 < chars.length) {
      const di = KANA_DIGRAPHS[ch + chars[i + 1]];
      if (di) {
        out += di;
        lastVowel = /[aeiou]$/.test(di) ? di[di.length - 1] : '';
        i++;
        continue;
      }
    }

    const mono = KANA_MONO[ch];
    if (mono) {
      out += mono;
      lastVowel = /[aeiou]$/.test(mono) ? mono[mono.length - 1] : '';
      continue;
    }

    const lower = ch.toLowerCase();
    const mapped = CYRILLIC_MAP[lower] ?? GREEK_MAP[lower];
    if (mapped !== undefined) {
      out += ch === lower ? mapped : mapped.charAt(0).toUpperCase() + mapped.slice(1);
      lastVowel = '';
      continue;
    }

    out += ch;
    lastVowel = '';
  }
  return out;
}

/**
 * Transliterates Cyrillic, Japanese Kana, Korean Hangul, and Greek lyrics into Latin
 * while keeping `[mm:ss.xx]` line stamps, `<mm:ss.xx>` word stamps, and LRC headers intact.
 */
export function romanizeLyrics(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim() || HEADER_RE.test(line)) return line;
      const m = LEADING_STAMPS_RE.exec(line);
      const prefix = m ? m[1] : '';
      const body = m ? m[2] : line;
      // Preserve inline <...> word stamps while romanizing text chunks between them.
      const romanizedBody = body
        .split(/(<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>)/g)
        .map((part) => (/^<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>$/.test(part) ? part : romanizePlainSegment(part)))
        .join('');
      return prefix ? `${prefix}${romanizedBody}` : romanizedBody;
    })
    .join('\n');
}
