import { camelotCompatibility } from '../mir/key.ts';
import type { DjDropEvent, DjTrackFeatures } from '../mir/dj-features.ts';
import { closureAt } from '../mir/repetition.ts';
import { detectStrongSections, pickStrongBEntry, recommendedExitWindow } from '../mir/strong-section.ts';
import {
  PLANNER_VERSION,
  type AutoMixSettings,
  type AutomationLane,
  type BeatGrid,
  type PlannerTrack,
  type TrackAnalysis,
  type TransitionPlan,
} from '../types.ts';
import { fnv1a, normalizationGain, tempoRelation, type TempoRelation } from './planner.ts';

export const DJ_LAB_STYLES = [
  // 5 upgraded existing transitions
  {
    id: 'club-beatmatch-blend',
    category: 'upgraded',
    name: 'Клубный beatmatch-blend',
    description: 'Кроссовер 250 Гц, моно-бас <120 Гц, мгновенная смена баса с 1/8-долевой паузой, M/S-карман для вокала и резонансный HPF + ping-pong эхо на выходе.',
  },
  {
    id: 'club-loop-roll',
    category: 'upgraded',
    name: 'Клубный loop-roll (1 → 1/16)',
    description: 'Равномощностный луп A (1 такт → 1/2 → 1/4 → 1/8 → 1/16) под резонансным HPF, NoiseRiser и 1/4-долевым реверб-вакуумом перед входом B.',
  },
  {
    id: 'club-echo-drop',
    category: 'upgraded',
    name: 'Клубный echo-drop',
    description: 'Стерео ping-pong Hermite-эхо с сайдчейн-дакингом от бочки B и сохранением затакта B к моменту среза A.',
  },
  {
    id: 'club-slowing-echo',
    category: 'upgraded',
    name: 'Замедляющееся эхо (калиброванное)',
    description: 'Плавное замедление повторов A с 3/4 доли A до доли B с калибровкой уровня посыл/RMS под плотный бас B.',
  },
  {
    id: 'club-vinyl-brake',
    category: 'upgraded',
    name: 'Виниловый тормоз + реверб-хвост',
    description: 'Экспоненциальный tape-stop тормоз A (1–1.5 доли) в короткий реверб-шлейф, переходящий в сильную долю B.',
  },
  // 10 new club transitions
  {
    id: 'fakeout-drop-swap',
    category: 'new',
    name: 'Fakeout Drop Swap',
    description: 'Разгон на луп-ролле A с резонансным HPF и NoiseRiser → микро-вакуум реверба → удар прямо в измеренный дроп B.',
  },
  {
    id: 'loop-b-intro-lock',
    category: 'new',
    name: 'Loop-B Intro Lock',
    description: 'Захват чистого интро-лупа B под A с релизом лупа прямо в куплет/дроп B после смены баса.',
  },
  {
    id: 'space-reverb-wash',
    category: 'new',
    name: 'Space Reverb Wash (Freeze)',
    description: 'Заморозка атмосферного FDN-реверба A на выходе (без конфликта тональностей) и мягкий вход B сквозь LPF.',
  },
  {
    id: 'cross-filter-x-swap',
    category: 'new',
    name: 'Cross-Filter X-Swap',
    description: 'Встречные резонансные фильтры (HPF на A и LPF на B), пересекающиеся на мгновенной смене баса с M/S-карманом.',
  },
  {
    id: 'spiral-echo-launch',
    category: 'new',
    name: 'Spiral Echo Launch',
    description: 'Ускоряющееся допплеровское пинг-понг эхо + NoiseRiser + HPF на разгоне вверх перед входом более быстрого/энергичного B.',
  },
  {
    id: 'backspin-slam',
    category: 'new',
    name: 'Backspin Slam',
    description: 'Быстрый виниловый backspin A в короткий реверб/эхо-шлейф и мгновенный сброс в сильную долю B.',
  },
  {
    id: 'beat-gate-cut',
    category: 'new',
    name: 'Beat-Gate Cut',
    description: 'Ритмический 1/8–1/16 стерео-гейтер на последних 2 тактах A под нарастающим HPF перед жёстким входом B.',
  },
  {
    id: 'sidechain-pump-blend',
    category: 'new',
    name: 'Sidechain Pump Blend',
    description: 'Длинное сведение, где бочка B ритмично качает трек A и хвост пинг-понг эха (сайдчейн-пампинг).',
  },
  {
    id: 'double-drop',
    category: 'new',
    name: 'Double Drop (Bass Call & Response)',
    description: 'Совмещение дропов A и B на одной доле с 2-тактовой перекличкой баса, моно-басом и лимитером soft-clip.',
  },
  {
    id: 'teaser-stabs',
    category: 'new',
    name: 'Teaser Stabs / Fill-to-Drop',
    description: 'Ритмичные эхо-тизеры B на 1 и 3 тактах разгона (или сбивка барабанов A) перед полным раскрытием дропа B.',
  },
  {
    id: 'slam-on-the-one',
    category: 'new',
    name: 'Слэм в сильную долю',
    description: 'Короткий HPF-разгон и 1/2-долевой срез A перед мгновенным полным входом B точно в сильную долю.',
  },
  {
    id: 'submerge-emerge',
    category: 'new',
    name: 'Подводный фильтр',
    description: 'Плавное погружение A под резонансный LPF с тёплым реверб-шлейфом и всплытие B из глубины к сильной доле.',
  },
  {
    id: 'eq-ghost-blend',
    category: 'new',
    name: 'Призрачный EQ-микс',
    description: 'Незаметное подмешивание верхов B под A, ротация середины с вокальным карманом и чёткая смена баса по фразе.',
  },
  {
    id: 'air-peel-handoff',
    category: 'new',
    name: 'Воздушный срез верхов',
    description: 'Срез низов и середины A с подъёмом воздушных верхов сквозь HPF поверх свежего грува B при любом BPM.',
  },
  {
    id: 'half-double-gearshift',
    category: 'new',
    name: 'Двойной / половинный темп',
    description: 'Математический переход 2:1 / 1:2 с выравниванием сильных долей и быстрой сменой воспринимаемой скорости.',
  },
  {
    id: 'filter-stutter-drop',
    category: 'new',
    name: 'Фильтр-чоппер',
    description: 'Ритмичная пульсация резонансным фильтром на выходе A без зацикливания аудио и чистый бросок в дроп B.',
  },
  {
    id: 'tempo-ladder-ride',
    category: 'new',
    name: 'Разгон темпа (Pitch-Ride)',
    description: 'Плавное совместное ведение темпа от BPM A к BPM B (4–18%) со сменой баса в середине фразы.',
  },
  {
    id: 'riser-tension-hijack',
    category: 'new',
    name: 'Райзер-дроп',
    description: 'Нарастающий HPF + NoiseRiser и 1/4-долевой вдох на A с мгновенным раскрытием дропа B вверх по темпу или энергии.',
  },
] as const;

export type DjLabStyleId = (typeof DJ_LAB_STYLES)[number]['id'];
export type DjLabTrack = PlannerTrack & { dj?: DjTrackFeatures };

type Points = [number, number][];
const CURVE_NAMES = ['rmsDb', 'lowDb', 'midDb', 'highDb', 'midDensity'] as const;
type CurveName = (typeof CURVE_NAMES)[number];

const clamp = (x: number, lo = 0, hi = 1): number => Math.max(lo, Math.min(hi, x));
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const smoothstep = (x: number): number => x * x * (3 - 2 * x);
const sinUp = (x: number): number => Math.sin((x * Math.PI) / 2);
const cosDown = (x: number): number => Math.cos((x * Math.PI) / 2);

function curveSliceMean(values: number[], rate: number, from: number, to: number, power = false): number {
  if (!Number.isFinite(rate) || rate <= 0 || !Array.isArray(values) || !values.length) return NaN;
  const lo = Math.max(0, Math.min(values.length - 1, Math.floor(from * rate)));
  const hi = Math.max(lo + 1, Math.min(values.length, Math.ceil(to * rate)));
  let sum = 0;
  let cnt = 0;
  for (let i = lo; i < hi; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) return NaN;
    sum += power ? Math.pow(10, v / 10) : v;
    cnt++;
  }
  if (!cnt) return NaN;
  return power ? 10 * Math.log10(Math.max(1e-12, sum / cnt)) : sum / cnt;
}

function measured(an: TrackAnalysis, name: CurveName, from: number, to: number): number {
  return curveSliceMean(an.curves[name], an.curves.rate, from, to, name !== 'midDensity');
}

function vocalLikelihoodMean(t: DjLabTrack, from: number, to: number): number {
  const dj = t.dj;
  if (dj?.vocalLikelihood?.length && Number.isFinite(dj.rate) && dj.rate > 0) {
    const v = curveSliceMean(dj.vocalLikelihood, dj.rate, from, to, false);
    if (Number.isFinite(v)) return v;
  }
  const va = t.analysis?.vocalActivity;
  if (va?.values?.length && Number.isFinite(va.rate) && va.rate > 0) {
    const v = curveSliceMean(va.values, va.rate, from, to, false);
    if (Number.isFinite(v)) return v;
  }
  const md = t.analysis ? measured(t.analysis, 'midDensity', from, to) : NaN;
  return Number.isFinite(md) ? clamp(md * 0.6) : 0.25;
}

function validAnalysis(t: DjLabTrack): TrackAnalysis | null {
  const a = t.analysis;
  if (
    !t.mixingAllowed ||
    !a ||
    ![t.duration, a.duration, a.audibleStart, a.audibleEnd, a.bodyRmsDb, a.curves?.rate].every(Number.isFinite) ||
    a.curves.rate <= 0 ||
    a.curves.rate > 200 ||
    a.audibleStart < 0 ||
    a.audibleEnd <= a.audibleStart ||
    a.audibleEnd > Math.min(t.duration, a.duration) + 0.05 ||
    CURVE_NAMES.some((k) => !Array.isArray(a.curves[k]) || a.curves[k].length < Math.max(1, Math.floor(a.audibleEnd * a.curves.rate) - 1))
  ) {
    return null;
  }
  return a;
}

function validGrid(an: TrackAnalysis, requireStable = true, minConf = 0.50, maxJitter = 35): BeatGrid | null {
  const g = an.beat;
  const effMinConf = requireStable ? minConf : Math.min(minConf, 0.45);
  const minDownbeatConf = !requireStable
    ? 0
    : g && g.confidence >= 0.85
      ? 0
      : g && g.confidence >= 0.72
        ? 0.12
        : 0.30;
  if (
    !g ||
    (requireStable && !g.stable) ||
    ![g.period, g.bpm, g.confidence, g.downbeatConfidence, g.jitterMs].every(Number.isFinite) ||
    g.period < 0.25 ||
    g.period > 1.5 ||
    Math.abs(g.bpm * g.period - 60) > 0.6 ||
    g.confidence < effMinConf ||
    g.downbeatConfidence < minDownbeatConf ||
    g.jitterMs > maxJitter ||
    !Array.isArray(g.downbeats) ||
    g.downbeats.length < 2 ||
    g.downbeats.some((t, i) => !Number.isFinite(t) || t < 0 || t > an.duration || (i > 0 && t <= g.downbeats[i - 1]))
  ) {
    return null;
  }
  return g;
}

function buildPoints(knots: Points, end: number, lo = 0, hi = 1): Points {
  const safeEnd = Math.max(0.01, r3(end));
  const sorted = knots
    .map(([t, v]) => [r3(clamp(t, 0, safeEnd)), r3(clamp(v, lo, hi))] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const out: Points = [];
  for (const p of sorted) {
    if (out.length && out[out.length - 1][0] === p[0]) out[out.length - 1] = p;
    else out.push(p);
  }
  if (!out.length) return [[0, lo], [safeEnd, lo]];
  if (out[0][0] > 0) out.unshift([0, out[0][1]]);
  if (out[out.length - 1][0] < safeEnd) out.push([safeEnd, out[out.length - 1][1]]);
  return out;
}

function smoothCurve(t0: number, t1: number, fn: (u: number) => number, steps = 8): Points {
  const pts: Points = [];
  if (t1 <= t0) return [[r3(t0), r3(fn(1))]];
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    pts.push([r3(t0 + (t1 - t0) * u), r3(fn(u))]);
  }
  return pts;
}

function clampEchoDelay(d: number): number {
  let x = d;
  if (!Number.isFinite(x) || x <= 0) return 0.375;
  while (x < 0.12) x *= 2;
  while (x > 1.2) x /= 2;
  return r3(clamp(x, 0.04, 2.0));
}

function computeNormGain(an: TrackAnalysis, settings: AutoMixSettings): number {
  return Number.isFinite(settings.loudnessTarget) && Number.isFinite(an.loudness.truePeakDb)
    ? normalizationGain(an, settings.loudnessTarget)
    : 0;
}

interface TempoGlideInfo {
  duration: number;
  swapAt: number;
  beatAtSwap: number;
  glide: boolean;
  avgA: number;
  r: number;
  tempoA?: [number, number][];
  tempoB: [number, number][];
  tOfA: (x: number) => number;
}

function buildTempoGlide(bars: number, beatA: number, rel: TempoRelation): TempoGlideInfo {
  const barA = 4 * beatA;
  const r = rel.ratio;
  const glide = Math.abs(r - 1) > 0.0001;
  const target = 1 / r;
  const avgA = glide ? (1 + target) / 2 : 1;
  const D = r3((bars * barA) / avgA);
  const rA = (t: number) => (glide ? 1 + (target - 1) * smoothstep(clamp(t / D)) : 1);
  const tOfA = (x: number): number => {
    if (!glide) return clamp(x, 0, D);
    let acc = 0;
    const steps = 400;
    const dt = D / steps;
    for (let i = 0; i < steps; i++) {
      const t = i * dt;
      const v = rA(t + dt * 0.5) * dt;
      if (acc + v >= x) return t + ((x - acc) / v) * dt;
      acc += v;
    }
    return D;
  };
  const swapAt = r3(tOfA((bars / 2) * barA));
  const beatAtSwap = beatA / rA(swapAt);
  let tempoA: [number, number][] | undefined;
  let tempoB: [number, number][] = [[0, 1]];
  if (glide) {
    const pts = Array.from({ length: 13 }, (_, i) => (D * i) / 12);
    tempoA = pts.map((t) => [r3(t), Math.round(rA(t) * 1e6) / 1e6]);
    tempoB = pts.map((t, i) => [r3(t), i === 12 ? 1 : Math.round(rA(t) * r * 1e6) / 1e6]);
  }
  return { duration: D, swapAt, beatAtSwap, glide, avgA, r, tempoA, tempoB, tOfA };
}

function makeBasePlan(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  settings: AutoMixSettings,
  styleId: DjLabStyleId,
  method: TransitionPlan['method'],
  aExit: number,
  bEntry: number,
  duration: number,
  swapAt: number,
  bDelay: number | undefined,
): TransitionPlan {
  const spec = DJ_LAB_STYLES.find((s) => s.id === styleId)!;
  const gainA = computeNormGain(A, settings);
  const gainB = computeNormGain(B, settings);
  const compat = camelotCompatibility(A.key.camelot, B.key.camelot);
  const keyInfo = { a: A.key.camelot, b: B.key.camelot, compatibility: compat.score, label: compat.label };
  const keyStr = [a.id, b.id, styleId, r3(aExit), r3(bEntry), r3(duration), gainA, gainB].join('|');
  return {
    id: `djlab_${fnv1a('djlab-v1|' + keyStr)}`,
    version: PLANNER_VERSION,
    fromTrackId: a.id,
    toTrackId: b.id,
    method,
    confidence: 0.8,
    reasons: [spec.description],
    aExit: r3(aExit),
    bEntry: r3(bEntry),
    duration: r3(duration),
    gap: 0,
    swapAt: r3(clamp(swapAt, 0, duration)),
    bDelay: bDelay !== undefined ? r3(clamp(bDelay, 0, duration)) : undefined,
    tempoB: [[0, 1]],
    automation: [],
    gainA,
    gainB,
    keyInfo,
    debug: {
      processingAllowed: true,
      djLab: {
        style: styleId,
        name: spec.name,
        category: spec.category,
      },
    },
  };
}

class LaneBuilder {
  private readonly lanes: AutomationLane[] = [];
  constructor(private readonly duration: number, private readonly bDelay = 0) {}

  set(deck: 'A' | 'B', lane: AutomationLane['lane'], knots: Points): this {
    const end = deck === 'A' ? this.duration : Math.max(0.02, r3(this.duration - this.bDelay));
    let safeKnots = knots;
    // De-click Deck B gain entry unless it already starts at 0
    if (deck === 'B' && lane === 'gain' && knots.length && knots[0][0] === 0 && knots[0][1] > 0.001) {
      const init = knots[0][1];
      const rampEnd = Math.min(0.015, end * 0.25);
      safeKnots = [[0, 0], [rampEnd, init], ...knots.filter(([t]) => t > rampEnd)];
    }
    let pts = buildPoints(safeKnots, end, lane === 'filter' ? -1 : 0, 1);
    if (deck === 'B' && lane === 'gain' && pts.length && pts[0][0] === 0 && pts[0][1] > 0.001) {
      const init = pts[0][1];
      const rampEnd = r3(Math.min(0.025, end * 0.25));
      pts = buildPoints([[0, 0], [rampEnd, init], ...pts.filter(([t]) => t > rampEnd)], end, 0, 1);
    }
    const idx = this.lanes.findIndex((l) => l.deck === deck && l.lane === lane);
    const item: AutomationLane = { deck, lane, points: pts };
    if (idx < 0) this.lanes.push(item);
    else this.lanes[idx] = item;
    return this;
  }

  build(): AutomationLane[] {
    return this.lanes;
  }
}

function findHandoffs(
  tA: DjLabTrack,
  A: TrackAnalysis,
  ga: BeatGrid,
  minLead: number,
  minTail: number,
  preferredHandoffA?: number,
  _minFrac = 0.52,
): number[] {
  const hasPreferred = Number.isFinite(preferredHandoffA);
  const win = hasPreferred ? null : recommendedExitWindow(A, minLead, minTail);
  const earliest = hasPreferred
    ? Math.max(A.audibleStart + minLead + 0.05, preferredHandoffA! - 2)
    : win!.earliest;
  const latest = hasPreferred ? A.audibleEnd - minTail - 0.05 : win!.latest;
  if (latest <= earliest) return [];

  const phraseSet = new Set((A.phraseConfidence >= 0.35 ? A.phrases : []).map((t) => Math.round(t * 1000)));
  const isMarked = (t: number) =>
    phraseSet.has(Math.round(t * 1000)) || A.sectionBoundaries.some((s) => Math.abs(s - t) <= 0.08);
  const inDrumOutro = (t: number) => !!tA.dj?.drumOutros.some((o) => t >= o.start - 0.1 && t <= o.end + 0.1);

  const cands = ga.downbeats.filter((t) => t >= earliest && t <= latest);
  if (hasPreferred) {
    return [...cands].sort((x, y) => {
      const fx = x >= preferredHandoffA! - 0.1 ? 0 : 1;
      const fy = y >= preferredHandoffA! - 0.1 ? 0 : 1;
      if (fx !== fy) return fx - fy;
      return Math.abs(x - preferredHandoffA!) - Math.abs(y - preferredHandoffA!);
    });
  }

  const strong = detectStrongSections(A);
  const twoBars = 2 * 4 * ga.period;
  const chorusOccs = A.structure?.likelyChorus
    ? (A.structure.groups[A.structure.likelyChorus.group]?.occurrences ?? [])
    : [];
  const inMidStrong = (t: number) =>
    strong.sections.some((s) => t > s.start + 0.5 && t < s.end - twoBars) ||
    chorusOccs.some((o) => t > o.start + 0.5 && t < o.end - twoBars);
  const idealTarget =
    Number.isFinite(A.outro?.start) && A.outro.start >= win!.earliest && A.outro.start <= win!.latest
      ? A.outro.start
      : win!.ideal;

  return [...cands].sort((x, y) => {
    const score = (t: number) => {
      const barRms = measured(A, 'rmsDb', Math.max(A.audibleStart, t - 4 * ga.period), t);
      const energyScore = Number.isFinite(barRms)
        ? barRms >= A.bodyRmsDb - 6.5
          ? 0.45
          : barRms < A.bodyRmsDb - 10
            ? -0.65
            : 0
        : 0;
      const closureScore = A.structure ? 0.35 * closureAt(A.structure, t) : 0;
      const strongPenalty = inMidStrong(t) ? -0.75 : 0;
      const idealProx = 0.35 * Math.exp(-Math.abs(t - idealTarget) / 6);
      return (
        energyScore +
        (isMarked(t) ? 0.35 : 0) +
        (inDrumOutro(t) ? 0.25 : 0) +
        closureScore +
        strongPenalty +
        idealProx -
        0.25 * vocalLikelihoodMean(tA, Math.max(A.audibleStart, t - ga.period * 4), Math.min(A.audibleEnd, t + ga.period)) -
        0.016 * Math.max(0, A.audibleEnd - t)
      );
    };
    return score(y) - score(x);
  });
}

function applyBReveal(
  lb: LaneBuilder,
  D: number,
  bDelay: number,
  beatB: number,
  bInfo: { pickup: number },
  lpfDepth: number,
  openBeats: number,
  gainBeats: number,
  reverbPeak = 0.22,
): void {
  const bSpan = Math.max(0.05, D - bDelay);
  const clampedLpf = clamp(lpfDepth, -0.38, -0.24);
  const clampedOpenBeats = clamp(openBeats, 0.45, 0.85);
  const clampedGainBeats = clamp(gainBeats, 0.35, 0.65);

  const gainDur = Math.min(bSpan, Math.max(0.04, bInfo.pickup + clampedGainBeats * beatB));
  const initRamp = Math.min(0.03, gainDur * 0.25);
  lb.set('B', 'gain', [
    [0, 0],
    [initRamp, 0.6],
    ...smoothCurve(initRamp, gainDur, (u) => 0.6 + 0.4 * sinUp(u)),
    [bSpan, 1],
  ]);

  const openDur = Math.min(bSpan, Math.max(0.14, bInfo.pickup + clampedOpenBeats * beatB));
  lb.set('B', 'filter', [...smoothCurve(0, openDur, (u) => clampedLpf * (1 - smoothstep(u))), [bSpan, 0]]);

  if (bInfo.pickup > 0.03) {
    const atPickup = Math.min(bSpan, bInfo.pickup);
    const lowArrival = Math.min(bSpan, bInfo.pickup + 0.12 * beatB);
    lb.set('B', 'low', [[0, 0.45], [atPickup, 0.92], [lowArrival, 1], [bSpan, 1]]);
  } else {
    const lowArrival = Math.min(bSpan, Math.max(0.015, 0.12 * beatB));
    lb.set('B', 'low', [[0, 0.55], [lowArrival, 1], [bSpan, 1]]);
  }

  if (reverbPeak > 0) {
    const revDur = Math.min(bSpan, Math.max(0.18, bInfo.pickup + 0.95 * beatB));
    lb.set('B', 'reverb', [...smoothCurve(0, revDur, (u) => reverbPeak * (1 - smoothstep(u))), [bSpan, 0]]);
  }
}

function applySmoothBEntry(
  lb: LaneBuilder,
  D: number,
  bDelay: number,
  beatB: number,
  bInfo: { pickup: number },
  lpfDepth = -0.30,
  openBeats = 0.65,
): void {
  applyBReveal(lb, D, bDelay, beatB, bInfo, lpfDepth, openBeats, 0.42, 0.22);
}

function applyLoopRollBReveal(
  lb: LaneBuilder,
  D: number,
  bDelay: number,
  beatB: number,
  bInfo: { pickup: number },
): void {
  applyBReveal(lb, D, bDelay, beatB, bInfo, -0.34, 0.72, 0.48, 0.22);
}

function pickCleanBEntry(
  _tB: DjLabTrack,
  B: TrackAnalysis,
  gb: BeatGrid,
  needSpan: number,
  maxSkip: number,
): { entry: number; firstDownbeat: number; pickup: number; strongAt: number } | null {
  return pickStrongBEntry(B, gb, needSpan, maxSkip);
}

export function findBDrop(tB: DjLabTrack, B: TrackAnalysis, gb: BeatGrid, maxSkip: number): DjDropEvent | null {
  const limit = B.audibleStart + maxSkip;
  const minDrop = B.audibleStart + Math.min(2, 2 * gb.period);
  const strong = detectStrongSections(B);
  const earlyFactor = (t: number) => Math.exp(-Math.max(0, t - strong.firstFullBeatAt) / 14);
  const strongBonus = (t: number) => (Math.abs(t - strong.firstStrongAt) <= 3.0 ? 0.25 : 0);

  const djDrops = (tB.dj?.drops ?? [])
    .filter((d) => {
      if (d.time < minDrop || d.time > limit || d.time + 4 * gb.period > B.audibleEnd) return false;
      const postRms = measured(B, 'rmsDb', d.time, Math.min(B.audibleEnd, d.time + 2 * gb.period));
      return Number.isFinite(postRms) && postRms >= B.bodyRmsDb - 4.0;
    })
    .sort((a, b) => {
      const score = (d: DjDropEvent) =>
        d.confidence * clamp(Math.max(1, d.impactDb) / 8, 0.4, 1.6) * earlyFactor(d.time) + strongBonus(d.time);
      return score(b) - score(a);
    });

  if (djDrops.length) {
    // Snap to nearest downbeat within 1 beat if close
    const top = djDrops[0];
    const snapped = gb.downbeats.reduce(
      (best, db) => (Math.abs(db - top.time) < Math.abs(best - top.time) ? db : best),
      top.time,
    );
    const time = Math.abs(snapped - top.time) <= gb.period ? snapped : top.time;
    return { ...top, time };
  }

  // Fallback: detect strongest bass/RMS jump on a downbeat in [minDrop, limit]
  const bodyLow = measured(B, 'lowDb', B.audibleStart, B.audibleEnd);
  let best: DjDropEvent | null = null;
  let bestScore = -Infinity;
  for (const t of gb.downbeats) {
    if (t < minDrop || t > limit || t + 4 * gb.period > B.audibleEnd) continue;
    const preRms = measured(B, 'rmsDb', Math.max(B.audibleStart, t - 2 * gb.period), t);
    const postRms = measured(B, 'rmsDb', t, t + 2 * gb.period);
    const postLow = measured(B, 'lowDb', t, t + 2 * gb.period);
    const preLow = measured(B, 'lowDb', Math.max(B.audibleStart, t - 2 * gb.period), t);
    const impactDb = postRms - preRms;
    const subRiseDb = postLow - preLow;
    if (impactDb >= 3.0 && postLow >= bodyLow - 5 && postRms >= B.bodyRmsDb - 4.0) {
      const conf = clamp((impactDb + Math.max(0, subRiseDb)) / 18);
      const score = conf * earlyFactor(t) + strongBonus(t);
      if (!best || score > bestScore) {
        bestScore = score;
        best = { time: t, impactDb, subRiseDb, confidence: conf };
      }
    }
  }
  return best;
}

function buildHalvingLoopRoll(
  A: TrackAnalysis,
  beatA: number,
  handoff: number,
  maxPreBars: number,
): {
  aExit: number;
  T: number;
  loopA: NonNullable<TransitionPlan['loopA']>;
} | null {
  // Capture a 2-beat (half-bar) energetic slice L so LoopPcmSource can repeat L twice
  // and halve 4 times (L -> L/2 -> L/4 -> L/8 -> L/16) within the 4*L ceiling.
  // Quantizing L to 4/75 s gives an exact multiple of 16 samples at BOTH 44.1 kHz (2352) and 48 kHz (2560).
  const L = Math.round((2 * beatA * 75) / 4) * (4 / 75);
  if (L < 0.55 || L > 4.0) return null;
  const crossfade = 0.004;
  if (crossfade > L / 8) return null;

  const start = Math.round((handoff - 4 * L) * 300) / 300;
  const end = start + L;
  if (start - crossfade < A.audibleStart + 0.02 || end > A.audibleEnd) return null;

  // Repeat L once ([start..start+2L]), then halve repeatedly up to until = start + 4*L:
  // step 0: L/2 x2 -> +L (at 3L)
  // step 1: L/4 x2 -> +L/2 (at 3.5L)
  // step 2: L/8 x2 -> +L/4 (at 3.75L)
  // step 3: L/16 x4 -> +L/4 (fills to 4L)
  const roll: { at: number; length: number }[] = [];
  const stepAts = [2 * L, 3 * L, 3.5 * L, 3.75 * L];
  let len = L;
  for (let step = 0; step < 4; step++) {
    const nextLen = len / 2;
    if (nextLen < 0.038 || nextLen < 2 * crossfade) break;
    roll.push({ at: start + stepAts[step], length: nextLen });
    len = nextLen;
  }
  if (roll.length < 3) return null;

  const until = start + 4 * L;
  const dryLead = 2 * L; // 1 half-bar / 1 bar natural lead before the roll hits
  const useDryLead = maxPreBars >= 3 && start - dryLead >= A.audibleStart + 0.05;
  const aExit = useDryLead ? start - dryLead : start;
  const T = until - aExit;
  return {
    aExit,
    T,
    loopA: {
      start,
      end,
      until,
      crossfade,
      equalPower: true,
      minRollSeconds: 0.035,
      roll,
    },
  };
}

function snapBassSwap(
  lb: LaneBuilder,
  swap: number,
  beat: number,
  duration: number,
  bDelay = 0,
): void {
  const breath = Math.min(0.125 * beat, swap * 0.4);
  const cutAt = Math.max(0.01, swap - breath);
  const preCut = Math.max(0, cutAt - Math.min(0.08 * beat, cutAt * 0.5));
  lb.set('A', 'low', [[0, 1], [preCut, 1], [cutAt, 0], [duration, 0]]);
  const bSwap = Math.max(0, swap - bDelay);
  const snapDur = clamp(0.04 * beat, 0.012, 0.045);
  lb.set('B', 'low', [[0, 0], [bSwap, 0], [bSwap + snapDur, 1], [duration - bDelay, 1]]);
}

function isCleanLoopRollCandidate(tA: DjLabTrack, A: TrackAnalysis, start: number, end: number): boolean {
  return vocalLikelihoodMean(tA, start, end) <= 0.58 && measured(A, 'rmsDb', start, end) >= A.bodyRmsDb - 10;
}

function planBeatmatchStyle(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  styleId: 'club-beatmatch-blend' | 'cross-filter-x-swap' | 'sidechain-pump-blend' | 'eq-ghost-blend',
  preferredHandoffA?: number,
): TransitionPlan | null {
  const rel = tempoRelation(ga.bpm, gb.bpm);
  const maxStretch = Math.min(10, settings.maxStretchPercent);
  if (rel.stretchPercent > maxStretch) return null;

  const barA = 4 * ga.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const allowedBars = styleId === 'eq-ghost-blend' ? ([8, 4] as const) : ([16, 8, 4] as const);
  const barCandidates = allowedBars.filter((bars) => (bars * barA) / ((1 + 1 / rel.ratio) / 2) <= maxBlend);
  if (!barCandidates.length) return null;

  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  for (const bars of barCandidates) {
    const tg = buildTempoGlide(bars, ga.period, rel);
    const nativeA = bars * barA;
    const nativeB = nativeA * rel.ratio;
    if (nativeB + 2 >= B.audibleEnd - B.audibleStart) continue;

    const bInfo = pickCleanBEntry(b, B, gb, nativeB, maxSkip);
    if (!bInfo) continue;

    const handoffs = findHandoffs(a, A, ga, nativeA, 0.05, preferredHandoffA, 0.45);
    for (const handoff of handoffs) {
      const aExit = handoff - nativeA;
      if (aExit < A.audibleStart + 0.02 || aExit + nativeA > A.audibleEnd) continue;

      const plan = makeBasePlan(a, b, A, B, settings, styleId, 'beatmatch_blend', aExit, bInfo.entry, tg.duration, tg.swapAt, 0);
      plan.tempoA = tg.tempoA;
      plan.tempoB = tg.tempoB;
      plan.beatAlign = {
        bpmA: ga.bpm,
        bpmB: gb.bpm,
        relation: rel.m,
        ratio: Math.round(rel.ratio * 1e5) / 1e5,
        stretchPercent: Math.round(rel.stretchPercent * 100) / 100,
        overlapBeats: bars * 4,
        phraseAligned: A.phrases.some((p) => Math.abs(p - handoff) <= 0.08),
        glide: tg.glide,
      };
      plan.entrySelection = {
        kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
        skippedSeconds: r3(bInfo.entry - B.audibleStart),
        arrivalTime: r3(bInfo.firstDownbeat),
        confidence: r3(gb.downbeatConfidence),
      };

      const D = tg.duration;
      const swap = tg.swapAt;
      const beat = tg.beatAtSwap;
      const lb = new LaneBuilder(D, 0);
      const keyCompat = plan.keyInfo?.compatibility ?? 0.5;
      const vocalMean = vocalLikelihoodMean(b, bInfo.entry, bInfo.entry + nativeB);
      const midMean = measured(B, 'midDensity', bInfo.entry, bInfo.entry + nativeB);
      const vocalDense = vocalMean >= 0.35 || midMean >= 0.35 || keyCompat < 0.5;
      const vocalScale = vocalDense ? 1 : clamp(Math.max(vocalMean, Number.isFinite(midMean) ? midMean : 0));

      const echoDelay = clampEchoDelay(0.75 * gb.period);
      const lastBarStart = tg.tOfA(Math.max(0, bars - 1.5) * barA);

      if (styleId === 'club-beatmatch-blend') {
        const preSwap = Math.max(0, swap - 0.5 * beat);
        const tensionRevStart = Math.max(0, swap - beat);
        const dropImpactEnd = Math.min(D, swap + 1.5 * beat);
        const aFadeEnd = Math.min(D, swap + 3 * barA);
        const pocketDepth = r3(0.65 + 0.30 * vocalScale);
        const bInitRamp = Math.min(0.035, swap * 0.25);
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 2.0, B: 1.7 },
          sidechainDuckA: { depth: 0.42, releaseMs: 85 },
          softClipMaster: true,
        };
        plan.echo = {
          delay: echoDelay,
          feedback: 0.50,
          width: 0.80,
          lowpassHz: 5200,
          interp: 'hermite',
          sidechainDuck: 0.30,
          clearAt: D,
        };
        plan.reverb = {
          decay: 0.72,
          highpassHz: 300,
          damp: 0.3,
          clearAt: dropImpactEnd,
          sidechainDuck: 0.25,
        };
        lb.set('B', 'gain', [
          [0, 0],
          [bInitRamp, 0.15],
          ...smoothCurve(bInitRamp, swap, (u) => 0.15 + 0.77 * sinUp(u)),
          [Math.min(D, swap + 0.05), 1],
          [D, 1],
        ]);
        lb.set('B', 'filter', [...smoothCurve(0, swap, (u) => -0.42 * (1 - smoothstep(u))), [D, 0]]);
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, aFadeEnd, cosDown), [D, 0]]);
        snapBassSwap(lb, swap, beat, D);
        lb.set('B', 'high', smoothCurve(0, swap, (u) => 0.35 + 0.65 * smoothstep(u)));
        lb.set('A', 'high', [[0, 1], ...smoothCurve(0, swap, (u) => 1 - 0.3 * smoothstep(u)), ...smoothCurve(swap, aFadeEnd, (u) => 0.7 - 0.55 * smoothstep(u)), [D, 0.15]]);
        lb.set('B', 'mid', [[0, 0.35], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + 2 * beat), (u) => 0.35 + 0.65 * smoothstep(u))]);
        lb.set('A', 'mid', [[0, 1], ...smoothCurve(swap, Math.min(D, swap + 3 * beat), (u) => 1 - (vocalDense ? 0.65 : 0.45) * smoothstep(u))]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - 2 * beat), Math.min(D, swap + beat), (u) => pocketDepth * smoothstep(u)), [D, pocketDepth]]);
        lb.set('A', 'filter', [
          [0, 0],
          [preSwap, 0],
          ...smoothCurve(preSwap, aFadeEnd, (u) => 0.68 * smoothstep(u)),
          [D, 0.68],
        ]);
        const revPeak = Math.max(tensionRevStart + 0.04, swap - 0.15);
        const revClear = Math.min(D, swap + beat);
        lb.set('A', 'reverb', [
          [0, 0],
          [tensionRevStart, 0],
          ...smoothCurve(tensionRevStart, revPeak, (u) => 0.38 * smoothstep(u), 4),
          ...smoothCurve(revPeak, revClear, (u) => 0.38 * (1 - smoothstep(u)), 4),
          [D, 0],
        ]);
        const echoTailStart = Math.max(swap, aFadeEnd - 1.5 * beat);
        lb.set('A', 'echo', [
          [0, 0],
          [echoTailStart, 0],
          [Math.max(echoTailStart + 0.05, aFadeEnd - 0.3 * beat), 0.68],
          [Math.max(echoTailStart + 0.08, aFadeEnd - 0.04), 0],
          [D, 0],
        ]);
        plan.confidence = r3(clamp(0.78 + 0.14 * keyCompat + (tg.glide ? 0 : 0.05)));
      } else if (styleId === 'cross-filter-x-swap') {
        const bInitRamp = Math.min(0.035, swap * 0.2);
        const bOpenEnd = Math.min(D, swap + 0.5 * beat);
        const revStart = Math.max(0, swap - beat);
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 2.0, B: 1.9 },
          sidechainDuckA: { depth: 0.4, releaseMs: 90 },
          softClipMaster: true,
        };
        plan.reverb = {
          decay: 0.70,
          highpassHz: 320,
          damp: 0.34,
          sidechainDuck: 0.30,
          clearAt: D,
        };
        lb.set('B', 'gain', [
          [0, 0],
          [bInitRamp, 0.25],
          ...smoothCurve(bInitRamp, Math.min(D, swap * 0.9), (u) => 0.25 + 0.75 * sinUp(u)),
          [D, 1],
        ]);
        lb.set('A', 'gain', [[0, 1], ...smoothCurve(Math.max(swap, D - 1.5 * 4 * beat), D, cosDown)]);
        snapBassSwap(lb, swap, beat, D);
        lb.set('A', 'filter', [
          [0, 0],
          ...smoothCurve(D * 0.12, swap, (u) => 0.32 * smoothstep(u)),
          ...smoothCurve(swap, D, (u) => 0.32 + 0.36 * smoothstep(u)),
        ]);
        lb.set('B', 'filter', [...smoothCurve(0, bOpenEnd, (u) => -0.35 * (1 - smoothstep(u))), [D, 0]]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - 2 * beat), Math.min(D, swap + beat), (u) => 0.75 * smoothstep(u)), [D, 0.75]]);
        lb.set('A', 'reverb', [
          [0, 0],
          [revStart, 0],
          ...smoothCurve(revStart, Math.max(revStart + 0.05, D - 0.35 * beat), (u) => 0.30 * smoothstep(u), 4),
          [Math.max(revStart + 0.08, D - 0.04), 0],
          [D, 0],
        ]);
        plan.confidence = r3(clamp(0.75 + 0.15 * keyCompat));
      } else if (styleId === 'eq-ghost-blend') {
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.5, B: 1.4 },
          sidechainDuckA: { depth: 0.28, releaseMs: 110 },
          softClipMaster: true,
        };
        plan.reverb = {
          decay: 0.68,
          highpassHz: 320,
          damp: 0.35,
          sidechainDuck: 0.28,
          clearAt: D,
        };
        const sneekEnd = Math.max(0.05, swap - beat);
        const midSwapEnd = Math.min(D, swap + 2.5 * beat);
        const peelStart = Math.max(swap, D - 2.5 * beat);
        const bInitRamp = Math.min(0.035, sneekEnd * 0.25);
        lb.set('B', 'gain', [
          [0, 0],
          [bInitRamp, 0.18],
          ...smoothCurve(bInitRamp, sneekEnd, (u) => 0.18 + 0.72 * sinUp(u)),
          ...smoothCurve(sneekEnd, Math.min(D, swap + 0.5 * beat), (u) => 0.90 + 0.10 * u),
          [D, 1],
        ]);
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
        snapBassSwap(lb, swap, beat, D);
        lb.set('B', 'high', [[0, 0.45], ...smoothCurve(0, Math.min(D, swap + beat), (u) => 0.45 + 0.55 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.72 * smoothstep(u))]);
        lb.set('B', 'mid', [[0, 0.08], [sneekEnd, 0.14], ...smoothCurve(sneekEnd, midSwapEnd, (u) => 0.14 + 0.86 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'mid', [[0, 1], [sneekEnd, 1], ...smoothCurve(sneekEnd, D, (u) => 1 - 0.72 * smoothstep(u))]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(sneekEnd, midSwapEnd, (u) => (vocalDense ? 0.82 : 0.62) * smoothstep(u)), [D, vocalDense ? 0.82 : 0.62]]);
        lb.set('A', 'filter', [[0, 0], [swap, 0], ...smoothCurve(swap, D, (u) => 0.42 * smoothstep(u))]);
        lb.set('A', 'reverb', [
          [0, 0],
          [sneekEnd, 0],
          ...smoothCurve(sneekEnd, peelStart, (u) => 0.28 * smoothstep(u), 4),
          ...smoothCurve(peelStart, D, (u) => 0.28 * (1 - smoothstep(u)), 4),
        ]);
        plan.confidence = r3(clamp(0.80 + 0.08 * keyCompat));
      } else {
        // sidechain-pump-blend
        const bInitRamp = Math.min(0.035, swap * 0.25);
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.6, B: 1.5 },
          sidechainDuckA: { depth: 0.6, releaseMs: 85 },
          softClipMaster: true,
        };
        plan.echo = {
          delay: echoDelay,
          feedback: 0.42,
          width: 0.75,
          lowpassHz: 5200,
          interp: 'hermite',
          sidechainDuck: 0.6,
          clearAt: D,
        };
        plan.reverb = {
          decay: 0.72,
          highpassHz: 320,
          damp: 0.34,
          sidechainDuck: 0.45,
          clearAt: D,
        };
        lb.set('B', 'gain', [
          [0, 0],
          [bInitRamp, 0.28],
          ...smoothCurve(bInitRamp, swap, (u) => 0.28 + 0.72 * sinUp(u)),
          [D, 1],
        ]);
        lb.set('A', 'gain', [[0, 1], ...smoothCurve(swap, D, (u) => Math.pow(cosDown(u), 1.2))]);
        snapBassSwap(lb, swap, beat, D);
        lb.set('B', 'filter', [...smoothCurve(0, swap, (u) => -0.28 * (1 - smoothstep(u))), [D, 0]]);
        lb.set('A', 'filter', [[0, 0], ...smoothCurve(Math.max(0, swap - 2 * beat), D, (u) => 0.52 * smoothstep(u))]);
        lb.set('B', 'high', [...smoothCurve(0, swap, (u) => 0.45 + 0.55 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.65 * smoothstep(u))]);
        lb.set('B', 'mid', smoothCurve(0, swap, (u) => 0.4 + 0.6 * smoothstep(u)));
        lb.set('A', 'mid', [[0, 1], ...smoothCurve(swap, D, (u) => 1 - 0.55 * smoothstep(u))]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - 2 * beat), swap, (u) => 0.8 * smoothstep(u)), [D, 0.8]]);
        lb.set('A', 'echo', [[0, 0], [lastBarStart, 0], [Math.max(lastBarStart + 0.05, D - 0.35 * beat), 0.5], [Math.max(lastBarStart + 0.08, D - 0.05), 0], [D, 0]]);
        lb.set('A', 'reverb', [[0, 0], [lastBarStart, 0], [Math.max(lastBarStart + 0.05, D - 0.45 * beat), 0.42], [Math.max(lastBarStart + 0.08, D - 0.05), 0], [D, 0]]);
        plan.confidence = r3(clamp(0.74 + 0.14 * keyCompat));
      }

      plan.automation = lb.build();
      return plan;
    }
  }
  return null;
}

function planClubLoopRoll(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  if (ga.confidence < 0.7 || ga.jitterMs > 16) return null;
  const barA = 4 * ga.period;
  const barB = 4 * gb.period;
  const tail = clamp(1.5 * barB, 2.2, 5.0);
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const handoffs = findHandoffs(a, A, ga, 2 * barA, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const maxPreBars = Math.floor((maxBlend - tail) / barA);
    if (maxPreBars < 2) continue;
    const rollPlan = buildHalvingLoopRoll(A, ga.period, handoff, maxPreBars);
    if (!rollPlan) continue;
    if (!isCleanLoopRollCandidate(a, A, rollPlan.loopA.start, rollPlan.loopA.end)) continue;

    const T = r3(rollPlan.T);
    const bDelay = r3(Math.max(0, T - Math.min(T * 0.5, bInfo.pickup)));
    const D = r3(Math.max(T + 1.0, bDelay + bInfo.pickup + tail));
    if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) continue;

    // Tight 30 ms micro-breath avoids dead silence while echo + reverb glue seamlessly into B
    const vacuum = 0.03;
    const cutAt = r3(Math.max(0.05, T - vacuum));
    const fxClear = r3(Math.min(D, T + 3.0 * gb.period));
    const plan = makeBasePlan(a, b, A, B, settings, 'club-loop-roll', 'drop_mix', rollPlan.aExit, bInfo.entry, D, T, bDelay);
    plan.loopA = rollPlan.loopA;
    plan.echo = {
      delay: clampEchoDelay(0.75 * ga.period),
      feedback: 0.52,
      width: 0.8,
      lowpassHz: 4800,
      interp: 'hermite',
      sidechainDuck: 0.22,
      clearAt: fxClear,
    };
    plan.reverb = {
      decay: 0.78,
      highpassHz: 280,
      damp: 0.30,
      clearAt: fxClear,
      sidechainDuck: 0.30,
    };
    plan.djDsp = {
      filterQ: { A: 2.0, B: 1.95 },
      riser: { fromHz: 350, toHz: 7500, q: 2.3 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const rollStart = rollPlan.loopA.start - rollPlan.aExit;
    const fxStart = Math.max(rollStart, cutAt - 2.0 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, cutAt - 0.015), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [rollStart, 1], ...smoothCurve(rollStart, cutAt, (u) => 1 - 0.85 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [rollStart, 0], ...smoothCurve(rollStart, cutAt, (u) => 0.72 * smoothstep(u)), [D, 0.72]]);
    lb.set('A', 'riser', [[0, 0], [rollStart, 0], ...smoothCurve(rollStart, Math.max(rollStart + 0.05, cutAt - 0.02), (u) => 0.62 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    lb.set('A', 'echo', [[0, 0], [fxStart, 0], [Math.max(fxStart + 0.02, cutAt - 0.015), 0.68], [cutAt, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [fxStart, 0], [Math.max(fxStart + 0.02, cutAt - 0.015), 0.55], [cutAt, 0], [D, 0]]);
    applyLoopRollBReveal(lb, D, bDelay, gb.period, bInfo);
    plan.automation = lb.build();
    plan.confidence = r3(clamp(0.79 + 0.05 * ga.confidence, 0.81, 0.84));
    return plan;
  }
  return null;
}

function planClubEchoDrop(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const barA = 4 * ga.period;
  const barB = 4 * gb.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const pre = r3(2 * barA >= 2.8 ? 2 * barA : 4 * barA);
  const tail = r3(clamp(2 * barB, 2.8, 6.0));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const effectivePre = Math.max(pre, bInfo.pickup + 0.25);
  const bDelay = r3(Math.max(0, effectivePre - bInfo.pickup));
  const D = r3(effectivePre + tail);
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, effectivePre, 0.1, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - effectivePre;
    if (aExit < A.audibleStart + 0.02 || aExit + effectivePre + 0.05 > A.audibleEnd) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'club-echo-drop', 'echo_out', aExit, bInfo.entry, D, effectivePre, bDelay);
    plan.echo = {
      delay: clampEchoDelay(0.75 * ga.period),
      feedback: 0.64,
      width: 0.85,
      lowpassHz: 4500,
      interp: 'hermite',
      saturation: 0.22,
      sidechainDuck: 0.42,
      clearAt: D,
    };
    plan.reverb = {
      decay: 0.74,
      highpassHz: 280,
      damp: 0.34,
      clearAt: r3(Math.min(D, effectivePre + 3.0 * gb.period)),
      sidechainDuck: 0.22,
    };
    plan.djDsp = {
      filterQ: { A: 1.5, B: 1.6 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const echoStart = Math.max(0, effectivePre - 2.0 * ga.period);
    const revStart = Math.max(0, effectivePre - 1.2 * ga.period);
    const aFadeStart = Math.max(0, effectivePre - 0.5 * ga.period);

    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [aFadeStart, 1], ...smoothCurve(aFadeStart, effectivePre, cosDown), [D, 0]]);
    lb.set('A', 'low', [[0, 1], [Math.max(0, effectivePre - 2 * ga.period), 1], [effectivePre, 0], [D, 0]]);
    lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, effectivePre, (u) => 0.30 * smoothstep(u)), [D, 0.30]]);
    lb.set('A', 'echo', [
      [0, 0],
      [echoStart, 0],
      [Math.max(echoStart + 0.02, effectivePre - 1.2 * ga.period), 0.78],
      [effectivePre, 0.78],
      [Math.min(D, effectivePre + 0.04), 0],
      [D, 0],
    ]);
    lb.set('A', 'reverb', [
      [0, 0],
      [revStart, 0],
      [Math.max(revStart + 0.02, effectivePre - 0.02), 0.52],
      [Math.min(D, effectivePre + 0.03), 0],
      [D, 0],
    ]);
    applySmoothBEntry(lb, D, bDelay, gb.period, bInfo, -0.28, 0.55);
    plan.automation = lb.build();
    plan.confidence = 0.83;
    return plan;
  }
  return null;
}

function planClubSlowingEcho(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const ratio = gb.bpm / ga.bpm;
  if (ratio < 0.5 || ratio > 0.88) return null;

  const beatA = ga.period;
  const beatB = gb.period;
  const barA = 4 * beatA;
  const barB = 4 * beatB;
  const pre = r3(barA);
  const tail = r3(clamp(Math.max(4 * beatB, 1.5 * barB), 3.0, 6.0));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const bDelay = r3(Math.max(0, pre - bInfo.pickup));
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.1, preferredHandoffA, 0.52);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre + 0.05 > A.audibleEnd) continue;

    const gainA = computeNormGain(A, settings);
    const gainB = computeNormGain(B, settings);
    const aPreDb = measured(A, 'rmsDb', handoff - beatA, handoff) + gainA;
    const bInitDb = measured(B, 'rmsDb', bInfo.firstDownbeat, Math.min(B.audibleEnd, bInfo.firstDownbeat + 2 * beatB)) + gainB;
    const diffDb = Number.isFinite(aPreDb) && Number.isFinite(bInitDb) ? bInitDb - aPreDb : 0;
    const sendLevel = r3(clamp(0.82 * Math.pow(10, diffDb / 20), 0.72, 0.92));

    const plan = makeBasePlan(a, b, A, B, settings, 'club-slowing-echo', 'echo_out', aExit, bInfo.entry, D, pre, bDelay);
    // Use pitch-preserving WSOLA tempo slowdown on A into B's tempo-locked 1/2-beat ping-pong echo (no pitch warble!)
    const targetTempoA = r3(clamp(ratio < 0.55 ? ratio * 2 : ratio, 0.55, 0.88));
    plan.tempoA = [[0, 1], [r3(pre * 0.35), 1], [pre, targetTempoA], [D, targetTempoA]];
    const d0 = clampEchoDelay(0.5 * beatA);
    const d1 = clampEchoDelay(0.5 * beatB);
    const slowDelayPts: Points = [];
    for (let i = 0; i <= 8; i++) {
      const u = i / 8;
      slowDelayPts.push([r3(pre * u), r3(clamp(d0 + (d1 - d0) * smoothstep(u), 0.04, 2.35))]);
    }
    slowDelayPts.push([D, r3(clamp(d1, 0.04, 2.35))]);
    plan.echo = {
      delay: d0,
      feedback: 0.62,
      width: 0.82,
      lowpassHz: 4200,
      interp: 'hermite',
      saturation: 0.2,
      sidechainDuck: 0.32,
      clearAt: D,
      delayPoints: buildPoints(slowDelayPts, D, 0.04, 2.35),
    };
    plan.reverb = {
      decay: 0.74,
      highpassHz: 280,
      damp: 0.32,
      sidechainDuck: 0.30,
      clearAt: r3(Math.min(D, pre + 2.5 * beatB)),
    };
    plan.djDsp = {
      filterQ: { A: 1.5, B: 1.6 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };
    (plan.debug.djLab as Record<string, unknown>).echoSendCalibrated = sendLevel;

    const aFadeStart = Math.max(0, pre - 0.5 * beatA);
    const echoStart = Math.max(0, pre - 1.5 * beatA);

    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [aFadeStart, 1], ...smoothCurve(aFadeStart, pre, cosDown), [D, 0]]);
    lb.set('A', 'low', [[0, 1], [Math.max(0, pre - beatA), 1], [pre, 0], [D, 0]]);
    lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, pre, (u) => 0.35 * smoothstep(u)), [D, 0.35]]);
    lb.set('A', 'echo', [[0, 0], [echoStart, 0], [Math.max(echoStart + 0.02, pre - 0.9 * beatA), sendLevel], [pre, sendLevel], [Math.min(D, pre + 0.03), 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [echoStart, 0], [Math.max(echoStart + 0.02, pre - 0.02), 0.38], [Math.min(D, pre + 0.03), 0], [D, 0]]);

    applySmoothBEntry(lb, D, bDelay, gb.period, bInfo, -0.32, 0.70);
    plan.automation = lb.build();
    plan.confidence = 0.82;
    return plan;
  }
  return null;
}

function planClubVinylBrake(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const beatA = ga.period;
  const barA = 4 * beatA;
  // Quantize turntable brake to an exact beat count (2 beats at high BPM, 1 beat at slow BPM)
  const brakeBeats = ga.bpm >= 115 ? 2 : 1;
  const brakeDur = r3(clamp(brakeBeats * beatA, 0.45, 0.95));
  const tail = r3(clamp(1.5 * 4 * gb.period, 2.2, 4.5));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const pre = r3(Math.max(barA, brakeDur + 0.4));
  const bDelay = r3(Math.max(0, pre - bInfo.pickup));
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const stopStart = r3(handoff - brakeDur);
    const stopEnd = r3(handoff);
    const aExit = r3(handoff - pre);
    if (aExit < A.audibleStart + 0.02 || stopEnd > A.audibleEnd) continue;
    // Allow both sparse tails and mid-energy phrase ends; only reject heavy active center vocals
    if (vocalLikelihoodMean(a, stopStart, stopEnd) > 0.6) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'club-vinyl-brake', 'drop_mix', aExit, bInfo.entry, D, pre, bDelay);
    plan.tapeStopA = { start: stopStart, end: stopEnd, crossfade: 0.025, curve: 'exp' };
    plan.reverb = {
      decay: 0.80,
      highpassHz: 250,
      damp: 0.25,
      clearAt: r3(Math.min(D, pre + 3.0 * gb.period)),
      sidechainDuck: 0.25,
    };
    plan.djDsp = {
      filterQ: { B: 1.6 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const brakeRel = r3(stopStart - aExit);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, pre - 0.03), 1], [pre, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [brakeRel, 0.80], ...smoothCurve(brakeRel, pre, (u) => 0.80 - 0.65 * smoothstep(u)), [D, 0.15]]);
    lb.set('A', 'reverb', [[0, 0], [brakeRel, 0], [Math.max(brakeRel + 0.02, pre - 0.03), 0.80], [pre, 0], [D, 0]]);
    applySmoothBEntry(lb, D, bDelay, gb.period, bInfo, -0.32, 0.70);
    plan.automation = lb.build();
    plan.confidence = 0.81;
    return plan;
  }
  return null;
}

function planFakeoutDropSwap(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  if (maxSkip < 4) return null;
  const drop = findBDrop(b, B, gb, maxSkip);
  if (!drop) return null;

  const barA = 4 * ga.period;
  const barB = 4 * gb.period;
  const tail = clamp(1.5 * barB, 2.2, 4.5);
  if (drop.time + tail > B.audibleEnd) return null;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);

  const handoffs = findHandoffs(a, A, ga, 2 * barA, 0.05, preferredHandoffA, 0.48);
  for (const handoff of handoffs) {
    const canRoll = ga.confidence >= 0.7 && ga.jitterMs <= 16;
    const rollPlan = canRoll ? buildHalvingLoopRoll(A, ga.period, handoff, Math.floor((maxBlend - tail) / barA)) : null;

    const aExit = rollPlan ? rollPlan.aExit : r3(handoff - 2 * barA);
    const T = rollPlan ? r3(rollPlan.T) : r3(2 * barA);
    if (aExit < A.audibleStart + 0.02 || handoff > A.audibleEnd) continue;

    // Tight 35 ms micro-breath preserves impact while loud reverb wash carries into the B drop
    const vacuum = 0.035;
    const cutAt = r3(Math.max(0.05, T - vacuum));
    const bDelay = T;
    const D = r3(T + tail);
    if (D > maxBlend) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'fakeout-drop-swap', 'drop_mix', aExit, drop.time, D, T, bDelay);
    if (rollPlan) plan.loopA = rollPlan.loopA;
    const fxClear = r3(Math.min(D, T + 3.0 * gb.period));
    plan.echo = {
      delay: clampEchoDelay(0.5 * ga.period),
      feedback: 0.48,
      width: 0.80,
      lowpassHz: 5000,
      interp: 'hermite',
      sidechainDuck: 0.35,
      clearAt: fxClear,
    };
    plan.reverb = {
      decay: 0.78,
      highpassHz: 280,
      damp: 0.28,
      clearAt: fxClear,
      sidechainDuck: 0.30,
    };
    plan.djDsp = {
      filterQ: { A: 2.0, B: 1.95 },
      riser: { fromHz: 350, toHz: 8000, q: 2.4 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: 'section',
      skippedSeconds: r3(drop.time - B.audibleStart),
      arrivalTime: r3(drop.time),
      confidence: r3(drop.confidence),
    };

    const sweepStart = rollPlan ? Math.max(0, rollPlan.loopA.start - aExit) : 0;
    const revStart = Math.max(sweepStart, cutAt - 2.0 * ga.period);
    const echoStart = Math.max(sweepStart, cutAt - 1.5 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, cutAt - 0.015), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [sweepStart, 0], ...smoothCurve(sweepStart, cutAt, (u) => 0.65 * smoothstep(u)), [D, 0.65]]);
    lb.set('A', 'riser', [[0, 0], [sweepStart, 0], ...smoothCurve(sweepStart, Math.max(sweepStart + 0.05, cutAt - 0.02), (u) => 0.65 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    lb.set('A', 'echo', [[0, 0], [echoStart, 0], [Math.max(echoStart + 0.02, cutAt - 0.015), 0.55], [cutAt, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [revStart, 0], [Math.max(revStart + 0.02, cutAt - 0.015), 0.58], [cutAt, 0], [D, 0]]);
    applyLoopRollBReveal(lb, D, bDelay, gb.period, { pickup: 0 });
    plan.automation = lb.build();
    plan.confidence = r3(clamp(0.79 + 0.06 * drop.confidence, 0.81, 0.85));
    return plan;
  }
  return null;
}

function planLoopBIntroLock(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const rel = tempoRelation(ga.bpm, gb.bpm);
  const maxStretch = Math.min(10, settings.maxStretchPercent);
  if (rel.stretchPercent > maxStretch || rel.m !== 1) return null;

  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const barB = 4 * gb.period;
  const barA = 4 * ga.period;
  const crossfade = 0.008;

  // Find clean safeLoop in B's first 45s (or synthesize a 1-bar intro loop if clean).
  // Keep (until - end) <= 2.6 s so MixerCore's 4*CHUNK_FRAMES lookback keeps post-loop chunks resident.
  let loopStart = 0;
  let loopEnd = 0;
  const safe =
    b.dj?.safeLoops.find(
      (l) =>
        l.bars === 1 &&
        l.start >= Math.max(B.audibleStart, 0.02) &&
        l.start <= B.audibleStart + Math.max(8, maxSkip) &&
        l.meanVocal <= 0.35 &&
        l.end - l.start >= 0.5 &&
        l.end - l.start <= 2.6 &&
        l.end + barB <= B.audibleEnd,
    ) ??
    b.dj?.safeLoops.find(
      (l) =>
        l.start >= Math.max(B.audibleStart, 0.02) &&
        l.start <= B.audibleStart + Math.max(8, maxSkip) &&
        l.meanVocal <= 0.35 &&
        l.start + barB <= B.audibleEnd - barB &&
        barB >= 0.5 &&
        barB <= 2.6,
    );
  if (safe) {
    loopStart = safe.start;
    loopEnd = safe.bars === 1 ? safe.end : Math.min(safe.end, safe.start + barB);
  } else {
    const firstDb = gb.downbeats.find(
      (t) => t >= Math.max(B.audibleStart, 0.02) && t <= B.audibleStart + Math.min(12, maxSkip + 4) && t + 2 * barB <= B.audibleEnd,
    );
    if (firstDb === undefined || barB > 2.6) return null;
    if (vocalLikelihoodMean(b, firstDb, firstDb + barB) > 0.42) return null;
    loopStart = firstDb;
    loopEnd = firstDb + barB;
  }

  const loopLen = loopEnd - loopStart;
  if (loopLen < 0.4 || loopLen > 2.6 || crossfade > loopLen / 8) return null;
  const cycles = loopLen * 2 <= 2.6 ? 3 : 2; // until - end = (cycles - 1) * loopLen <= 2.6s
  const loopBars = 1;
  const loopedBarsB = loopBars * cycles;
  const totalBars = 4; // 4-bar lock: 2 or 3 bars looped under A, then release straight into verse/drop while A sweeps out
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const tg = buildTempoGlide(totalBars, ga.period, rel);
  if (tg.duration > maxBlend) return null;

  const nativeA = totalBars * barA;
  const releaseBSourceConsumed = (totalBars - (cycles - 1) * loopBars) * barB;
  if (loopEnd + releaseBSourceConsumed > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, nativeA, 0.05, preferredHandoffA, 0.45);
  for (const handoff of handoffs) {
    const aExit = handoff - nativeA;
    if (aExit < A.audibleStart + 0.02 || aExit + nativeA > A.audibleEnd) continue;

    const D = tg.duration;
    const swap = tg.swapAt;
    const beat = tg.beatAtSwap;
    const until = loopStart + cycles * loopLen;

    const plan = makeBasePlan(a, b, A, B, settings, 'loop-b-intro-lock', 'beatmatch_blend', aExit, loopStart, D, swap, 0);
    plan.tempoA = tg.tempoA;
    plan.tempoB = tg.tempoB;
    plan.loopB = {
      start: loopStart,
      end: loopEnd,
      until,
      crossfade,
      release: true,
      equalPower: true,
    };
    plan.djDsp = {
      clubCrossoverHz: 250,
      monoBassBelowHz: 120,
      filterQ: { A: 1.9, B: 1.85 },
      sidechainDuckA: { depth: 0.35, releaseMs: 110 },
      softClipMaster: true,
    };
    plan.reverb = {
      decay: 0.72,
      highpassHz: 340,
      damp: 0.34,
      sidechainDuck: 0.35,
      clearAt: D,
    };
    plan.echo = {
      delay: clampEchoDelay(0.75 * gb.period),
      feedback: 0.4,
      width: 0.72,
      interp: 'hermite',
      sidechainDuck: 0.45,
      clearAt: D,
    };
    plan.beatAlign = {
      bpmA: ga.bpm,
      bpmB: gb.bpm,
      relation: rel.m,
      ratio: Math.round(rel.ratio * 1e5) / 1e5,
      stretchPercent: Math.round(rel.stretchPercent * 100) / 100,
      overlapBeats: totalBars * 4,
      phraseAligned: A.phrases.some((p) => Math.abs(p - handoff) <= 0.08),
      glide: tg.glide,
    };
    plan.entrySelection = {
      kind: loopStart > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(loopStart - B.audibleStart),
      arrivalTime: r3(loopStart),
      confidence: r3(safe?.score ?? gb.downbeatConfidence),
    };

    const releaseAt = tg.tOfA(Math.min(totalBars - 0.5, loopedBarsB) * barA);
    const lb = new LaneBuilder(D, 0);
    lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, swap, (u) => 0.88 * sinUp(u)), ...smoothCurve(swap, Math.min(D, releaseAt), (u) => 0.88 + 0.12 * u), [D, 1]]);
    lb.set('B', 'filter', [...smoothCurve(0, swap, (u) => 0.58 * (1 - smoothstep(u))), [D, 0]]);
    lb.set('B', 'reverb', [...smoothCurve(0, swap, (u) => 0.38 * (1 - smoothstep(u))), [D, 0]]);
    lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
    lb.set('A', 'filter', [[0, 0], [swap, 0], ...smoothCurve(swap, D, (u) => 0.65 * smoothstep(u))]);
    lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + beat), (u) => 0.72 * smoothstep(u)), [D, 0.72]]);
    lb.set('A', 'echo', [[0, 0], [swap, 0], [Math.max(swap + 0.05, D - 0.4 * beat), 0.48], [Math.max(swap + 0.08, D - 0.05), 0], [D, 0]]);
    snapBassSwap(lb, swap, beat, D);
    plan.automation = lb.build();
    plan.confidence = r3(clamp(0.78 + 0.05 * (safe?.score ?? 0.6), 0.80, 0.83));
    return plan;
  }
  return null;
}

function planSpaceReverbWash(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const barA = 4 * ga.period;
  const barB = 4 * gb.period;
  const pre = r3(2 * barA >= 2.8 ? 2 * barA : 3 * barA);
  const tail = r3(clamp(2.5 * barB, 3.5, 6.5));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const bDelay = r3(Math.max(0, pre - Math.min(pre * 0.4, bInfo.pickup)));
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    // Freeze right after Beat 4 (~0.85 beat before downbeat `pre`) so the reverb tank holds full Beat-4 energy across the breath into B's Beat 1
    const cutAt = r3(Math.max(0.2, pre - 0.85 * ga.period));
    const plan = makeBasePlan(a, b, A, B, settings, 'space-reverb-wash', 'echo_out', aExit, bInfo.entry, D, pre, bDelay);
    plan.reverb = {
      decay: 0.90,
      highpassHz: 140,
      damp: 0.20,
      freezeAt: cutAt,
      clearAt: D,
      sidechainDuck: 0.36,
    };
    plan.djDsp = {
      filterQ: { A: 1.5, B: 1.6 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const aFadeStart = r3(Math.max(0, cutAt - 0.45 * ga.period));
    const revHoldAt = r3(Math.max(0.05, cutAt * 0.35));
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'low', [[0, 1], [r3(cutAt * 0.55), 1], ...smoothCurve(r3(cutAt * 0.55), cutAt, (u) => 1 - 0.70 * smoothstep(u)), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [r3(cutAt * 0.5), 0], ...smoothCurve(r3(cutAt * 0.5), cutAt, (u) => 0.18 * smoothstep(u)), [D, 0.18]]);
    lb.set('A', 'reverb', [[0, 0], ...smoothCurve(0, revHoldAt, (u) => 0.96 * smoothstep(u)), [cutAt, 0.96], [Math.min(D, cutAt + 0.03), 0], [D, 0]]);
    lb.set('A', 'gain', [[0, 1], [aFadeStart, 1], ...smoothCurve(aFadeStart, cutAt, cosDown), [D, 0]]);

    const bSpan = Math.max(0.05, D - bDelay);
    const bGainOpen = Math.min(bSpan, Math.max(0.28, bInfo.pickup + 1.5 * gb.period));
    const bFilterOpen = Math.min(bSpan, Math.max(0.32, bInfo.pickup + 1.75 * gb.period));
    lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bGainOpen, sinUp), [bSpan, 1]]);
    lb.set('B', 'filter', [...smoothCurve(0, bFilterOpen, (u) => -0.42 * (1 - smoothstep(u))), [bSpan, 0]]);
    plan.automation = lb.build();
    plan.confidence = 0.84;
    return plan;
  }
  return null;
}

function planSpiralEchoLaunch(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const beatA = ga.period;
  const barA = 4 * beatA;
  const barB = 4 * gb.period;
  const pre = r3(2 * barA);
  const tail = r3(clamp(1.5 * barB, 2.2, 4.5));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const bDelay = r3(Math.max(0, pre - Math.min(pre * 0.4, bInfo.pickup)));
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const d0 = clamp(0.75 * beatA, 0.12, 1.5);
  const d1 = clamp(0.16 * beatA, 0.045, Math.min(0.15, d0 * 0.6));
  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const delayPts: Points = [];
    for (let i = 0; i <= 8; i++) {
      const u = i / 8;
      const d = d0 * Math.pow(d1 / d0, u);
      delayPts.push([r3(pre * u), r3(d)]);
    }
    delayPts.push([D, r3(d1)]);

    const plan = makeBasePlan(a, b, A, B, settings, 'spiral-echo-launch', 'echo_out', aExit, bInfo.entry, D, pre, bDelay);
    plan.echo = {
      delay: r3(d0),
      feedback: 0.74,
      width: 0.85,
      lowpassHz: 5800,
      interp: 'hermite',
      saturation: 0.3,
      sidechainDuck: 0.42,
      clearAt: D,
      delayPoints: buildPoints(delayPts, D, 0.04, 2.0),
    };
    plan.reverb = {
      decay: 0.76,
      highpassHz: 280,
      damp: 0.30,
      clearAt: r3(Math.min(D, pre + 2.5 * gb.period)),
      sidechainDuck: 0.25,
    };
    plan.djDsp = {
      filterQ: { A: 2.0, B: 1.6 },
      riser: { fromHz: 400, toHz: 8500, q: 2.6 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const revStart = Math.max(0, pre - 1.5 * beatA);
    const riserPeak = Math.max(0.05, pre - Math.min(0.18, 0.25 * beatA));
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, pre - 0.04), 1], [pre, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], ...smoothCurve(0, pre, (u) => 1 - smoothstep(u)), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, pre, (u) => 0.68 * smoothstep(u)), [D, 0.68]]);
    lb.set('A', 'echo', [[0, 0], ...smoothCurve(0, Math.max(0.05, pre - 0.04), (u) => 0.85 * smoothstep(u)), [pre, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [revStart, 0], [Math.max(revStart + 0.02, pre - 0.02), 0.65], [pre, 0], [D, 0]]);
    lb.set('A', 'riser', [
      [0, 0],
      ...smoothCurve(0, riserPeak, (u) => 0.85 * smoothstep(u)),
      ...smoothCurve(riserPeak, pre, (u) => 0.85 * (1 - smoothstep(u)), 4),
      [D, 0],
    ]);
    applySmoothBEntry(lb, D, bDelay, gb.period, bInfo, -0.28, 0.60);
    plan.automation = lb.build();
    plan.confidence = 0.82;
    return plan;
  }
  return null;
}

function planBackspinSlam(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const beatA = ga.period;
  const barA = 4 * beatA;
  const spinBeats = ga.bpm >= 115 ? 2 : 1;
  const spinDur = r3(clamp(spinBeats * beatA, 0.45, 0.85));
  const maxSpeed = 4.2;
  const pre = r3(Math.max(barA, spinDur + 0.5));
  const tail = r3(clamp(1.5 * 4 * gb.period, 2.0, 4.5));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const spinEndOffset = r3(pre + 0.04);
  const bDelay = r3(Math.max(0, spinEndOffset - bInfo.pickup));
  const D = r3(Math.max(spinEndOffset + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.1, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const bsStart = r3(handoff - spinDur);
    const bsEnd = r3(handoff + 0.04);
    const aExit = r3(handoff - pre);
    const bsReach = bsStart - (bsEnd - bsStart) * (1 + (maxSpeed - 1) / 3);
    if (aExit < A.audibleStart + 0.02 || bsReach < A.audibleStart + 0.1 || bsEnd > A.audibleEnd) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'backspin-slam', 'drop_mix', aExit, bInfo.entry, D, spinEndOffset, bDelay);
    plan.backspinA = { start: bsStart, end: bsEnd, maxSpeed, crossfade: 0.03 };
    const fxClear = r3(Math.min(D, spinEndOffset + 2.0 * gb.period));
    plan.echo = {
      delay: clampEchoDelay(0.5 * beatA),
      feedback: 0.52,
      width: 0.72,
      interp: 'hermite',
      sidechainDuck: 0.45,
      clearAt: fxClear,
    };
    plan.reverb = {
      decay: 0.78,
      highpassHz: 260,
      damp: 0.3,
      sidechainDuck: 0.45,
      clearAt: fxClear,
    };
    plan.djDsp = {
      clubCrossoverHz: 250,
      monoBassBelowHz: 120,
      softClipMaster: true,
      filterQ: { A: 1.8 },
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const spinRel = r3(bsStart - aExit);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, spinEndOffset - 0.03), 1], [spinEndOffset, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [spinRel, 1], ...smoothCurve(spinRel, spinEndOffset, (u) => 1 - 0.85 * smoothstep(u)), [D, 0.15]]);
    lb.set('A', 'filter', [[0, 0], [spinRel, 0], ...smoothCurve(spinRel, spinEndOffset, (u) => 0.58 * smoothstep(u)), [D, 0.58]]);
    lb.set('A', 'echo', [[0, 0], [spinRel, 0], [Math.max(spinRel + 0.02, spinEndOffset - 0.04), 0.70], [spinEndOffset, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [spinRel, 0], [Math.max(spinRel + 0.02, spinEndOffset - 0.04), 0.80], [spinEndOffset, 0], [D, 0]]);
    lb.set('B', 'gain', [[0, 0], [0.025, 1], [D - bDelay, 1]]);
    plan.automation = lb.build();
    plan.confidence = 0.79;
    return plan;
  }
  return null;
}

function planBeatGateCut(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const barA = 4 * ga.period;
  const barB = 4 * gb.period;
  const pre = r3(2 * barA);
  const tail = r3(clamp(1.5 * barB, 2.2, 4.5));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const bDelay = r3(Math.max(0, pre - Math.min(pre * 0.4, bInfo.pickup)));
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const rateHz = r3(clamp(ga.bpm > 135 ? 2 / ga.period : 4 / ga.period, 4, 16));
  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const fxClear = r3(Math.min(D, pre + 2.5 * gb.period));
    const plan = makeBasePlan(a, b, A, B, settings, 'beat-gate-cut', 'drop_mix', aExit, bInfo.entry, D, pre, bDelay);
    plan.echo = {
      delay: clampEchoDelay(0.5 * ga.period),
      feedback: 0.48,
      width: 0.78,
      lowpassHz: 5000,
      interp: 'hermite',
      sidechainDuck: 0.38,
      clearAt: fxClear,
    };
    plan.reverb = {
      decay: 0.76,
      highpassHz: 280,
      damp: 0.3,
      clearAt: fxClear,
      sidechainDuck: 0.28,
    };
    plan.djDsp = {
      gaterA: { rateHz, duty: 0.5, autoPan: 0.7 },
      filterQ: { A: 1.8, B: 1.6 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const fxStart = Math.max(0, pre - 1.5 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gate', [[0, 0], ...smoothCurve(0, Math.max(0.05, pre - 0.15), (u) => 0.95 * smoothstep(u)), [pre, 0.95], [D, 0.95]]);
    lb.set('A', 'low', [[0, 1], ...smoothCurve(0, pre, (u) => 1 - 0.85 * smoothstep(u)), [D, 0.15]]);
    lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, pre, (u) => 0.68 * smoothstep(u)), [D, 0.68]]);
    lb.set('A', 'echo', [[0, 0], [fxStart, 0], [Math.max(fxStart + 0.02, pre - 0.02), 0.62], [pre, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [fxStart, 0], [Math.max(fxStart + 0.02, pre - 0.02), 0.72], [pre, 0], [D, 0]]);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, pre - 0.04), 1], [pre, 0], [D, 0]]);
    applySmoothBEntry(lb, D, bDelay, gb.period, bInfo, -0.26, 0.55);
    plan.automation = lb.build();
    plan.confidence = 0.8;
    return plan;
  }
  return null;
}

function planDoubleDrop(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  if (ga.downbeatConfidence < 0.20 || gb.downbeatConfidence < 0.20) return null;
  const rel = tempoRelation(ga.bpm, gb.bpm);
  const maxStretch = Math.min(6, settings.maxStretchPercent);
  if (rel.stretchPercent > maxStretch) return null;

  const compat = camelotCompatibility(A.key.camelot, B.key.camelot);
  const keyInfo = { a: A.key.camelot, b: B.key.camelot, compatibility: compat.score, label: compat.label };
  if (keyInfo.compatibility < 0.65) return null;

  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  if (maxSkip < 4) return null;
  const dropB = findBDrop(b, B, gb, maxSkip);
  if (!dropB) return null;

  const barA = 4 * ga.period;
  const barB = 4 * gb.period;
  const preBars = dropB.time - B.audibleStart >= 2 * barB * rel.m + 0.05 ? 2 : 0;
  const postBars = 4;
  const totalBars = preBars + postBars;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const tg = buildTempoGlide(totalBars, ga.period, rel);
  if (tg.duration > maxBlend) return null;

  const nativeA = totalBars * barA;
  const nativePreB = preBars * barA * rel.ratio;
  const nativePostB = postBars * barA * rel.ratio;
  if (dropB.time - nativePreB < B.audibleStart + 0.01 || dropB.time + nativePostB > B.audibleEnd) return null;

  // Prefer an energetic buildup/drop or phrase downbeat in A's second half for the double drop alignment
  const earliestDropA = Math.max(A.audibleStart + preBars * barA + 0.05, A.audibleStart + (A.audibleEnd - A.audibleStart) * 0.45);
  const latestDropA = A.audibleEnd - postBars * barA - 0.05;
  if (latestDropA <= earliestDropA) return null;

  const aDropTimes = (a.dj?.drops ?? []).map((d) => d.time);
  const aBuildEnds = (a.dj?.buildups ?? []).map((u) => u.dropTime ?? u.end);
  const scoredDropA = ga.downbeats
    .filter((t) => t >= earliestDropA && t <= latestDropA)
    .sort((x, y) => {
      if (Number.isFinite(preferredHandoffA)) {
        return Math.abs(x - preferredHandoffA!) - Math.abs(y - preferredHandoffA!);
      }
      const s = (t: number) => {
        const hasDrop = aDropTimes.some((dt) => Math.abs(dt - t) <= ga.period * 1.5) ? 0.5 : 0;
        const hasBuild = aBuildEnds.some((bt) => Math.abs(bt - t) <= ga.period * 1.5) ? 0.35 : 0;
        const rmsPost = measured(A, 'rmsDb', t, Math.min(A.audibleEnd, t + 2 * ga.period));
        const rmsJump = rmsPost - measured(A, 'rmsDb', Math.max(A.audibleStart, t - 2 * ga.period), t);
        return hasDrop + hasBuild + clamp(rmsJump / 10, -0.2, 0.4) + (rmsPost >= A.bodyRmsDb - 4 ? 0.2 : 0);
      };
      return s(y) - s(x);
    });

  for (const dropA of scoredDropA) {
    const aExit = dropA - preBars * barA;
    const bEntry = dropB.time - nativePreB;
    if (aExit < A.audibleStart + 0.02 || aExit + nativeA > A.audibleEnd) continue;

    const D = tg.duration;
    const swap = r3(tg.tOfA(preBars * barA));
    const b2 = r3(tg.tOfA((preBars + 2) * barA));
    const b3 = r3(tg.tOfA((preBars + 3) * barA));
    const beat = tg.beatAtSwap;

    const plan = makeBasePlan(a, b, A, B, settings, 'double-drop', 'beatmatch_blend', aExit, bEntry, D, swap, 0);
    plan.tempoA = tg.tempoA;
    plan.tempoB = tg.tempoB;
    plan.djDsp = {
      clubCrossoverHz: 250,
      monoBassBelowHz: 120,
      sidechainDuckA: { depth: 0.35, releaseMs: 85 },
      filterQ: { A: 1.8, B: 1.7 },
      softClipMaster: true,
    };
    plan.echo = {
      delay: clampEchoDelay(0.75 * gb.period),
      feedback: 0.45,
      width: 0.8,
      interp: 'hermite',
      sidechainDuck: 0.45,
      clearAt: D,
    };
    plan.beatAlign = {
      bpmA: ga.bpm,
      bpmB: gb.bpm,
      relation: rel.m,
      ratio: Math.round(rel.ratio * 1e5) / 1e5,
      stretchPercent: Math.round(rel.stretchPercent * 100) / 100,
      overlapBeats: totalBars * 4,
      phraseAligned: A.phrases.some((p) => Math.abs(p - dropA) <= 0.08),
      glide: tg.glide,
    };
    plan.entrySelection = {
      kind: 'section',
      skippedSeconds: r3(bEntry - B.audibleStart),
      arrivalTime: r3(dropB.time),
      confidence: r3(dropB.confidence),
    };

    const lb = new LaneBuilder(D, 0);
    // 2-bar Bass Call-and-Response after double drop:
    // [swap..b2]: B bass; [b2..b3]: A bass; [b3..D]: B bass as A dub-echoes out
    const snap = clamp(0.04 * beat, 0.012, 0.045);
    const breath = 0.035;
    if (preBars > 0) {
      lb.set('B', 'gain', [[0, 0], [0.03, 0.35], [Math.max(0.04, swap - beat), 0.7], [swap, 1], [D, 1]]);
      lb.set('B', 'filter', [...smoothCurve(0, swap, (u) => -0.25 * (1 - smoothstep(u))), [D, 0]]);
      lb.set('A', 'low', [[0, 1], [Math.max(0, swap - 0.1 * beat), 1], [swap, 0], [b2 - breath, 0], [b2, 1], [b3 - breath, 1], [b3, 0], [D, 0]]);
      lb.set('B', 'low', [[0, 0], [swap, 0], [swap + snap, 1], [b2 - breath, 1], [b2, 0], [b3 - breath, 0], [b3 + snap, 1], [D, 1]]);
    } else {
      lb.set('B', 'gain', [[0, 0], [0.025, 1], [D, 1]]);
      lb.set('A', 'low', [[0, 0], [b2 - breath, 0], [b2, 1], [b3 - breath, 1], [b3, 0], [D, 0]]);
      lb.set('B', 'low', [[0, 1], [b2 - breath, 1], [b2, 0], [b3 - breath, 0], [b3 + snap, 1], [D, 1]]);
    }
    lb.set('A', 'mid', [[0, 1], [swap, 1], ...smoothCurve(swap, b3, (u) => 1 - 0.60 * smoothstep(u)), [D, 0.35]]);
    lb.set('A', 'filter', [[0, 0], [b2, 0], ...smoothCurve(b2, D, (u) => 0.55 * smoothstep(u))]);
    lb.set('A', 'midPocket', [[0, 0], [swap, 0.65], [b3, 0.75], [D, 0.75]]);
    lb.set('A', 'high', [[0, 1], [b2, 0.9], [b3, 0.7], [D, 0.3]]);
    lb.set('A', 'gain', [[0, 1], [b3, 1], ...smoothCurve(b3, D, cosDown)]);
    lb.set('A', 'echo', [[0, 0], [b3, 0], [Math.max(b3 + 0.05, D - 0.35 * beat), 0.55], [Math.max(b3 + 0.08, D - 0.04), 0], [D, 0]]);
    plan.automation = lb.build();
    plan.confidence = r3(clamp(0.8 + 0.12 * keyInfo.compatibility + 0.05 * dropB.confidence));
    return plan;
  }
  return null;
}

function planTeaserStabs(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  if (ga.downbeatConfidence < 0.20 || gb.downbeatConfidence < 0.20) return null;
  const rel = tempoRelation(ga.bpm, gb.bpm);
  const maxStretch = Math.min(8, settings.maxStretchPercent);
  if (rel.stretchPercent > maxStretch) return null;

  const barA = 4 * ga.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const dropB = maxSkip >= 4 ? findBDrop(b, B, gb, maxSkip) : null;

  const totalBars = 6; // 4-bar lead-in + 2-bar exit
  const tg = buildTempoGlide(totalBars, ga.period, rel);
  if (tg.duration > maxBlend) return null;
  const nativeA = totalBars * barA;
  const nativeB = nativeA * rel.ratio;
  const nativePreB = 4 * barA * rel.ratio;

  let bEntry: number | null = null;
  let arrivalTime = B.audibleStart;
  let usedVariant: 'teaser-stabs' | 'fill-to-drop' = 'teaser-stabs';
  if (dropB && dropB.time - nativePreB >= B.audibleStart && dropB.time + 2 * barA * rel.ratio <= B.audibleEnd) {
    bEntry = dropB.time - nativePreB;
    arrivalTime = dropB.time;
  } else {
    const bInfo = pickCleanBEntry(b, B, gb, nativeB, maxSkip);
    if (bInfo) {
      bEntry = bInfo.entry;
      arrivalTime = bInfo.entry + nativePreB;
    }
  }
  if (bEntry === null || bEntry + nativeB > B.audibleEnd) return null;

  // Check if A has a drum fill in its second half for fallback fill-to-drop labeling
  const fill = a.dj?.fills.find((f) => f.barEnd >= A.audibleStart + (A.audibleEnd - A.audibleStart) * 0.5 && f.barEnd + 2 * barA <= A.audibleEnd);
  if (!dropB && fill) usedVariant = 'fill-to-drop';

  const handoffs = findHandoffs(a, A, ga, 4 * barA, 2 * barA, preferredHandoffA, 0.45);
  for (const handoff of handoffs) {
    const aExit = handoff - 4 * barA;
    if (aExit < A.audibleStart + 0.02 || aExit + nativeA > A.audibleEnd) continue;

    const D = tg.duration;
    const swap = r3(tg.tOfA(4 * barA));
    const b1 = r3(tg.tOfA(barA));
    const b2 = r3(tg.tOfA(2 * barA));
    const b3 = r3(tg.tOfA(3 * barA));
    const beat = tg.beatAtSwap;

    const plan = makeBasePlan(a, b, A, B, settings, 'teaser-stabs', 'beatmatch_blend', aExit, bEntry, D, swap, 0);
    plan.tempoA = tg.tempoA;
    plan.tempoB = tg.tempoB;
    plan.djDsp = {
      clubCrossoverHz: 250,
      monoBassBelowHz: 120,
      filterQ: { A: 1.8, B: 1.9 },
      riser: usedVariant === 'fill-to-drop' ? { fromHz: 350, toHz: 7000, q: 2.2 } : undefined,
      softClipMaster: true,
    };
    plan.echo = {
      delay: clampEchoDelay(0.75 * gb.period),
      feedback: 0.46,
      width: 0.8,
      lowpassHz: 5200,
      interp: 'hermite',
      sidechainDuck: 0.45,
      clearAt: D,
    };
    plan.beatAlign = {
      bpmA: ga.bpm,
      bpmB: gb.bpm,
      relation: rel.m,
      ratio: Math.round(rel.ratio * 1e5) / 1e5,
      stretchPercent: Math.round(rel.stretchPercent * 100) / 100,
      overlapBeats: totalBars * 4,
      phraseAligned: A.phrases.some((p) => Math.abs(p - handoff) <= 0.08),
      glide: tg.glide,
    };
    plan.entrySelection = {
      kind: bEntry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bEntry - B.audibleStart),
      arrivalTime: r3(arrivalTime),
      confidence: r3(dropB?.confidence ?? gb.downbeatConfidence),
    };
    (plan.debug.djLab as Record<string, unknown>).variant = usedVariant;

    const lb = new LaneBuilder(D, 0);
    // Bar 1 beats 1..2 and Bar 3 beats 1..2 teaser stabs of B with HPF + echo throw on stab tails
    const stab1End = r3(Math.min(b1, tg.tOfA(2 * ga.period)));
    const stab2End = r3(Math.min(swap, tg.tOfA(2 * barA + 2 * ga.period)));
    const tailDur = 1.2 * beat;
    const echo1Peak = r3(Math.min(b2 - 0.08, stab1End));
    const echo1Pre = r3(Math.max(0.02, echo1Peak - 0.04));
    const echo1End = r3(Math.min(b2 - 0.02, echo1Peak + tailDur));
    const echo2Peak = r3(Math.min(swap - 0.08, stab2End));
    const echo2Pre = r3(Math.max(b2 + 0.02, echo2Peak - 0.04));
    const echo2End = r3(Math.min(swap - 0.02, echo2Peak + tailDur));

    lb.set('B', 'gain', [
      [0, 0],
      [0.015, 0.78],
      [Math.max(0.03, stab1End - 0.04), 0.78],
      [stab1End, 0],
      [b2, 0],
      [b2 + 0.015, 0.78],
      [Math.max(b2 + 0.03, stab2End - 0.04), 0.78],
      [stab2End, 0],
      [Math.max(stab2End + 0.02, swap - 0.02), 0],
      [swap, 1],
      [D, 1],
    ]);
    lb.set('B', 'filter', [[0, 0.55], [Math.max(0.05, swap - 0.05), 0.55], [swap, 0], [D, 0]]);
    lb.set('B', 'echo', [
      [0, 0],
      [echo1Pre, 0],
      [echo1Peak, 0.58],
      ...smoothCurve(echo1Peak, echo1End, (u) => 0.58 * (1 - smoothstep(u)), 4),
      [b2, 0],
      [echo2Pre, 0],
      [echo2Peak, 0.58],
      ...smoothCurve(echo2Peak, echo2End, (u) => 0.58 * (1 - smoothstep(u)), 4),
      [D, 0],
    ]);
    lb.set('A', 'midPocket', [
      [0, 0],
      [0.02, 0.65],
      [stab1End, 0],
      [b2, 0],
      [b2 + 0.02, 0.65],
      [stab2End, 0],
      [swap, 0.7],
      [D, 0.7],
    ]);
    snapBassSwap(lb, swap, beat, D);
    lb.set('A', 'mid', [[0, 1], [Math.max(0, swap - 0.5 * beat), 1], ...smoothCurve(Math.max(0, swap - 0.5 * beat), Math.min(D, swap + 2.5 * beat), (u) => 1 - 0.62 * smoothstep(u)), [D, 0.38]]);
    lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
    lb.set('A', 'filter', [[0, 0], [b3, 0], ...smoothCurve(b3, D, (u) => 0.6 * smoothstep(u))]);
    lb.set('A', 'echo', [[0, 0], [swap, 0], [Math.max(swap + 0.04, D - 0.35 * beat), 0.5], [Math.max(swap + 0.08, D - 0.04), 0], [D, 0]]);
    if (usedVariant === 'fill-to-drop') {
      lb.set('A', 'riser', [[0, 0], [b3, 0], ...smoothCurve(b3, Math.max(b3 + 0.05, swap - 0.02), (u) => 0.7 * smoothstep(u)), [swap, 0], [D, 0]]);
    }
    plan.automation = lb.build();
    plan.confidence = r3(clamp(0.79 + (dropB ? 0.08 : 0)));
    return plan;
  }
  return null;
}

function exactPreBars(barA: number, minSec: number, maxSec: number): number {
  let bars = 2;
  while (bars * barA < minSec && bars < 4) bars++;
  while (bars * barA > maxSec && bars > 1) bars--;
  return r3(bars * barA);
}

function planSlamOnTheOne(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  if (ga.downbeatConfidence < 0.35 || gb.downbeatConfidence < 0.35) return null;
  const beatA = ga.period;
  const barA = 4 * beatA;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const pre = exactPreBars(barA, 2.6, 5.6);
  const tail = r3(clamp(6 * gb.period, 2.2, 4.5));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const bEntry = bInfo.firstDownbeat;
  const bDelay = pre;
  const D = r3(pre + tail);
  if (D > maxBlend || bEntry + tail > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const vacuum = clamp(0.08 * beatA, 0.025, 0.045);
    const cutAt = r3(Math.max(0.1, pre - vacuum));
    const finalBarStart = r3(Math.max(0, pre - barA));
    const throwStart = r3(Math.max(finalBarStart, pre - beatA));
    const fxClear = r3(Math.min(D, bDelay + 2.2 * gb.period));

    const plan = makeBasePlan(a, b, A, B, settings, 'slam-on-the-one', 'drop_mix', aExit, bEntry, D, pre, bDelay);
    plan.echo = {
      delay: clampEchoDelay(0.5 * beatA),
      feedback: 0.48,
      width: 0.82,
      lowpassHz: 4800,
      interp: 'hermite',
      sidechainDuck: 0.45,
      clearAt: fxClear,
    };
    plan.reverb = {
      decay: 0.72,
      highpassHz: 340,
      damp: 0.32,
      clearAt: fxClear,
      sidechainDuck: 0.35,
    };
    plan.djDsp = {
      filterQ: { A: 2.4, B: 1.9 },
      riser: { fromHz: 320, toHz: 5200, q: 2.2 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bEntry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bEntry - B.audibleStart),
      arrivalTime: r3(bEntry),
      confidence: r3(gb.downbeatConfidence),
    };

    const lb = new LaneBuilder(D, bDelay);
    const sweepStart = r3(Math.max(0, pre - 2 * barA));
    lb.set('A', 'gain', [[0, 1], [Math.max(0, cutAt - 0.015), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [finalBarStart, 1], ...smoothCurve(finalBarStart, cutAt, (u) => 1 - smoothstep(u)), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [sweepStart, 0], ...smoothCurve(sweepStart, cutAt, (u) => 0.80 * smoothstep(u)), [D, 0.80]]);
    lb.set('A', 'riser', [[0, 0], [sweepStart, 0], ...smoothCurve(sweepStart, Math.max(sweepStart + 0.04, cutAt - 0.015), (u) => 0.48 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    lb.set('A', 'echo', [[0, 0], [throwStart, 0], [Math.max(throwStart + 0.02, cutAt - 0.01), 0.72], [cutAt, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [throwStart, 0], [Math.max(throwStart + 0.02, cutAt - 0.01), 0.55], [cutAt, 0], [D, 0]]);
    const bSpan = Math.max(0.05, D - bDelay);
    const openDur = Math.min(bSpan, Math.max(0.08, 0.4 * gb.period));
    lb.set('B', 'gain', [[0, 0], [0.015, 1], [bSpan, 1]]);
    lb.set('B', 'low', [[0, 1], [bSpan, 1]]);
    lb.set('B', 'filter', [...smoothCurve(0, openDur, (u) => -0.18 * (1 - smoothstep(u))), [bSpan, 0]]);
    plan.automation = lb.build();
    plan.confidence = 0.80;
    return plan;
  }
  return null;
}

function planSubmergeEmerge(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const rel = tempoRelation(ga.bpm, gb.bpm);
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const beatA = ga.period;
  const barA = 4 * beatA;
  const barB = 4 * gb.period;

  // Prefer tempo-locked beatmatch tunnel when BPMs match cleanly; fall back to bar-synced crossfade
  const canLock = rel.stretchPercent <= Math.min(10, settings.maxStretchPercent);
  const lockBars = canLock && (4 * barA) / ((1 + 1 / rel.ratio) / 2) <= maxBlend ? 4 : 0;

  if (lockBars > 0) {
    const tg = buildTempoGlide(lockBars, beatA, rel);
    const nativeA = lockBars * barA;
    const nativeB = nativeA * rel.ratio;
    const bInfo = B.audibleEnd - B.audibleStart > nativeB + 2 ? pickCleanBEntry(b, B, gb, nativeB, maxSkip) : null;
    if (bInfo) {
      const handoffs = findHandoffs(a, A, ga, nativeA, 0.05, preferredHandoffA, 0.45);
      for (const handoff of handoffs) {
        const aExit = handoff - nativeA;
        if (aExit < A.audibleStart + 0.02 || aExit + nativeA > A.audibleEnd) continue;
        const D = tg.duration;
        const swap = tg.swapAt;
        const plan = makeBasePlan(a, b, A, B, settings, 'submerge-emerge', 'beatmatch_blend', aExit, bInfo.entry, D, swap, 0);
        plan.tempoA = tg.tempoA;
        plan.tempoB = tg.tempoB;
        plan.beatAlign = {
          bpmA: ga.bpm,
          bpmB: gb.bpm,
          relation: rel.m,
          ratio: Math.round(rel.ratio * 1e5) / 1e5,
          stretchPercent: Math.round(rel.stretchPercent * 100) / 100,
          overlapBeats: lockBars * 4,
          phraseAligned: A.phrases.some((p) => Math.abs(p - handoff) <= 0.08),
          glide: tg.glide,
        };
        plan.reverb = { decay: 0.72, highpassHz: 320, damp: 0.40, sidechainDuck: 0.35, clearAt: D };
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 2.0, B: 1.85 },
          sidechainDuckA: { depth: 0.38, releaseMs: 95 },
          softClipMaster: true,
        };
        plan.entrySelection = {
          kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
          skippedSeconds: r3(bInfo.entry - B.audibleStart),
          arrivalTime: r3(bInfo.firstDownbeat),
          confidence: r3(gb.downbeatConfidence),
        };
        const bInitRamp = Math.min(0.035, swap * 0.2);
        const lb = new LaneBuilder(D, 0);
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
        lb.set('B', 'gain', [[0, 0], [bInitRamp, 0.25], ...smoothCurve(bInitRamp, swap, (u) => 0.25 + 0.75 * sinUp(u)), [D, 1]]);
        snapBassSwap(lb, swap, tg.beatAtSwap, D);
        lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, swap, (u) => -0.28 * smoothstep(u)), ...smoothCurve(swap, D, (u) => -0.28 - 0.54 * smoothstep(u))]);
        lb.set('B', 'filter', [...smoothCurve(0, Math.min(D, swap + 0.75 * tg.beatAtSwap), (u) => -0.60 * (1 - smoothstep(u))), [D, 0]]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - 2 * tg.beatAtSwap), Math.min(D, swap + tg.beatAtSwap), (u) => 0.72 * smoothstep(u)), [D, 0.72]]);
        lb.set('A', 'reverb', [[0, 0], [swap * 0.4, 0.26], [swap, 0.34], [D, 0]]);
        plan.automation = lb.build();
        plan.confidence = 0.82;
        return plan;
      }
    }
  }

  const pre = r3(clamp(2 * barA, 2.6, 5.0));
  const tail = r3(clamp(2 * barB, 2.8, 5.4));
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;
  const bDelay = r3(Math.max(0, pre - Math.min(pre * 0.55, bInfo.pickup + 1.5 * gb.period)));
  const D = r3(Math.max(pre + 0.8 * gb.period, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.48);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;
    const plan = makeBasePlan(a, b, A, B, settings, 'submerge-emerge', 'crossfade', aExit, bInfo.entry, D, pre, bDelay);
    plan.reverb = { decay: 0.72, highpassHz: 320, damp: 0.40, sidechainDuck: 0.35, clearAt: D };
    plan.djDsp = {
      clubCrossoverHz: 250,
      monoBassBelowHz: 120,
      filterQ: { A: 2.0, B: 1.85 },
      sidechainDuckA: { depth: 0.38, releaseMs: 95 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };
    const lb = new LaneBuilder(D, bDelay);
    const aFadeStart = Math.max(0, pre - 1.5 * beatA);
    lb.set('A', 'gain', [[0, 1], [aFadeStart, 1], ...smoothCurve(aFadeStart, pre + Math.min(0.6, 0.5 * beatA), cosDown), [D, 0]]);
    lb.set('A', 'low', [[0, 1], ...smoothCurve(Math.max(0, pre - 2 * beatA), pre, (u) => 1 - smoothstep(u)), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, pre, (u) => -0.82 * smoothstep(u)), [D, -0.82]]);
    lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, pre - 2 * beatA), pre, (u) => 0.68 * smoothstep(u)), [D, 0.68]]);
    lb.set('A', 'reverb', [[0, 0], [Math.max(0, pre - 2 * beatA), 0.25], [Math.max(0.05, pre - 0.04), 0.34], [pre, 0], [D, 0]]);
    applySmoothBEntry(lb, D, bDelay, gb.period, bInfo, -0.36, 0.85);
    plan.automation = lb.build();
    plan.confidence = 0.82;
    return plan;
  }
  return null;
}

function planAirPeelHandoff(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const beatA = ga.period;
  const barA = 4 * beatA;
  const barB = 4 * gb.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const pre = r3(clamp(2 * barA, 2.4, 4.4));
  const tail = r3(clamp(2 * barB, 2.8, 5.2));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const bDelay = r3(Math.max(0, pre - Math.min(pre * 0.5, bInfo.pickup + barB * 0.5)));
  const D = r3(Math.max(pre + 2 * gb.period, bDelay + bInfo.pickup + tail));
  const aOverlapTail = r3(Math.min(D - pre, 2.2 * gb.period));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, Math.max(0.1, aOverlapTail), preferredHandoffA, 0.48);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre + aOverlapTail > A.audibleEnd) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'air-peel-handoff', 'crossfade', aExit, bInfo.entry, D, pre, bDelay);
    plan.reverb = {
      decay: 0.72,
      highpassHz: 480,
      damp: 0.30,
      sidechainDuck: 0.35,
      clearAt: D,
    };
    plan.djDsp = {
      clubCrossoverHz: 250,
      monoBassBelowHz: 120,
      filterQ: { A: 1.5, B: 1.4 },
      sidechainDuckA: { depth: 0.42, releaseMs: 100 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const aEnd = r3(Math.min(D, pre + aOverlapTail));
    const lowKillAt = r3(Math.max(0.2, Math.min(pre, bDelay + bInfo.pickup + 0.05)));
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'low', [[0, 1], ...smoothCurve(Math.max(0, lowKillAt - 1.5 * beatA), lowKillAt, (u) => 1 - smoothstep(u)), [D, 0]]);
    lb.set('A', 'mid', [[0, 1], ...smoothCurve(Math.max(0, lowKillAt - beatA), aEnd, (u) => 1 - 0.68 * smoothstep(u)), [D, 0.32]]);
    lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, lowKillAt - beatA), pre, (u) => 0.72 * smoothstep(u)), [D, 0.72]]);
    lb.set('A', 'filter', [[0, 0], ...smoothCurve(Math.max(0, lowKillAt - 1.5 * beatA), aEnd, (u) => 0.62 * smoothstep(u)), [D, 0.62]]);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, pre - 0.5 * beatA), 1], ...smoothCurve(Math.max(0, pre - 0.5 * beatA), aEnd, cosDown), [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [Math.max(0, lowKillAt - beatA), 0.26], [pre, 0.42], [aEnd, 0], [D, 0]]);
    applySmoothBEntry(lb, D, bDelay, gb.period, bInfo, -0.28, 0.65);
    plan.automation = lb.build();
    plan.confidence = 0.82;
    return plan;
  }
  return null;
}

function planTempoBridgeStyle(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  styleId: 'half-double-gearshift' | 'tempo-ladder-ride',
  preferredHandoffA?: number,
): TransitionPlan | null {
  const rel = tempoRelation(ga.bpm, gb.bpm);
  if (styleId === 'half-double-gearshift') {
    if ((rel.m !== 2 && rel.m !== 0.5) || rel.stretchPercent > Math.min(12, settings.maxStretchPercent)) return null;
  } else {
    if (rel.m !== 1 || rel.stretchPercent <= 4 || rel.stretchPercent > 18) return null;
  }

  const barA = 4 * ga.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const barCandidates = ([8, 4] as const).filter((bars) => (bars * barA) / ((1 + 1 / rel.ratio) / 2) <= maxBlend);
  if (!barCandidates.length) return null;

  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  for (const bars of barCandidates) {
    const tg = buildTempoGlide(bars, ga.period, rel);
    const nativeA = bars * barA;
    const nativeB = nativeA * rel.ratio;
    if (nativeB + 2 >= B.audibleEnd - B.audibleStart) continue;

    const bInfo = pickCleanBEntry(b, B, gb, nativeB, maxSkip);
    if (!bInfo) continue;

    const handoffs = findHandoffs(a, A, ga, nativeA, 0.05, preferredHandoffA, 0.45);
    for (const handoff of handoffs) {
      const aExit = handoff - nativeA;
      if (aExit < A.audibleStart + 0.02 || aExit + nativeA > A.audibleEnd) continue;

      const D = tg.duration;
      const swap = tg.swapAt;
      const beat = tg.beatAtSwap;
      const keyCompat = camelotCompatibility(A.key.camelot, B.key.camelot).score;
      const plan = makeBasePlan(a, b, A, B, settings, styleId, 'tempo_bridge', aExit, bInfo.entry, D, swap, 0);
      plan.tempoA = tg.tempoA;
      plan.tempoB = tg.tempoB;
      plan.beatAlign = {
        bpmA: ga.bpm,
        bpmB: gb.bpm,
        relation: rel.m,
        ratio: Math.round(rel.ratio * 1e5) / 1e5,
        stretchPercent: Math.round(rel.stretchPercent * 100) / 100,
        overlapBeats: bars * 4,
        phraseAligned: A.phrases.some((p) => Math.abs(p - handoff) <= 0.08),
        glide: tg.glide,
      };
      plan.entrySelection = {
        kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
        skippedSeconds: r3(bInfo.entry - B.audibleStart),
        arrivalTime: r3(bInfo.firstDownbeat),
        confidence: r3(gb.downbeatConfidence),
      };

      const lb = new LaneBuilder(D, 0);
      const bInitRamp = Math.min(0.035, swap * 0.25);
      const revStart = Math.max(0, swap - beat);
      const revPeakAt = Math.min(D, swap + beat);
      plan.reverb = {
        decay: 0.72,
        highpassHz: 320,
        damp: 0.34,
        sidechainDuck: 0.35,
        clearAt: D,
      };
      if (styleId === 'half-double-gearshift') {
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.9, B: 1.5 },
          sidechainDuckA: { depth: 0.42, releaseMs: 110 },
          riser: { fromHz: 320, toHz: 4800, q: 1.9 },
          softClipMaster: true,
        };
        const riserStart = Math.max(0, swap - 2 * beat);
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
        lb.set('B', 'gain', [[0, 0], [bInitRamp, 0.18], ...smoothCurve(bInitRamp, swap, (u) => 0.18 + 0.82 * sinUp(u)), [D, 1]]);
        snapBassSwap(lb, swap, beat, D);
        lb.set('A', 'filter', [[0, 0], [riserStart, 0], ...smoothCurve(riserStart, D, (u) => 0.38 * smoothstep(u))]);
        lb.set('A', 'riser', [[0, 0], [riserStart, 0], ...smoothCurve(riserStart, Math.max(riserStart + 0.04, swap - 0.02), (u) => 0.42 * smoothstep(u)), [swap, 0], [D, 0]]);
        lb.set('B', 'high', [...smoothCurve(0, swap, (u) => 0.45 + 0.55 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.65 * smoothstep(u))]);
        lb.set('B', 'mid', [[0, 0.28], ...smoothCurve(0, swap, (u) => 0.28 + 0.72 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + beat), (u) => 0.78 * smoothstep(u)), [D, 0.78]]);
        lb.set('A', 'reverb', [[0, 0], [revStart, 0], ...smoothCurve(revStart, revPeakAt, (u) => 0.35 * smoothstep(u), 4), ...smoothCurve(revPeakAt, D, (u) => 0.35 * (1 - smoothstep(u)), 4)]);
        plan.confidence = 0.86;
      } else {
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.7, B: 1.5 },
          sidechainDuckA: { depth: 0.42, releaseMs: 110 },
          softClipMaster: true,
        };
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
        lb.set('B', 'gain', [[0, 0], [bInitRamp, 0.22], ...smoothCurve(bInitRamp, swap, (u) => 0.22 + 0.78 * sinUp(u)), [D, 1]]);
        snapBassSwap(lb, swap, beat, D);
        lb.set('B', 'filter', [...smoothCurve(0, swap, (u) => -0.35 * (1 - smoothstep(u))), [D, 0]]);
        lb.set('A', 'filter', [[0, 0], [swap, 0], ...smoothCurve(swap, D, (u) => 0.42 * smoothstep(u))]);
        lb.set('B', 'high', [...smoothCurve(0, swap, (u) => 0.45 + 0.55 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.65 * smoothstep(u))]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + beat), (u) => 0.78 * smoothstep(u)), [D, 0.78]]);
        lb.set('A', 'reverb', [[0, 0], [revStart, 0], ...smoothCurve(revStart, revPeakAt, (u) => 0.35 * smoothstep(u), 4), ...smoothCurve(revPeakAt, D, (u) => 0.35 * (1 - smoothstep(u)), 4)]);
        plan.confidence = r3(clamp(0.82 + 0.04 * keyCompat));
      }

      plan.automation = lb.build();
      return plan;
    }
  }
  return null;
}

function planFilterStutterDrop(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const beatA = ga.period;
  const barA = 4 * beatA;
  const barB = 4 * gb.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const pre = r3(clamp(2 * barA, 2.4, 4.8));
  const tail = r3(clamp(1.5 * barB, 2.2, 4.5));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const bDelay = r3(Math.max(0, pre - Math.min(pre * 0.4, bInfo.pickup)));
  const D = r3(Math.max(pre + 1.5 * gb.period, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const cutAt = r3(Math.max(0.1, pre - 0.025));
    const fxClear = r3(Math.min(D, pre + 2.5 * gb.period));
    const plan = makeBasePlan(a, b, A, B, settings, 'filter-stutter-drop', 'drop_mix', aExit, bInfo.entry, D, pre, bDelay);
    plan.echo = {
      delay: clampEchoDelay(0.5 * ga.period),
      feedback: 0.48,
      width: 0.78,
      lowpassHz: 5000,
      interp: 'hermite',
      sidechainDuck: 0.32,
      clearAt: fxClear,
    };
    plan.reverb = {
      decay: 0.74,
      highpassHz: 300,
      damp: 0.30,
      sidechainDuck: 0.30,
      clearAt: fxClear,
    };
    plan.djDsp = {
      filterQ: { A: 2.3, B: 1.6 },
      riser: { fromHz: 320, toHz: 5600, q: 2.1 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const halfBeat = 0.5 * ga.period;
    const stutterPts: Points = [[0, 0]];
    for (let k = 1; ; k++) {
      const t = r3(k * halfBeat);
      if (t >= cutAt - 0.05) break;
      const val = k % 2 === 1 ? -0.58 : clamp(0.12 + 0.12 * (k / 2), 0.12, 0.62);
      stutterPts.push([t, r3(val)]);
    }
    stutterPts.push([cutAt, 0.62], [D, 0.62]);
    const fxStart = Math.max(0, cutAt - 1.5 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, cutAt - 0.015), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [r3(pre * 0.48), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'filter', stutterPts);
    lb.set('A', 'echo', [[0, 0], [fxStart, 0], [Math.max(fxStart + 0.02, cutAt - 0.015), 0.65], [cutAt, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [fxStart, 0], [Math.max(fxStart + 0.02, cutAt - 0.015), 0.52], [cutAt, 0], [D, 0]]);
    lb.set('A', 'riser', [[0, 0], [r3(pre * 0.45), 0], ...smoothCurve(r3(pre * 0.45), Math.max(r3(pre * 0.45) + 0.05, cutAt - 0.015), (u) => 0.48 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    applySmoothBEntry(lb, D, bDelay, gb.period, bInfo, -0.24, 0.50);
    plan.automation = lb.build();
    plan.confidence = 0.82;
    return plan;
  }
  return null;
}

function planRiserTensionHijack(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  preferredHandoffA?: number,
): TransitionPlan | null {
  if (ga.downbeatConfidence < 0.35 || gb.downbeatConfidence < 0.35) return null;
  const beatA = ga.period;
  const barA = 4 * beatA;
  const barB = 4 * gb.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const pre = exactPreBars(barA, 3.0, 6.0);
  const tail = r3(clamp(2 * barB, 2.8, 5.0));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const hasExactPickup = bInfo.pickup > 0 && bInfo.pickup <= pre - barA;
  const bEntry = hasExactPickup ? bInfo.entry : bInfo.firstDownbeat;
  const effectivePickup = hasExactPickup ? bInfo.pickup : 0;
  const bDelay = r3(pre - effectivePickup);
  const D = r3(Math.max(pre + tail, bDelay + effectivePickup + tail));
  if (D > maxBlend || bEntry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.48);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const vacuum = clamp(0.10 * beatA, 0.03, 0.06);
    const cutAt = r3(Math.max(0.1, pre - vacuum));
    const fxClear = r3(Math.min(D, pre + 3.0 * gb.period));
    const echoStart = Math.max(0, cutAt - 2 * beatA);
    const revStart = Math.max(0, cutAt - 2 * beatA);

    const plan = makeBasePlan(a, b, A, B, settings, 'riser-tension-hijack', 'drop_mix', aExit, bEntry, D, pre, bDelay);
    plan.echo = {
      delay: clampEchoDelay(0.5 * beatA),
      feedback: 0.55,
      width: 0.85,
      lowpassHz: 5200,
      interp: 'hermite',
      sidechainDuck: 0.40,
      clearAt: fxClear,
    };
    plan.reverb = {
      decay: 0.80,
      highpassHz: 300,
      damp: 0.28,
      clearAt: fxClear,
      sidechainDuck: 0.35,
    };
    plan.djDsp = {
      filterQ: { A: 2.4, B: 1.9 },
      riser: { fromHz: 240, toHz: 7500, q: 2.8 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bEntry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bEntry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const lb = new LaneBuilder(D, bDelay);
    const sweepStart = r3(Math.max(0, pre - 2 * barA));
    lb.set('A', 'gain', [[0, 1], [Math.max(0, cutAt - 0.015), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [sweepStart, 1], ...smoothCurve(sweepStart, cutAt, (u) => 1 - smoothstep(u)), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [sweepStart, 0], ...smoothCurve(sweepStart, cutAt, (u) => 0.82 * smoothstep(u)), [D, 0.82]]);
    lb.set('A', 'riser', [[0, 0], [sweepStart, 0], ...smoothCurve(sweepStart, Math.max(sweepStart + 0.05, cutAt - 0.015), (u) => 0.98 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    lb.set('A', 'echo', [[0, 0], [echoStart, 0], [Math.max(echoStart + 0.02, cutAt - 0.015), 0.65], [cutAt, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [revStart, 0], [Math.max(revStart + 0.02, cutAt - 0.015), 0.58], [cutAt, 0], [D, 0]]);

    const bSpan = Math.max(0.05, D - bDelay);
    if (effectivePickup > 0.03) {
      const gRamp = Math.min(bSpan, effectivePickup + 0.15 * gb.period);
      const initRamp = Math.min(0.025, gRamp * 0.35);
      const atPickup = Math.min(bSpan, effectivePickup);
      const fEnd = Math.min(bSpan, effectivePickup + 0.4 * gb.period);
      lb.set('B', 'gain', [[0, 0], [initRamp, 0.72], ...smoothCurve(initRamp, gRamp, (u) => 0.72 + 0.28 * sinUp(u)), [bSpan, 1]]);
      lb.set('B', 'low', [[0, 0.55], [atPickup, 1], [bSpan, 1]]);
      lb.set('B', 'filter', [[0, -0.22], [atPickup, -0.18], ...smoothCurve(atPickup, fEnd, (u) => -0.18 * (1 - smoothstep(u)), 4), [bSpan, 0]]);
    } else {
      const fEnd = Math.min(bSpan, Math.max(0.08, 0.4 * gb.period));
      lb.set('B', 'gain', [[0, 0], [Math.min(0.015, bSpan * 0.2), 1], [bSpan, 1]]);
      lb.set('B', 'low', [[0, 1], [bSpan, 1]]);
      lb.set('B', 'filter', [...smoothCurve(0, fEnd, (u) => -0.18 * (1 - smoothstep(u))), [bSpan, 0]]);
    }
    const revDur = Math.min(bSpan, Math.max(0.2, effectivePickup + 0.8 * gb.period));
    lb.set('B', 'reverb', [...smoothCurve(0, revDur, (u) => 0.22 * (1 - smoothstep(u))), [bSpan, 0]]);

    plan.automation = lb.build();
    plan.confidence = 0.83;
    return plan;
  }
  return null;
}

const RELAXED_GRID_STYLES = new Set<DjLabStyleId>([
  'space-reverb-wash',
  'submerge-emerge',
  'air-peel-handoff',
  'club-echo-drop',
  'club-slowing-echo',
  'spiral-echo-launch',
  'club-vinyl-brake',
  'backspin-slam',
  'beat-gate-cut',
  'filter-stutter-drop',
]);

export function planDjLabTransition(
  a: DjLabTrack,
  b: DjLabTrack,
  settings: AutoMixSettings,
  styleId: DjLabStyleId,
  preferredHandoffA?: number,
): TransitionPlan | null {
  if (!settings.enabled || !Number.isFinite(settings.maxBlendSeconds) || settings.maxBlendSeconds <= 0) return null;
  const A = validAnalysis(a);
  const B = validAnalysis(b);
  if (!A || !B) return null;
  const requireStable = !RELAXED_GRID_STYLES.has(styleId);
  const ga = validGrid(A, requireStable);
  const gb = validGrid(B, requireStable);
  if (!ga || !gb) return null;

  switch (styleId) {
    case 'club-beatmatch-blend':
    case 'cross-filter-x-swap':
    case 'sidechain-pump-blend':
    case 'eq-ghost-blend':
      return planBeatmatchStyle(a, b, A, B, ga, gb, settings, styleId, preferredHandoffA);
    case 'club-loop-roll':
      return planClubLoopRoll(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'club-echo-drop':
      return planClubEchoDrop(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'club-slowing-echo':
      return planClubSlowingEcho(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'club-vinyl-brake':
      return planClubVinylBrake(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'fakeout-drop-swap':
      return planFakeoutDropSwap(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'loop-b-intro-lock':
      return planLoopBIntroLock(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'space-reverb-wash':
      return planSpaceReverbWash(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'spiral-echo-launch':
      return planSpiralEchoLaunch(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'backspin-slam':
      return planBackspinSlam(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'beat-gate-cut':
      return planBeatGateCut(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'double-drop':
      return planDoubleDrop(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'teaser-stabs':
      return planTeaserStabs(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'slam-on-the-one':
      return planSlamOnTheOne(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'submerge-emerge':
      return planSubmergeEmerge(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'air-peel-handoff':
      return planAirPeelHandoff(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'half-double-gearshift':
    case 'tempo-ladder-ride':
      return planTempoBridgeStyle(a, b, A, B, ga, gb, settings, styleId, preferredHandoffA);
    case 'filter-stutter-drop':
      return planFilterStutterDrop(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'riser-tension-hijack':
      return planRiserTensionHijack(a, b, A, B, ga, gb, settings, preferredHandoffA);
    default:
      return null;
  }
}

const SHOCKER_STYLES = new Set<DjLabStyleId>([
  'backspin-slam',
  'club-vinyl-brake',
  'beat-gate-cut',
  'spiral-echo-launch',
  'double-drop',
  'club-loop-roll',
  'fakeout-drop-swap',
  'filter-stutter-drop',
  'riser-tension-hijack',
  'slam-on-the-one',
]);

const FX_STYLES = new Set<DjLabStyleId>([
  'club-loop-roll',
  'fakeout-drop-swap',
  'loop-b-intro-lock',
  'space-reverb-wash',
  'teaser-stabs',
  'club-slowing-echo',
  'club-echo-drop',
]);

const LOOP_FAMILY = new Set<DjLabStyleId>([
  'club-loop-roll',
  'fakeout-drop-swap',
  'loop-b-intro-lock',
]);

const ECHO_FAMILY = new Set<DjLabStyleId>([
  'club-echo-drop',
  'club-slowing-echo',
  'spiral-echo-launch',
  'space-reverb-wash',
]);

const FILTER_FAMILY = new Set<DjLabStyleId>([
  'cross-filter-x-swap',
  'submerge-emerge',
  'filter-stutter-drop',
  'air-peel-handoff',
]);

const BLEND_FAMILY = new Set<DjLabStyleId>([
  'club-beatmatch-blend',
  'eq-ghost-blend',
  'sidechain-pump-blend',
  'tempo-ladder-ride',
]);

function cooldownPenalty(styleId: DjLabStyleId, history: DjLabStyleId[]): number {
  if (!history.length) return 0;
  const maxLookback = SHOCKER_STYLES.has(styleId) || LOOP_FAMILY.has(styleId) ? 5 : FX_STYLES.has(styleId) || FILTER_FAMILY.has(styleId) || ECHO_FAMILY.has(styleId) ? 3 : 2;
  let penalty = 0;
  for (let dist = 1; dist <= Math.min(maxLookback, history.length); dist++) {
    const prev = history[history.length - dist];
    if (prev === styleId) {
      if (SHOCKER_STYLES.has(styleId)) penalty += dist <= 2 ? 1.8 : 1.1;
      else if (FX_STYLES.has(styleId)) penalty += dist === 1 ? 0.95 : dist === 2 ? 0.65 : 0.25;
      else penalty += dist === 1 ? 0.55 : 0.22;
    } else {
      if (SHOCKER_STYLES.has(styleId) && SHOCKER_STYLES.has(prev) && dist <= 2) {
        // Avoid chaining two different shocker FX back-to-back
        penalty += dist === 1 ? 0.55 : 0.25;
      }
      if (ECHO_FAMILY.has(styleId) && ECHO_FAMILY.has(prev) && dist <= 3) {
        penalty += dist === 1 ? 0.55 : dist === 2 ? 0.28 : 0.12;
      }
      if (FILTER_FAMILY.has(styleId) && FILTER_FAMILY.has(prev) && dist <= 3) {
        penalty += dist === 1 ? 0.52 : dist === 2 ? 0.25 : 0.10;
      }
      if (BLEND_FAMILY.has(styleId) && BLEND_FAMILY.has(prev) && dist <= 2) {
        penalty += dist === 1 ? 0.24 : 0.10;
      }
    }
    if (LOOP_FAMILY.has(styleId) && LOOP_FAMILY.has(prev)) {
      // Keep loop tricks sparse (~1 in 5–6 tracks) so they never take over a set
      penalty += [1.85, 1.35, 0.90, 0.50, 0.25][dist - 1] ?? 0;
    }
  }
  return penalty;
}

function pairStyleJitter(aId: string, bId: string, styleId: DjLabStyleId): number {
  const hash = parseInt(fnv1a(`${aId}|${bId}|${styleId}|dj-var-1`), 36);
  const unit = (hash % 1000) / 999;
  return (unit * 2 - 1) * 0.045;
}

const CHILL_BOOST_STYLES = new Set<DjLabStyleId>([
  'eq-ghost-blend',
  'club-beatmatch-blend',
  'space-reverb-wash',
  'submerge-emerge',
  'air-peel-handoff',
]);

const CLUB_BOOST_STYLES = new Set<DjLabStyleId>([
  'double-drop',
  'slam-on-the-one',
  'riser-tension-hijack',
  'sidechain-pump-blend',
  'filter-stutter-drop',
  'beat-gate-cut',
  'teaser-stabs',
]);

const CHAOS_BOOST_STYLES = new Set<DjLabStyleId>([
  'backspin-slam',
  'club-vinyl-brake',
  'spiral-echo-launch',
  'filter-stutter-drop',
  'riser-tension-hijack',
  'fakeout-drop-swap',
  'beat-gate-cut',
]);

export function chooseDjLabTransition(
  a: DjLabTrack,
  b: DjLabTrack,
  settings: AutoMixSettings,
  history: DjLabStyleId[] = [],
  preferredStyle?: DjLabStyleId,
  preferredHandoffA?: number,
): TransitionPlan | null {
  const disabledSet = new Set(settings.disabledDjStyles ?? []);
  if (preferredStyle && !disabledSet.has(preferredStyle)) {
    const preferred = planDjLabTransition(a, b, settings, preferredStyle, preferredHandoffA);
    if (preferred) {
      const djMeta = (preferred.debug.djLab as Record<string, unknown>) ?? {};
      djMeta.directorReasons = ['выбрано вручную'];
      preferred.debug.djLab = djMeta;
      return preferred;
    }
  }

  const A = validAnalysis(a);
  const B = validAnalysis(b);
  if (!A || !B) return null;
  const ga = validGrid(A, false);
  const gb = validGrid(B, false);
  if (!ga || !gb) return null;
  const bothStable = ga.stable && gb.stable;
  const profile = settings.djProfile ?? 'balanced';

  const rel = tempoRelation(ga.bpm, gb.bpm);
  const bpmGap = rel.stretchPercent;
  const bpmRatio = gb.bpm / ga.bpm;
  const keyCompat = camelotCompatibility(A.key.camelot, B.key.camelot).score;
  const gainA = computeNormGain(A, settings);
  const gainB = computeNormGain(B, settings);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const hasDropB = (b.dj?.drops.length ?? 0) > 0 || (maxSkip >= 4 && findBDrop(b, B, gb, maxSkip) !== null);
  const hasSafeLoopB =
    (b.dj?.safeLoops.some((l) => l.start <= B.audibleStart + 45 && l.meanVocal <= 0.35) ?? false) ||
    (B.intro.end - B.audibleStart >= 4 * gb.period &&
      measured(B, 'midDensity', B.audibleStart, Math.min(B.intro.end, B.audibleStart + 8 * gb.period)) <= 0.52);

  let best: { styleId: DjLabStyleId; plan: TransitionPlan; score: number; why: string[] } | null = null;

  for (const spec of DJ_LAB_STYLES) {
    if (disabledSet.has(spec.id)) continue;
    if (profile === 'chill' && (SHOCKER_STYLES.has(spec.id) || LOOP_FAMILY.has(spec.id))) continue;
    const plan = planDjLabTransition(a, b, settings, spec.id, preferredHandoffA);
    if (!plan) continue;

    const aLevel = measured(A, 'rmsDb', Math.max(A.audibleStart, plan.aExit - 8), Math.min(A.audibleEnd, plan.aExit + plan.swapAt)) + gainA;
    const bLevel = measured(B, 'rmsDb', plan.bEntry, Math.min(B.audibleEnd, plan.bEntry + 12)) + gainB;
    const energyDelta = Number.isFinite(aLevel) && Number.isFinite(bLevel) ? bLevel - aLevel : 0;

    let score = plan.confidence * 0.5;
    const why: string[] = [];

    if ((rel.m === 2 || rel.m === 0.5) && bpmGap <= 12 && spec.id === 'half-double-gearshift') {
      score += 0.34;
      why.push('математический 2:1 / 1:2 сдвиг темпа');
    }

    if (bpmGap > 5 && bpmGap <= 18 && rel.m === 1 && spec.id === 'tempo-ladder-ride') {
      score += 0.29;
      why.push('плавный pitch-ride мост темпа');
    }

    if (bpmGap <= 10 && bothStable) {
      if (keyCompat >= 0.65) {
        if (spec.id === 'double-drop') { score += hasDropB ? 0.29 : 0.16; why.push('совместимые BPM и тональность + дроп'); }
        if (spec.id === 'eq-ghost-blend') { score += 0.28; why.push('призрачная ротация EQ в тональности'); }
        if (spec.id === 'club-beatmatch-blend') { score += 0.27; why.push('гармоничное сведение'); }
        if (spec.id === 'cross-filter-x-swap') { score += 0.26; why.push('встречные фильтры в тональности'); }
        if (spec.id === 'sidechain-pump-blend') { score += 0.25; why.push('ритмический сайдчейн-грув'); }
        if (spec.id === 'submerge-emerge') { score += 0.24; why.push('подводный фильтр-туннель'); }
        if (spec.id === 'teaser-stabs') { score += hasDropB ? 0.24 : 0.14; why.push('тизеры перед дропом'); }
        if (spec.id === 'air-peel-handoff') { score += 0.23; why.push('воздушный срез верхов'); }
        if (spec.id === 'loop-b-intro-lock') { score += hasSafeLoopB ? 0.21 : 0.10; why.push('чистый луп интро B'); }
      } else if (keyCompat < 0.45) {
        if (spec.id === 'space-reverb-wash') { score += 0.34; why.push('конфликт тональностей → заморозка реверба'); }
        if (spec.id === 'submerge-emerge') { score += 0.25; why.push('конфликт тональностей → подводный LPF'); }
        if (spec.id === 'air-peel-handoff') { score += 0.24; why.push('конфликт тональностей → срез верхов'); }
        if (spec.id === 'slam-on-the-one') { score += 0.16; why.push('конфликт тональностей → чистый слэм'); }
        if (spec.id === 'filter-stutter-drop') { score += 0.20; }
        if (spec.id === 'cross-filter-x-swap') { score += 0.20; }
        if (spec.id === 'club-loop-roll') { score += 0.16; }
        if (spec.id === 'club-beatmatch-blend') { score += 0.12; }
      } else {
        if (spec.id === 'eq-ghost-blend') score += 0.26;
        if (spec.id === 'club-beatmatch-blend') score += 0.25;
        if (spec.id === 'cross-filter-x-swap') score += 0.24;
        if (spec.id === 'submerge-emerge') score += 0.23;
        if (spec.id === 'sidechain-pump-blend') score += 0.22;
        if (spec.id === 'air-peel-handoff') score += 0.21;
        if (spec.id === 'loop-b-intro-lock') score += hasSafeLoopB ? 0.18 : 0.10;
      }
    } else {
      // Incompatible BPM: lead with diverse non-loop club transitions; keep loops as spice
      if (bpmRatio >= 0.5 && bpmRatio <= 0.88) {
        if (spec.id === 'club-slowing-echo') { score += 0.34; why.push('сброс темпа вниз → замедляющееся эхо'); }
        if (spec.id === 'submerge-emerge') { score += 0.27; why.push('сброс темпа вниз → подводный фильтр'); }
        if (spec.id === 'club-vinyl-brake') { score += 0.26; why.push('сброс темпа вниз → виниловый тормоз'); }
        if (spec.id === 'air-peel-handoff') { score += 0.25; why.push('сброс темпа вниз → воздушный срез'); }
        if (spec.id === 'slam-on-the-one') { score += 0.20; why.push('сброс темпа вниз → слэм в сильную долю'); }
        if (spec.id === 'space-reverb-wash') score += 0.23;
        if (spec.id === 'backspin-slam') score += 0.22;
      }
      if (gb.bpm > ga.bpm) {
        if (spec.id === 'riser-tension-hijack') { score += 0.29; why.push('разгон темпа вверх → райзер-дроп'); }
        if (spec.id === 'filter-stutter-drop') { score += 0.28; why.push('разгон темпа вверх → фильтр-чоппер'); }
        if (spec.id === 'slam-on-the-one') score += 0.24;
        if (spec.id === 'beat-gate-cut') score += 0.26;
        if (spec.id === 'spiral-echo-launch') { score += 0.25; why.push('разгон темпа вверх → спиральное эхо'); }
        if (spec.id === 'backspin-slam') score += 0.23;
        if (spec.id === 'fakeout-drop-swap') score += hasDropB ? 0.24 : 0.18;
        if (spec.id === 'club-loop-roll') score += 0.20;
      }
      if (spec.id === 'slam-on-the-one' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88) && !(gb.bpm > ga.bpm)) score += 0.20;
      if (spec.id === 'air-peel-handoff' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88)) score += 0.20;
      if (spec.id === 'submerge-emerge' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88)) score += 0.20;
      if (spec.id === 'club-echo-drop') { score += 0.19; why.push('смена темпа через ping-pong эхо'); }
      if (spec.id === 'backspin-slam' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88) && !(gb.bpm > ga.bpm)) { score += bpmGap > 18 ? 0.24 : 0.19; }
      if (spec.id === 'club-vinyl-brake' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88)) { score += 0.19; }
      if (spec.id === 'beat-gate-cut' && !(gb.bpm > ga.bpm)) { score += 0.19; }
      if (spec.id === 'filter-stutter-drop' && !(gb.bpm > ga.bpm)) { score += bpmRatio >= 0.5 && bpmRatio <= 0.88 ? 0.12 : 0.19; }
      if (spec.id === 'club-loop-roll' && !(gb.bpm > ga.bpm)) { score += 0.13; }
    }

    if (energyDelta >= 1.5) {
      if (spec.id === 'riser-tension-hijack') { score += 0.20; why.push('подъём энергии через райзер'); }
      if (spec.id === 'filter-stutter-drop') score += 0.18;
      if (spec.id === 'slam-on-the-one') score += 0.12;
      if (spec.id === 'spiral-echo-launch') score += 0.16;
      if (spec.id === 'teaser-stabs') score += 0.15;
      if (spec.id === 'fakeout-drop-swap') score += 0.14;
      if (spec.id === 'club-loop-roll') score += 0.10;
    } else if (energyDelta <= -1.5) {
      if (spec.id === 'submerge-emerge') { score += 0.22; why.push('спад энергии → подводное погружение'); }
      if (spec.id === 'space-reverb-wash') { score += 0.22; why.push('спад энергии → атмосферный шлейф'); }
      if (spec.id === 'air-peel-handoff') score += 0.20;
      if (spec.id === 'club-slowing-echo') score += 0.19;
      if (spec.id === 'club-vinyl-brake') score += 0.18;
    }

    if (profile === 'chill' && CHILL_BOOST_STYLES.has(spec.id)) score += 0.18;
    else if (profile === 'club' && CLUB_BOOST_STYLES.has(spec.id)) score += 0.15;
    else if (profile === 'chaos' && CHAOS_BOOST_STYLES.has(spec.id)) score += 0.18;

    score += pairStyleJitter(a.id, b.id, spec.id);
    let penalty = cooldownPenalty(spec.id, history);
    if (profile === 'chaos' && SHOCKER_STYLES.has(spec.id)) penalty *= 0.5;
    score -= penalty;

    if (!best || score > best.score) {
      best = { styleId: spec.id, plan, score, why };
    }
  }

  if (!best) return null;
  const djMeta = (best.plan.debug.djLab as Record<string, unknown>) ?? {};
  djMeta.directorScore = r3(best.score);
  djMeta.directorReasons = best.why;
  best.plan.debug.djLab = djMeta;
  return best.plan;
}
