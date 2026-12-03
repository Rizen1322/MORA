import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANALYZER_VERSION,
  DEFAULT_AUTOMIX_SETTINGS,
  finalistSpans,
  planTransition,
  tempoRelation,
  renderTransitionOffline,
  type OfflineRender,
  type PlannerTrack,
  type StereoPcm,
  type TransitionPlan,
} from '../packages/core/src/index.ts';
import { extractDjFeatures, type DjTrackFeatures } from '../packages/core/src/mir/dj-features.ts';
import {
  DJ_LAB_STYLES,
  chooseDjLabTransition,
  planDjLabTransition,
  type DjLabStyleId,
  type DjLabTrack,
} from '../packages/core/src/plan/dj-lab.ts';
import { inspectAudio } from './audition-audio-check.ts';
import { decode, loadTracks, pt, type Track } from './audition-creative-transitions.ts';
import { assertOutputOutsideProfile } from './audition-output-path.ts';

const SR = 44100;
const PRE = 6;
const POST = 6;
const DEFAULT_DATA_DIR = 'C:/Users/aivaz/AppData/Local/MORA/data';
const DEFAULT_FFMPEG = 'F:/вин/ПРОЕКТЫ/music/apps/desktop-tauri/build/ffmpeg/ffmpeg.exe';
const DEFAULT_OUT = 'data-bench-results/dj-meat-lab-2026-11-30';

interface CachedPcmEntry {
  file: string;
  sampleRate: number;
  totalFrames: number;
}

function scanCachedPcm(dataDir: string): Map<string, CachedPcmEntry> {
  const map = new Map<string, CachedPcmEntry>();
  for (const sub of ['cache/pcm', 'session-cache/pcm']) {
    const dir = path.join(dataDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      const m = /^([a-f0-9]{64})_(\d+)\.f32$/i.exec(f);
      if (!m) continue;
      const file = path.join(dir, f);
      const size = fs.statSync(file).size;
      const sr = Number(m[2]);
      if (size >= 8 && (sr === 44100 || sr === 48000)) {
        map.set(m[1].toLowerCase(), { file, sampleRate: sr, totalFrames: Math.floor(size / 8) });
      }
    }
  }
  return map;
}

function readCachedPcm(entry: CachedPcmEntry, startSec: number, endSec: number): StereoPcm {
  const sr = entry.sampleRate;
  const startFrame = Math.max(0, Math.min(entry.totalFrames, Math.floor(startSec * sr)));
  const endFrame = Math.max(startFrame + 1, Math.min(entry.totalFrames, Math.ceil(endSec * sr)));
  const frames = endFrame - startFrame;
  const buf = Buffer.allocUnsafe(frames * 8);
  const fd = fs.openSync(entry.file, 'r');
  try {
    const bytesRead = fs.readSync(fd, buf, 0, frames * 8, startFrame * 8);
    const n = Math.floor(bytesRead / 8);
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      L[i] = buf.readFloatLE(i * 8);
      R[i] = buf.readFloatLE(i * 8 + 4);
    }
    return { L, R, sampleRate: sr };
  } finally {
    fs.closeSync(fd);
  }
}

function encodeWav(L: Float32Array, R: Float32Array, sampleRate: number): Buffer {
  const out = Buffer.alloc(44 + L.length * 4);
  out.write('RIFF', 0);
  out.writeUInt32LE(out.length - 8, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(2, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 4, 28);
  out.writeUInt16LE(4, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(L.length * 4, 40);
  for (let i = 0; i < L.length; i++) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))), 44 + i * 4);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))), 46 + i * 4);
  }
  return out;
}

const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function arg(key: string, fallback: string): string {
  const i = process.argv.indexOf(key);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`Missing ${key}`);
  return v;
}

function ptNoVocals(t: Track): PlannerTrack {
  const base = pt(t);
  return {
    ...base,
    analysis: base.analysis ? { ...base.analysis, vocalActivity: undefined } : null,
  };
}

function toDjTrack(t: Track, dj?: DjTrackFeatures): DjLabTrack {
  return { ...ptNoVocals(t), dj };
}

function trackLabel(t: Track): string {
  const bpm = t.analysis?.beat?.bpm ? `${t.analysis.beat.bpm.toFixed(1)} BPM` : '? BPM';
  const cam = t.analysis?.key?.camelot || '?';
  return `${t.artist} — ${t.title} (${bpm}, ${cam})`;
}

function decodeFull(file: string, duration: number, ffmpeg: string): StereoPcm {
  const buf = execFileSync(
    ffmpeg,
    ['-v', 'error', '-i', file, '-t', String(duration), '-ac', '2', '-ar', String(SR), '-f', 'f32le', 'pipe:1'],
    { maxBuffer: 512 * 1024 * 1024, windowsHide: true, timeout: 120_000 },
  );
  if (!buf.length || buf.length % 8) throw new Error(`Incomplete stereo PCM for ${file}`);
  const n = buf.length / 8;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    L[i] = buf.readFloatLE(i * 8);
    R[i] = buf.readFloatLE(i * 8 + 4);
  }
  return { L, R, sampleRate: SR };
}

function loadOrComputeFeatures(
  tracks: Track[],
  pcmCache: Map<string, CachedPcmEntry>,
  ffmpeg: string,
  cachePath: string,
): { features: Map<string, DjTrackFeatures>; readableTracks: Track[] } {
  let rawCache: Record<string, DjTrackFeatures> = {};
  if (fs.existsSync(cachePath)) {
    try {
      rawCache = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, DjTrackFeatures>;
    } catch {
      rawCache = {};
    }
  }
  const map = new Map<string, DjTrackFeatures>();
  const readableTracks: Track[] = [];
  let computed = 0;
  let ffmpegBroken = false;
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    const cachedPcm = pcmCache.get(t.hash);
    if (!cachedPcm && ffmpegBroken) continue;

    const cached = rawCache[t.hash];
    if (cached && cached.rate > 0 && Array.isArray(cached.drops) && Array.isArray(cached.safeLoops)) {
      map.set(t.hash, cached);
      if (cachedPcm || fs.existsSync(t.file)) readableTracks.push(t);
      continue;
    }
    process.stdout.write(`[MIR 2.0] (${i + 1}/${tracks.length}) Extracting ${t.artist} — ${t.title}...`);
    try {
      const dur = Math.min(t.duration, t.analysis.duration);
      const pcm = cachedPcm ? readCachedPcm(cachedPcm, 0, dur) : decodeFull(t.file, dur, ffmpeg);
      const feat = extractDjFeatures(pcm, t.analysis);
      rawCache[t.hash] = feat;
      map.set(t.hash, feat);
      readableTracks.push(t);
      computed++;
      console.log(` ok [${cachedPcm ? `cached ${pcm.sampleRate}Hz` : 'ffmpeg'}] (drops=${feat.drops.length}, loops=${feat.safeLoops.length})`);
      if (computed % 10 === 0) {
        fs.writeFileSync(cachePath, JSON.stringify(rawCache));
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (msg.includes('3221225794') || msg.includes('0xc0000142') || msg.includes('Command failed')) {
        ffmpegBroken = true;
      }
      console.log(` SKIP (${msg.slice(0, 80)})`);
    }
  }
  if (computed > 0 || !fs.existsSync(cachePath)) {
    fs.writeFileSync(cachePath, JSON.stringify(rawCache));
  }
  return { features: map, readableTracks };
}

/** Shifts all absolute source-second fields (`aExit`, `bEntry`, `loopA`, `loopB`, `tapeStopA`, `backspinA`) for decoded windows. */
export function shiftPlanForWindows(plan: TransitionPlan, startA: number, startB: number): TransitionPlan {
  return {
    ...plan,
    aExit: plan.aExit - startA,
    bEntry: plan.bEntry - startB,
    loopA: plan.loopA
      ? {
          ...plan.loopA,
          start: plan.loopA.start - startA,
          end: plan.loopA.end - startA,
          until: plan.loopA.until - startA,
          roll: plan.loopA.roll?.map((x) => ({ ...x, at: x.at - startA })),
        }
      : undefined,
    loopB: plan.loopB
      ? {
          ...plan.loopB,
          start: plan.loopB.start - startB,
          end: plan.loopB.end - startB,
          until: plan.loopB.until - startB,
        }
      : undefined,
    tapeStopA: plan.tapeStopA
      ? {
          ...plan.tapeStopA,
          start: plan.tapeStopA.start - startA,
          end: plan.tapeStopA.end - startA,
        }
      : undefined,
    backspinA: plan.backspinA
      ? {
          ...plan.backspinA,
          start: plan.backspinA.start - startA,
          end: plan.backspinA.end - startA,
        }
      : undefined,
  };
}

function computeWindowBounds(plan: TransitionPlan, durA: number, durB: number, sr: number): {
  startA: number;
  endA: number;
  startB: number;
  endB: number;
} {
  const spans = finalistSpans([plan]);
  const bsReach = plan.backspinA
    ? plan.backspinA.start - (plan.backspinA.end - plan.backspinA.start) * (1 + (plan.backspinA.maxSpeed - 1) / 3) - 0.2
    : Infinity;
  const startA =
    Math.floor(
      Math.max(
        0,
        Math.min(
          spans.a[0],
          plan.aExit - PRE,
          plan.loopA ? plan.loopA.start - plan.loopA.crossfade - 0.1 : Infinity,
          plan.tapeStopA ? plan.tapeStopA.start - 0.1 : Infinity,
          bsReach,
        ),
      ) * sr,
    ) / sr;
  const endA = Math.min(
    durA,
    Math.max(spans.a[1], plan.loopA?.end ?? 0, plan.tapeStopA?.end ?? 0, plan.backspinA?.end ?? 0) + 0.2,
  );
  const startB =
    Math.floor(
      Math.max(
        0,
        Math.min(
          spans.b[0],
          plan.bEntry - 0.1,
          plan.loopB ? plan.loopB.start - plan.loopB.crossfade - 0.1 : Infinity,
        ),
      ) * sr,
    ) / sr;
  const endB = Math.min(durB, Math.max(spans.b[1], (plan.loopB?.end ?? 0) + POST + 0.5) + 0.2);
  return { startA, endA, startB, endB };
}

function readWindow(
  t: Track,
  startSec: number,
  endSec: number,
  pcmCache: Map<string, CachedPcmEntry>,
  ffmpeg: string,
  sr: number,
): StereoPcm {
  const cached = pcmCache.get(t.hash);
  if (cached && cached.sampleRate === sr) {
    return readCachedPcm(cached, startSec, endSec);
  }
  return decode(t.file, startSec, endSec, ffmpeg, sr);
}

function windowRmsDb(L: Float32Array, R: Float32Array, fromFrame: number, toFrame: number): number {
  const lo = Math.max(0, Math.min(L.length, fromFrame));
  const hi = Math.max(lo + 1, Math.min(L.length, toFrame));
  let sum = 0;
  for (let i = lo; i < hi; i++) {
    sum += 0.5 * (L[i] * L[i] + R[i] * R[i]);
  }
  const rms = Math.sqrt(sum / (hi - lo));
  return Math.round(20 * Math.log10(Math.max(1e-6, rms)) * 100) / 100;
}

function renderAndVerify(
  a: Track,
  b: Track,
  plan: TransitionPlan,
  pcmCache: Map<string, CachedPcmEntry>,
  ffmpeg: string,
): { render: OfflineRender; peak: number; sampleRate: number; preRmsDb: number; postRmsDb: number; handoffJumpDb: number } {
  if (plan.vocalA || plan.vocalB || plan.voiceEcho || plan.automation.some((l) => l.lane === 'voiceEcho')) {
    throw new Error('Stemless audition cannot use vocal-only lanes');
  }
  const srA = pcmCache.get(a.hash)?.sampleRate ?? SR;
  const srB = pcmCache.get(b.hash)?.sampleRate ?? SR;
  const sr = srA === srB ? srA : SR;
  const { startA, endA, startB, endB } = computeWindowBounds(plan, a.duration, b.duration, sr);
  const pcmA = readWindow(a, startA, endA, pcmCache, ffmpeg, sr);
  const pcmB = readWindow(b, startB, endB, pcmCache, ffmpeg, sr);
  const shifted = shiftPlanForWindows(plan, startA, startB);
  const render = renderTransitionOffline(pcmA, pcmB, shifted, PRE, POST);
  const check = inspectAudio(render.L, render.R, sr);
  if (
    render.transitionStartFrame < 0 ||
    !render.events.some((e) => e.type === 'transitionEnd' && !e.forced) ||
    render.events.some((e) => e.type === 'fallback' || e.type === 'transitionAborted') ||
    render.metrics.underruns > 0 ||
    !check.finite ||
    check.peak >= 1.0 ||
    render.metrics.maxLimiterReductionDb > 4 ||
    check.longestSilence >= 1.0
  ) {
    throw new Error(`QC failed: ${JSON.stringify({ ...render.metrics, ...check, events: render.events.map((e) => e.type) })}`);
  }
  const swapFrame = render.transitionStartFrame + Math.round(shifted.swapAt * sr);
  const preRmsDb = windowRmsDb(render.L, render.R, swapFrame - Math.round(2 * sr), swapFrame - Math.round(0.1 * sr));
  const postRmsDb = windowRmsDb(render.L, render.R, swapFrame + Math.round(0.1 * sr), swapFrame + Math.round(2 * sr));
  const handoffJumpDb = Math.round((postRmsDb - preRmsDb) * 100) / 100;
  return { render, peak: check.peak, sampleRate: sr, preRmsDb, postRmsDb, handoffJumpDb };
}

interface AuditionEntry {
  fromLabel: string;
  toLabel: string;
  fromHash: string;
  toHash: string;
  beforeFile: string;
  afterFile: string;
  beforeMethod: string;
  beforeReasons: string[];
  afterStyle: DjLabStyleId;
  afterReasons: string[];
  directorReasons?: string[];
  beforeMetrics: Record<string, number>;
  afterMetrics: Record<string, number>;
}

interface StyleSection {
  id: DjLabStyleId;
  category: 'upgraded' | 'new';
  name: string;
  description: string;
  candidateCount: number;
  entries: AuditionEntry[];
  skipReason?: string;
}

function buildDirectorSequence(
  tracks: Track[],
  features: Map<string, DjTrackFeatures>,
): { seq: Track[]; plans: TransitionPlan[]; styles: DjLabStyleId[] } {
  // Pick a diverse 6-track chain maximizing style variety across BPMs/keys/energies
  const usable = tracks.filter((t) => {
    const b = t.analysis.beat;
    return b?.stable && b.confidence >= 0.65 && (b.downbeatConfidence >= 0.5 || (b.confidence >= 0.9 && b.downbeatConfidence >= 0.15)) && features.has(t.hash);
  });
  if (usable.length < 2) return { seq: [], plans: [], styles: [] };

  let bestChain: { seq: Track[]; plans: TransitionPlan[]; styles: DjLabStyleId[]; variety: number; score: number } | null = null;
  const starts = usable.filter((_, idx) => idx % Math.max(1, Math.floor(usable.length / 8)) === 0).slice(0, 8);

  for (const startTrack of starts) {
    const seq: Track[] = [startTrack];
    const plans: TransitionPlan[] = [];
    const styles: DjLabStyleId[] = [];
    const usedHashes = new Set<string>([startTrack.hash]);

    for (let step = 0; step < 5; step++) {
      const cur = seq[seq.length - 1];
      const djCur = toDjTrack(cur, features.get(cur.hash));
      let stepBest: { next: Track; plan: TransitionPlan; style: DjLabStyleId; rank: number } | null = null;

      for (const cand of usable) {
        if (usedHashes.has(cand.hash)) continue;
        const djCand = toDjTrack(cand, features.get(cand.hash));
        const plan = chooseDjLabTransition(djCur, djCand, DEFAULT_AUTOMIX_SETTINGS, styles);
        if (!plan) continue;
        const style = (plan.debug.djLab as { style: DjLabStyleId }).style;
        const dirScore = Number((plan.debug.djLab as { directorScore?: number }).directorScore ?? plan.confidence);
        const novelBonus = styles.includes(style) ? -0.3 : 0.25;
        const rank = dirScore + novelBonus;
        if (!stepBest || rank > stepBest.rank) {
          stepBest = { next: cand, plan, style, rank };
        }
      }
      if (!stepBest) break;
      seq.push(stepBest.next);
      plans.push(stepBest.plan);
      styles.push(stepBest.style);
      usedHashes.add(stepBest.next.hash);
    }

    if (plans.length > 0) {
      const variety = new Set(styles).size;
      const score = plans.reduce((s, p) => s + Number((p.debug.djLab as { directorScore?: number }).directorScore ?? p.confidence), 0);
      if (!bestChain || plans.length > bestChain.plans.length || (plans.length === bestChain.plans.length && (variety > bestChain.variety || (variety === bestChain.variety && score > bestChain.score)))) {
        bestChain = { seq, plans, styles, variety, score };
      }
    }
  }

  return bestChain ? { seq: bestChain.seq, plans: bestChain.plans, styles: bestChain.styles } : { seq: [], plans: [], styles: [] };
}

function renderHtml(
  upgraded: StyleSection[],
  added: StyleSection[],
  directorEntries: AuditionEntry[],
  trackCount: number,
  filtered: boolean,
): string {
  const renderEntry = (e: AuditionEntry, subtitle?: string) => `
    <div style="border:1px solid #bbb;padding:8px 12px;margin:8px 0">
      <div><strong>${esc(e.fromLabel)}</strong> → <strong>${esc(e.toLabel)}</strong></div>
      ${subtitle ? `<div>${esc(subtitle)}</div>` : ''}
      <div><small>ДО: ${esc(e.beforeMethod)} (${esc(e.beforeReasons.slice(0, 2).join('; '))}) | peak=${e.beforeMetrics.peak.toFixed(3)} | jump=${e.beforeMetrics.handoffJumpDb.toFixed(1)}dB</small></div>
      <div><audio controls preload="none" src="${esc(e.beforeFile)}"></audio> ДО (текущий MORA)</div>
      <div><small>ПОСЛЕ: ${esc(e.afterStyle)} (${esc(e.afterReasons.slice(0, 2).join('; '))}) | peak=${e.afterMetrics.peak.toFixed(3)} | jump=${e.afterMetrics.handoffJumpDb.toFixed(1)}dB (${e.afterMetrics.preRmsDb.toFixed(1)}→${e.afterMetrics.postRmsDb.toFixed(1)} dBFS)</small></div>
      <div><audio controls preload="none" src="${esc(e.afterFile)}"></audio> ПОСЛЕ (новый DJ)</div>
    </div>`;

  const renderSection = (s: StyleSection) => `
    <div style="margin:14px 0;padding-top:8px;border-top:1px solid #999">
      <h3>${esc(s.name)} (<code>${esc(s.id)}</code>)</h3>
      <p>${esc(s.description)} <small>[кандидатов в базе: ${s.candidateCount}]</small></p>
      ${s.entries.length ? s.entries.map((e) => renderEntry(e)).join('') : `<p><em>Нет подходящей пары: ${esc(s.skipReason ?? 'не найдена в текущей библиотеке')}</em></p>`}
    </div>`;

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>DJ Lab — Прослушивание ДО и ПОСЛЕ</title>
</head>
<body style="font-family:sans-serif;max-width:920px;margin:16px auto;padding:0 12px;line-height:1.4">
<h1>DJ Lab — Прослушивание ДО и ПОСЛЕ</h1>
<p>Библиотека: ${trackCount} треков (stemless MIR 2.0). В каждом примере сохранено до ${PRE} с до перехода и ${POST} с после.</p>

${upgraded.length ? `<h2>1. Улучшенные текущие переходы (ДО и ПОСЛЕ)</h2>\n${upgraded.map(renderSection).join('')}` : ''}

${added.length ? `<h2>${filtered ? '8 новых не-луповых переходов (ДО и ПОСЛЕ)' : '2. Новые клубные переходы (ДО и ПОСЛЕ)'}</h2>\n${added.map(renderSection).join('')}` : ''}

<h2>DJ Director (автовыбор переходов в сете)</h2>
<p>Цепочка из 5 последовательных переходов (6 треков), выбранных контекстным директором <code>chooseDjLabTransition</code> с учётом темпа, тональности, энергии и cooldown-бюджета.</p>
${directorEntries.length ? directorEntries.map((e, idx) => renderEntry(e, `Переход #${idx + 1}: выбран стиль ${e.afterStyle}${e.directorReasons?.length ? ` (${e.directorReasons.join(', ')})` : ''}`)).join('') : '<p><em>Не удалось собрать сет из библиотеки.</em></p>'}

<script>
document.addEventListener('play', e => {
  if (e.target instanceof HTMLAudioElement) document.querySelectorAll('audio').forEach(a => { if (a !== e.target) a.pause(); });
}, true);
</script>
</body>
</html>
`;
}

function renderListenPage(sections: StyleSection[]): string {
  return `<!doctype html>
<html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>DJ Lab · Переходы</title>
<style>
  :root { color-scheme: light dark }
  body { max-width: 46rem; margin: 2rem auto; padding: 0 1rem; font: 16px/1.5 system-ui }
  section { border-top: 1px solid GrayText; margin-top: 1.25rem }
  p { margin: .75rem 0 .25rem }
  audio { display: block; width: min(100%, 34rem); margin: .25rem 0 1rem }
</style>
<h1>Переходы DJ Lab</h1>
<p>До 6 секунд трека A перед эффектом и 6 секунд трека B после перехода.</p>
${sections.map((s) => `<section><h2>${esc(s.name)}</h2>
${s.entries.map((e) => `<p>${esc(e.fromLabel)} → ${esc(e.toLabel)}</p>
<audio controls preload="none" aria-label="${esc(s.name)} — ${esc(e.fromLabel)} → ${esc(e.toLabel)}" src="${esc(e.afterFile)}"></audio>`).join('') || '<p>Подходящая пара в библиотеке не найдена.</p>'}
</section>`).join('')}
<script>
document.addEventListener('play', (event) => {
  if (event.target instanceof HTMLAudioElement) {
    for (const audio of document.querySelectorAll('audio')) if (audio !== event.target) audio.pause();
  }
}, true);
</script>
</html>`;
}

function main(): void {
  const dataDir = path.resolve(arg('--data-dir', DEFAULT_DATA_DIR));
  const ffmpeg = arg('--ffmpeg', DEFAULT_FFMPEG);
  const outDir = path.resolve(arg('--out', DEFAULT_OUT));
  const listenOnly = process.argv.includes('--listen-only');
  const stylesArg = arg('--styles', '');
  const styleFilter = stylesArg
    ? new Set(stylesArg.split(',').map((s) => s.trim()).filter(Boolean) as DjLabStyleId[])
    : null;
  const activeStyles = styleFilter
    ? DJ_LAB_STYLES.filter((s) => styleFilter.has(s.id))
    : [...DJ_LAB_STYLES];
  assertOutputOutsideProfile(dataDir, outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const tracks = loadTracks(dataDir);
  const pcmCache = scanCachedPcm(dataDir);
  console.log(`Loaded ${tracks.length} tracks from ${dataDir} (cached PCM: ${pcmCache.size})`);
  if (tracks.length < 2) throw new Error('Need at least 2 analyzed cached tracks');

  const cachePath = arg('--features-cache', path.join(outDir, 'features-cache.json'));
  const { features, readableTracks } = listenOnly
    ? { features: new Map<string, DjTrackFeatures>(), readableTracks: tracks }
    : loadOrComputeFeatures(tracks, pcmCache, ffmpeg, cachePath);
  console.log(`Readable tracks for audition: ${readableTracks.length}`);
  if (readableTracks.length < 2) throw new Error('Need at least 2 readable tracks with PCM');
  const djTracks = readableTracks.map((t) => ({ track: t, djTrack: listenOnly ? pt(t) : toDjTrack(t, features.get(t.hash)) }));

  const styleCandidates = new Map<DjLabStyleId, { a: Track; b: Track; plan: TransitionPlan }[]>();
  for (const s of activeStyles) styleCandidates.set(s.id, []);

  for (let i = 0; i < djTracks.length; i++) {
    for (let j = 0; j < djTracks.length; j++) {
      if (i === j || djTracks[i].track.hash === djTracks[j].track.hash) continue;
      const a = djTracks[i];
      const b = djTracks[j];
      for (const s of activeStyles) {
        const plan = planDjLabTransition(a.djTrack, b.djTrack, DEFAULT_AUTOMIX_SETTINGS, s.id);
        if (plan) styleCandidates.get(s.id)!.push({ a: a.track, b: b.track, plan });
      }
    }
  }

  const usedTracks = new Map<string, number>();
  const usedPairs = new Map<string, number>();
  const sections: StyleSection[] = [];

  // Process rarer styles first so they don't lose diverse tracks to common styles
  const orderedStyles = [...activeStyles].sort(
    (x, y) => styleCandidates.get(x.id)!.length - styleCandidates.get(y.id)!.length,
  );
  const sectionById = new Map<DjLabStyleId, StyleSection>();

  for (const spec of orderedStyles) {
    const cands = styleCandidates.get(spec.id)!;
    const candidateCount = cands.length;
    console.log(`[Style] ${spec.id}: ${candidateCount} candidate pairs`);

    const ranked = [...cands];
    const entries: AuditionEntry[] = [];
    const rejectReasons: string[] = [];
    while (entries.length < 2 && ranked.length) {
      const score = (c: { a: Track; b: Track; plan: TransitionPlan }) => {
        const aBpm = c.a.analysis.beat?.bpm ?? 0;
        const bBpm = c.b.analysis.beat?.bpm ?? 0;
        let exampleBonus = 0;
        if (listenOnly && spec.id === 'club-loop-roll') {
          const rel = tempoRelation(aBpm, bBpm);
          exampleBonus = entries.length === 0 && rel.m === 2
            ? 5 / (1 + (Math.abs(aBpm - 130) + 2 * Math.abs(bBpm - 70)) / 7)
            : entries.length === 1 && rel.m === 1 ? 1 : 0;
        } else if (listenOnly && spec.id === 'fakeout-drop-swap') {
          exampleBonus = !!c.plan.loopA === (entries.length === 0) ? 0.6 : 0;
        }
        // At the handoff the planned level should follow the musical move, with a little room for a drop.
        const levelDelta = c.b.analysis.bodyRmsDb + c.plan.gainB - c.a.analysis.bodyRmsDb - c.plan.gainA;
        const reuse = (usedTracks.get(c.a.hash) ?? 0) + (usedTracks.get(c.b.hash) ?? 0);
        const sameSection = entries.some((e) => [e.fromHash, e.toHash].includes(c.a.hash) || [e.fromHash, e.toHash].includes(c.b.hash));
        return c.plan.confidence + exampleBonus - (listenOnly ? 0.04 * Math.abs(levelDelta) + Number(sameSection) * 0.55 : 0)
          - 0.08 * reuse - 2 * (usedPairs.get(`${c.a.hash}/${c.b.hash}`) ?? 0);
      };
      ranked.sort((x, y) => score(y) - score(x));
      const c = ranked.shift()!;
      if (entries.some((e) => e.fromHash === c.a.hash && e.toHash === c.b.hash)) continue;
      try {
        const beforePlan = listenOnly ? null : planTransition(ptNoVocals(c.a), ptNoVocals(c.b), DEFAULT_AUTOMIX_SETTINGS);
        const beforeRes = beforePlan && renderAndVerify(c.a, c.b, beforePlan, pcmCache, ffmpeg);
        const afterRes = renderAndVerify(c.a, c.b, c.plan, pcmCache, ffmpeg);
        if (listenOnly && Math.abs(afterRes.handoffJumpDb) > 7) throw new Error('Large level change at handoff');

        const idx = entries.length + 1;
        const beforeFile = `before-${spec.id}-${idx}.wav`;
        const afterFile = `after-${spec.id}-${idx}.wav`;
        if (beforeRes) fs.writeFileSync(path.join(outDir, beforeFile), encodeWav(beforeRes.render.L, beforeRes.render.R, beforeRes.sampleRate));
        fs.writeFileSync(path.join(outDir, afterFile), encodeWav(afterRes.render.L, afterRes.render.R, afterRes.sampleRate));

        usedPairs.set(`${c.a.hash}/${c.b.hash}`, (usedPairs.get(`${c.a.hash}/${c.b.hash}`) ?? 0) + 1);
        usedTracks.set(c.a.hash, (usedTracks.get(c.a.hash) ?? 0) + 1);
        usedTracks.set(c.b.hash, (usedTracks.get(c.b.hash) ?? 0) + 1);

        entries.push({
          fromLabel: trackLabel(c.a),
          toLabel: trackLabel(c.b),
          fromHash: c.a.hash,
          toHash: c.b.hash,
          beforeFile,
          afterFile,
          beforeMethod: beforePlan?.method ?? '',
          beforeReasons: beforePlan?.reasons ?? [],
          afterStyle: spec.id,
          afterReasons: c.plan.reasons,
          beforeMetrics: beforeRes ? {
            peak: beforeRes.peak,
            limiterDb: beforeRes.render.metrics.maxLimiterReductionDb,
            preRmsDb: beforeRes.preRmsDb,
            postRmsDb: beforeRes.postRmsDb,
            handoffJumpDb: beforeRes.handoffJumpDb,
          } : {},
          afterMetrics: {
            peak: afterRes.peak,
            limiterDb: afterRes.render.metrics.maxLimiterReductionDb,
            preRmsDb: afterRes.preRmsDb,
            postRmsDb: afterRes.postRmsDb,
            handoffJumpDb: afterRes.handoffJumpDb,
          },
        });
        console.log(`  rendered #${idx}: ${c.a.title} -> ${c.b.title} [jump=${afterRes.handoffJumpDb.toFixed(1)}dB, pre=${afterRes.preRmsDb.toFixed(1)}, post=${afterRes.postRmsDb.toFixed(1)}]`);
      } catch (e) {
        rejectReasons.push((e as Error).message);
      }
    }

    const sec: StyleSection = {
      id: spec.id,
      category: spec.category,
      name: spec.name,
      description: spec.description,
      candidateCount,
      entries,
      skipReason:
        entries.length === 0
          ? candidateCount === 0
            ? 'ни одна пара в библиотеке не прошла музыкальные/измерительные критерии стиля'
            : `кандидаты отклонены QC: ${rejectReasons[0] ?? 'unknown'}`
          : undefined,
    };
    sectionById.set(spec.id, sec);
  }

  for (const spec of activeStyles) sections.push(sectionById.get(spec.id)!);

  // Build 5-transition DJ Director Auto-Set
  const dir = listenOnly ? { seq: [], plans: [], styles: [] } : buildDirectorSequence(readableTracks, features);
  const directorEntries: AuditionEntry[] = [];
  for (let i = 0; i < dir.plans.length; i++) {
    const a = dir.seq[i];
    const b = dir.seq[i + 1];
    const afterPlan = dir.plans[i];
    const style = dir.styles[i];
    try {
      const beforePlan = planTransition(ptNoVocals(a), ptNoVocals(b), DEFAULT_AUTOMIX_SETTINGS);
      const beforeRes = renderAndVerify(a, b, beforePlan, pcmCache, ffmpeg);
      const afterRes = renderAndVerify(a, b, afterPlan, pcmCache, ffmpeg);

      const beforeFile = `before-director-${i + 1}.wav`;
      const afterFile = `after-director-${i + 1}.wav`;
      fs.writeFileSync(path.join(outDir, beforeFile), encodeWav(beforeRes.render.L, beforeRes.render.R, beforeRes.sampleRate));
      fs.writeFileSync(path.join(outDir, afterFile), encodeWav(afterRes.render.L, afterRes.render.R, afterRes.sampleRate));

      const dirMeta = afterPlan.debug.djLab as { directorReasons?: string[] } | undefined;
      directorEntries.push({
        fromLabel: trackLabel(a),
        toLabel: trackLabel(b),
        fromHash: a.hash,
        toHash: b.hash,
        beforeFile,
        afterFile,
        beforeMethod: beforePlan.method,
        beforeReasons: beforePlan.reasons,
        afterStyle: style,
        afterReasons: afterPlan.reasons,
        directorReasons: dirMeta?.directorReasons ?? [],
        beforeMetrics: {
          peak: beforeRes.peak,
          limiterDb: beforeRes.render.metrics.maxLimiterReductionDb,
          preRmsDb: beforeRes.preRmsDb,
          postRmsDb: beforeRes.postRmsDb,
          handoffJumpDb: beforeRes.handoffJumpDb,
        },
        afterMetrics: {
          peak: afterRes.peak,
          limiterDb: afterRes.render.metrics.maxLimiterReductionDb,
          preRmsDb: afterRes.preRmsDb,
          postRmsDb: afterRes.postRmsDb,
          handoffJumpDb: afterRes.handoffJumpDb,
        },
      });
      console.log(`[Director #${i + 1}] ${style}: ${a.title} -> ${b.title} [jump=${afterRes.handoffJumpDb.toFixed(1)}dB]`);
    } catch (e) {
      console.warn(`[Director #${i + 1}] failed: ${(e as Error).message}`);
    }
  }

  const upgraded = sections.filter((s) => s.category === 'upgraded');
  const added = sections.filter((s) => s.category === 'new');
  const html = listenOnly ? renderListenPage(sections) : renderHtml(upgraded, added, directorEntries, readableTracks.length, !!styleFilter);
  fs.writeFileSync(path.join(outDir, 'index.html'), html);
  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify({ analyzer: ANALYZER_VERSION, tracks: readableTracks.length, sections, directorEntries }, null, 2),
  );
  console.log(`\nDone! Generated ${sections.reduce((n, s) => n + s.entries.length, 0)} style pairs + ${directorEntries.length} director transitions in ${outDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
