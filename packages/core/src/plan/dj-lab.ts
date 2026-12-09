import { camelotCompatibility } from '../mir/key.ts';
import type { DjDropEvent, DjTrackFeatures } from '../mir/dj-features.ts';
import { closureAt } from '../mir/repetition.ts';
import { detectStrongSections, pickStrongBEntry, recommendedExitWindow } from '../mir/strong-section.ts';
import {
  DJ_GENRE_GROUPS,
  PLANNER_VERSION,
  type AutoMixSettings,
  type AutomationLane,
  type BeatGrid,
  type DjGenreGroup,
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
    description: 'Укорочение лупа A от двух долей до дробей доли. B входит на ближайшей прямой, половинной или двойной сетке и возвращается к своему темпу.',
  },
  {
    id: 'club-echo-drop',
    category: 'upgraded',
    name: 'Клубный echo-drop',
    description: 'Затухающее стереоэхо A поверх мягкого входа B. Фильтр раскрывает B в течение первых долей после сильной доли.',
  },
  {
    id: 'club-slowing-echo',
    category: 'upgraded',
    name: 'Замедляющееся эхо (калиброванное)',
    description: 'Эхо A растягивается от 3/4 доли A к 3/4 доли B. Фильтр раскрывает B на фоне затухающих повторов.',
  },
  {
    id: 'club-vinyl-brake',
    category: 'upgraded',
    name: 'Виниловый тормоз + реверб-хвост',
    description: 'Экспоненциальный tape-stop тормоз A (1–1.5 доли) в короткий реверб-шлейф, переходящий в сильную долю B.',
  },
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
    id: 'beat-gate-cut',
    category: 'new',
    name: 'Beat-Gate Cut',
    description: 'Чёткий стерео-гейт с автопанорамой рубит A на восьмые в последнем такте, очищает бас и бросает в пинг-понг эхо перед ударом B.',
  },
  {
    id: 'beat-gate-vocal-first',
    category: 'new',
    name: 'Бит-гейт: вокал → бит',
    description: 'Сначала вокал A уходит под гейт и уступает место вокалу B поверх бита A, затем бит A сменяется битом B.',
  },
  {
    id: 'beat-gate-beat-first',
    category: 'new',
    name: 'Бит-гейт: бит → вокал',
    description: 'Сначала бит A мгновенно сменяется битом B под вокалом A, затем вокал A рубится стерео-гейтом и уступает вокалу B.',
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
    description: 'Ритмичные Hot-Cue тизеры B с прогрессивным HPF/дакингом A и замороженным ревербом перед полным раскрытием дропа B.',
  },
  {
    id: 'slam-on-the-one',
    category: 'new',
    name: 'Слэм в сильную долю',
    description: 'Короткий подъём перед стыком. A звучит до границы фразы, а первый удар B проходит с открытым спектром.',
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
    id: 'half-double-gearshift',
    category: 'new',
    name: 'Двойной / половинный темп',
    description: 'Математический переход 2:1 / 1:2 с выравниванием сильных долей и быстрой сменой воспринимаемой скорости.',
  },
  {
    id: 'filter-stutter-drop',
    category: 'new',
    name: 'Фильтр-чоппер',
    description: 'Фильтр и громкость A пульсируют по полдоли в последнем такте. B выходит на передний план в сильную долю.',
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
  {
    id: 'phrase-bass-relay',
    category: 'new',
    name: 'Эстафета баса',
    description: 'Верх B появляется первым. На общей сильной доле бас переходит к B, а середина A уступает место в течение такта.',
  },
  {
    id: 'dry-phrase-cut',
    category: 'new',
    name: 'Сухой стык по фразе',
    description: 'A заканчивается на границе фразы, B начинает с сильной доли без эффектов.',
  },
  {
    id: 'pickup-answer-cut',
    category: 'new',
    name: 'Ответ затактом',
    description: 'A уступает место короткому вступлению B перед первым ударом такта.',
  },
  {
    id: 'last-beat-dub',
    category: 'new',
    name: 'Даб-эхо последней доли',
    description: 'Короткий посыл с последней доли A оставляет пару тёплых триольных повторов, пока раскрывается B.',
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
    if (x >= bars * barA) return D;
    // Integral of smoothstep(u) is u³ − u⁴/2. Invert it without scanning
    // hundreds of samples for each beat and each candidate style.
    let lo = 0, hi = 1;
    for (let i = 0; i < 20; i++) {
      const u = (lo + hi) / 2;
      if (D * (u + (target - 1) * u ** 3 * (1 - 0.5 * u)) < x) lo = u;
      else hi = u;
    }
    return D * (lo + hi) / 2;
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
  const revision = styleId === 'club-echo-drop' ? 'djlab-v10'
    : ['club-beatmatch-blend', 'double-drop', 'club-slowing-echo', 'last-beat-dub'].includes(styleId) ? 'djlab-v-next'
    : styleId === 'slam-on-the-one' ? 'djlab-v6'
    : ['space-reverb-wash', 'beat-gate-cut'].includes(styleId) ? 'djlab-v5'
    : ['filter-stutter-drop', 'beat-gate-vocal-first', 'beat-gate-beat-first'].includes(styleId) ? 'djlab-v4' : 'djlab-v3';
  return {
    id: `djlab_${fnv1a(`${revision}|${keyStr}`)}`,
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

function minAllowedAExit(an: TrackAnalysis, activeEnd?: number): number {
  const anchorEnd = activeEnd ?? detectStrongSections(an).activeEnd;
  const activeLen = Math.max(1, anchorEnd - an.audibleStart);
  const frac = activeLen < 90 ? 0.62 : 0.70;
  const maxCutFromActive = Math.min(36, activeLen * (activeLen < 90 ? 0.36 : 0.30));
  return Math.max(an.audibleStart + activeLen * frac, anchorEnd - maxCutFromActive);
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

  const rawCands = ga.downbeats.filter((t) => t >= earliest && t <= latest);
  if (hasPreferred) {
    return [...rawCands].sort((x, y) => {
      const fx = x >= preferredHandoffA! - 0.1 ? 0 : 1;
      const fy = y >= preferredHandoffA! - 0.1 ? 0 : 1;
      if (fx !== fy) return fx - fy;
      return Math.abs(x - preferredHandoffA!) - Math.abs(y - preferredHandoffA!);
    });
  }

  const strong = detectStrongSections(A);
  const minHandoffForExit = minAllowedAExit(A, strong.activeEnd) + minLead;
  const lateCands = rawCands.filter((t) => t >= minHandoffForExit);
  const cands = lateCands.length ? lateCands : rawCands;
  const twoBars = 2 * 4 * ga.period;
  const chorusOccs = A.structure?.likelyChorus
    ? (A.structure.groups[A.structure.likelyChorus.group]?.occurrences ?? [])
    : [];
  const inMidStrong = (t: number) =>
    strong.sections.some((s) => t > s.start + 0.5 && t < s.end - twoBars) ||
    chorusOccs.some((o) => t > o.start + 0.5 && t < o.end - twoBars);
  const idealTarget = win!.ideal;
  const evaluated = cands.map((t) => {
    const preRms = measured(A, 'rmsDb', Math.max(A.audibleStart, t - 2 * ga.period), t);
    const leadRms = measured(A, 'rmsDb', Math.max(A.audibleStart, t - minLead), t);
    const preOk = Number.isFinite(preRms) && preRms >= A.bodyRmsDb - 6.5;
    const leadOk = Number.isFinite(leadRms) && leadRms >= A.bodyRmsDb - 7.5;
    const active = preOk && leadOk;
    const energyBonus = preOk ? 0.45 : 0;
    const energyPenalty =
      (Number.isFinite(preRms) && preRms < A.bodyRmsDb - 6.5 ? -2.0 : 0) +
      (Number.isFinite(leadRms) && leadRms < A.bodyRmsDb - 7.5 ? -1.2 : 0);
    const closureScore = A.structure ? 0.38 * closureAt(A.structure, t) : 0;
    const strongPenalty = inMidStrong(t) ? -0.75 : 0;
    const idealProx = 0.40 * Math.exp(-Math.abs(t - idealTarget) / 6);
    const score =
      energyBonus +
      energyPenalty +
      (isMarked(t) ? 0.35 : 0) +
      (inDrumOutro(t) ? 0.25 : 0) +
      closureScore +
      strongPenalty +
      idealProx -
      0.25 * vocalLikelihoodMean(tA, Math.max(A.audibleStart, t - ga.period * 4), Math.min(A.audibleEnd, t + ga.period)) -
      0.012 * Math.max(0, A.audibleEnd - t);
    return { t, active, score };
  });
  const hasActive = evaluated.some((c) => c.active);
  evaluated.sort((x, y) => {
    if (hasActive && x.active !== y.active) return x.active ? -1 : 1;
    return y.score - x.score;
  });
  return evaluated.map((c) => c.t);
}

function applyPunchBEntry(
  lb: LaneBuilder,
  D: number,
  bDelay: number,
  bInfo: { pickup: number },
  sharp = false,
): void {
  const bSpan = Math.max(0.05, D - bDelay);
  if (bInfo.pickup > 0.04) {
    const reachAt = Math.min(bSpan, bInfo.pickup);
    const initRamp = Math.min(0.02, reachAt * 0.35);
    lb.set('B', 'gain', sharp ? [
      [0, 0],
      [initRamp, 0.22],
      [Math.max(initRamp, reachAt - 0.03), 0.22],
      [reachAt, 1],
      [bSpan, 1],
    ] : [
      [0, 0],
      [initRamp, 0.55],
      ...smoothCurve(initRamp, reachAt, (u) => 0.55 + 0.45 * sinUp(u), 4),
      [bSpan, 1],
    ]);
  } else {
    const fade = sharp ? Math.min(0.004, bInfo.pickup || 0.004) : 0.02;
    lb.set('B', 'gain', [[0, 0], [Math.min(fade, bSpan * 0.4), 1], [bSpan, 1]]);
  }
  lb.set('B', 'low', [[0, 1], [bSpan, 1]]);
}

function applyWarmBEntry(
  lb: LaneBuilder,
  D: number,
  bDelay: number,
  beatB: number,
  bInfo: { pickup: number },
  lpfDepth = -0.55,
  openBeats = 1.5,
  gainBeats = 0.6,
): void {
  const bSpan = D - bDelay;
  const gainEnd = Math.min(bSpan, Math.max(bInfo.pickup, gainBeats * beatB));
  const openEnd = Math.min(bSpan, bInfo.pickup + openBeats * beatB);
  lb.set('B', 'gain', [...smoothCurve(0, gainEnd, sinUp), [bSpan, 1]]);
  lb.set('B', 'filter', [
    [0, lpfDepth], [bInfo.pickup, lpfDepth],
    ...smoothCurve(bInfo.pickup, openEnd, (u) => lpfDepth * (1 - smoothstep(u))),
    [bSpan, 0],
  ]);
}

function cueTempo(rate: number, pickup: number, settle: number): Points {
  return rate === 1 ? [[0, 1]] : [
    [0, rate], ...smoothCurve(pickup, pickup + settle, (u) => rate + (1 - rate) * smoothstep(u)),
  ];
}

function keyAt(an: TrackAnalysis, time: number): string {
  const local = an.local;
  if (!local) return an.key.confidence >= 0.4 ? an.key.camelot : '';
  const i = Math.floor(time * local.rate);
  return local.keyConfidence[i] >= 0.35 ? local.camelot[i] ?? '' : '';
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
  const audibleLen = Math.max(1, B.audibleEnd - B.audibleStart);
  const effectiveMaxSkip = Math.min(maxSkip, 34, Math.max(16, audibleLen * 0.26));
  const limit = B.audibleStart + effectiveMaxSkip;
  const minDrop = B.audibleStart + Math.min(2, 2 * gb.period);
  const strong = detectStrongSections(B);
  const earlyFactor = (t: number) => Math.exp(-Math.max(0, t - strong.firstFullBeatAt) / 14);
  const strongBonus = (t: number) => (Math.abs(t - strong.firstStrongAt) <= 3.0 ? 0.25 : 0);

  const djDrops = (tB.dj?.drops ?? [])
    .flatMap((d) => {
      const snapped = gb.downbeats.find((t) => Math.abs(t - d.time) <= 0.3 * gb.period);
      if (snapped === undefined || snapped < minDrop || snapped > limit || snapped + 4 * gb.period > B.audibleEnd) return [];
      const postRms = measured(B, 'rmsDb', snapped, snapped + 2 * gb.period);
      return Number.isFinite(postRms) && postRms >= B.bodyRmsDb - 4 ? [{ ...d, time: snapped }] : [];
    })
    .sort((a, b) => {
      const score = (d: DjDropEvent) =>
        d.confidence * clamp(Math.max(1, d.impactDb) / 8, 0.4, 1.6) * earlyFactor(d.time) + strongBonus(d.time);
      return score(b) - score(a);
    });

  if (djDrops.length) return djDrops[0];

  // Fallback: detect strongest bass/RMS jump on a downbeat in [minDrop, limit]
  const bodyLow = measured(B, 'lowDb', B.audibleStart, B.audibleEnd);
  let best: DjDropEvent | null = null;
  let bestScore = -Infinity;
  for (const t of gb.downbeats) {
    if (t < minDrop || t > limit || t + 4 * gb.period > B.audibleEnd) continue;
    const preRms = measured(B, 'rmsDb', Math.max(B.audibleStart, t - 2 * gb.period), t);
    const postRms = measured(B, 'rmsDb', t, t + 2 * gb.period);
    const postRms2 = measured(B, 'rmsDb', t + 2 * gb.period, Math.min(B.audibleEnd, t + 5 * gb.period));
    const postLow = measured(B, 'lowDb', t, t + 2 * gb.period);
    const preLow = measured(B, 'lowDb', Math.max(B.audibleStart, t - 2 * gb.period), t);
    const impactDb = postRms - preRms;
    const subRiseDb = postLow - preLow;
    if (impactDb >= 3.0 && postLow >= bodyLow - 5 && postRms >= B.bodyRmsDb - 4.0 && (!Number.isFinite(postRms2) || postRms2 >= B.bodyRmsDb - 6.0)) {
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
  // Keep the 2-beat slice in the analyzed grid. The engine rounds its subdivisions to whole frames.
  const L = 2 * beatA;
  if (L < 0.55 || L > 4.0) return null;
  const crossfade = 0.004;
  if (crossfade > L / 8) return null;

  const start = handoff - 4 * L;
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
  swapMs = 0.03,
): void {
  const cutDur = clamp(swapMs, 0.02, Math.min(0.05, Math.max(0.02, 0.1 * beat)));
  const aCutStart = Math.max(0, swap - cutDur);
  lb.set('A', 'low', [[0, 1], [aCutStart, 1], [swap, 0], [duration, 0]]);
  const bSwap = Math.max(0, swap - bDelay);
  const bSnapEnd = Math.min(Math.max(0.02, duration - bDelay), bSwap + cutDur);
  lb.set('B', 'low', [[0, 0], [bSwap, 0], [bSnapEnd, 1], [duration - bDelay, 1]]);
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
  styleId: 'club-beatmatch-blend' | 'cross-filter-x-swap' | 'sidechain-pump-blend' | 'eq-ghost-blend' | 'phrase-bass-relay',
  preferredHandoffA?: number,
): TransitionPlan | null {
  const rel = tempoRelation(ga.bpm, gb.bpm);
  const maxStretch = Math.min(10, settings.maxStretchPercent);
  if (rel.stretchPercent > maxStretch) return null;
  const relay = styleId === 'phrase-bass-relay';
  if (relay && (rel.m !== 1 || rel.stretchPercent > 5 || camelotCompatibility(A.key.camelot, B.key.camelot).score < 0.65)) return null;

  const barA = 4 * ga.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const allowedBars = relay ? [4] : styleId === 'eq-ghost-blend' ? [8, 4] : [8, 16, 4];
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
    if (relay && (bInfo.pickup > 0.005 || !gb.downbeats.some((t) => Math.abs(t - bInfo.entry) <= 0.005)
      || vocalLikelihoodMean(b, bInfo.entry, bInfo.entry + nativeB / 2) > 0.45)) continue;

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
      const bRampEnd = Math.min(swap, 2 * barA);

      if (relay) {
        const rampEnd = tg.tOfA(barA);
        const tailEnd = tg.tOfA(3 * barA);
        const bassRamp = Math.min(0.06, beat / 8);
        plan.djDsp = { clubCrossoverHz: 250, monoBassBelowHz: 120, softClipMaster: true };
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, tailEnd, cosDown), [D, 0]]);
        lb.set('B', 'gain', [...smoothCurve(0, rampEnd, (u) => 0.66 * sinUp(u)), ...smoothCurve(rampEnd, swap, (u) => 0.66 + 0.34 * sinUp(u)), [D, 1]]);
        lb.set('A', 'low', [[0, 1], [swap - bassRamp, 1], [swap, 0], [D, 0]]);
        lb.set('B', 'low', [[0, 0], [swap - bassRamp, 0], [swap, 1], [D, 1]]);
        lb.set('A', 'high', [[0, 1], ...smoothCurve(rampEnd, swap, (u) => 1 - 0.58 * smoothstep(u)), [D, 0.42]]);
        lb.set('B', 'mid', [[0, 0.22], [swap - beat, 0.22], ...smoothCurve(swap - beat, tailEnd, (u) => 0.22 + 0.78 * smoothstep(u)), [D, 1]]);
        plan.confidence = 0.87;
      } else if (styleId === 'club-beatmatch-blend') {
        const aFadeEnd = Math.min(D, swap + 2.5 * barA);
        const exitBarStart = Math.max(swap, aFadeEnd - barA);
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.35 },
          sidechainDuckA: { depth: 0.25, releaseMs: 95 },
          softClipMaster: true,
        };
        plan.reverb = {
          decay: 0.65,
          highpassHz: 340,
          damp: 0.35,
          clearAt: D,
          sidechainDuck: 0.30,
        };
        lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bRampEnd, sinUp), [D, 1]]);
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, aFadeEnd, cosDown), [D, 0]]);
        // This long blend keeps the bass moving through the handoff rather
        // than silencing both decks on the shared kick.
        const bassRamp = Math.min(0.055, beat * 0.12);
        lb.set('A', 'low', [[0, 1], [swap - bassRamp, 1], [swap, 0.42], [swap + bassRamp, 0], [D, 0]]);
        lb.set('B', 'low', [[0, 0], [swap - bassRamp, 0], [swap, 0.58], [swap + bassRamp, 1], [D, 1]]);
        lb.set('B', 'high', [[0, 0.58], ...smoothCurve(0, Math.min(D, swap + 0.5 * beat), (u) => 0.58 + 0.42 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, aFadeEnd, (u) => 1 - 0.50 * smoothstep(u)), [D, 0.50]]);
        lb.set('B', 'mid', [[0, 0.78], ...smoothCurve(0, Math.min(D, swap + beat), (u) => 0.78 + 0.22 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'mid', [[0, 1], [swap, 1], ...smoothCurve(swap, aFadeEnd, (u) => 1 - 0.45 * smoothstep(u)), [D, 0.55]]);
        if (vocalDense) {
          lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + beat), (u) => 0.65 * smoothstep(u)), [D, 0.65]]);
        }
        lb.set('A', 'filter', [[0, 0], [swap, 0], ...smoothCurve(swap, aFadeEnd, (u) => 0.35 * smoothstep(u)), [D, 0.35]]);
        lb.set('A', 'reverb', [
          [0, 0],
          [exitBarStart, 0],
          ...smoothCurve(exitBarStart, Math.max(exitBarStart + 0.05, aFadeEnd - 0.15 * beat), (u) => 0.12 * smoothstep(u), 4),
          [aFadeEnd, 0],
          [D, 0],
        ]);
        plan.confidence = r3(clamp(0.80 + 0.12 * keyCompat + (tg.glide ? 0 : 0.04)));
      } else if (styleId === 'cross-filter-x-swap') {
        const bOpenEnd = Math.min(D, swap + 0.35 * beat);
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.25, B: 1.25 },
          sidechainDuckA: { depth: 0.25, releaseMs: 95 },
          softClipMaster: true,
        };
        lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bRampEnd, sinUp), [D, 1]]);
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
        snapBassSwap(lb, swap, beat, D, 0, 0.03);
        lb.set('A', 'filter', [
          [0, 0],
          ...smoothCurve(Math.max(0, swap - 2 * barA), swap, (u) => 0.26 * smoothstep(u)),
          ...smoothCurve(swap, D, (u) => 0.26 + 0.32 * smoothstep(u)),
        ]);
        lb.set('B', 'filter', [...smoothCurve(0, bOpenEnd, (u) => -0.32 * (1 - smoothstep(u))), [D, 0]]);
        if (vocalDense) {
          lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + beat), (u) => 0.65 * smoothstep(u)), [D, 0.65]]);
        }
        plan.confidence = r3(clamp(0.78 + 0.14 * keyCompat));
      } else if (styleId === 'eq-ghost-blend') {
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          sidechainDuckA: { depth: 0.20, releaseMs: 110 },
          softClipMaster: true,
        };
        lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bRampEnd, sinUp), [D, 1]]);
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
        snapBassSwap(lb, swap, beat, D, 0, 0.035);
        lb.set('B', 'high', [[0, 0.45], ...smoothCurve(0, Math.min(D, swap + beat), (u) => 0.45 + 0.55 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.55 * smoothstep(u))]);
        lb.set('B', 'mid', [[0, 0.55], ...smoothCurve(0, Math.min(D, swap + 1.5 * beat), (u) => 0.55 + 0.45 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'mid', [[0, 1], [Math.max(0, swap - 0.5 * beat), 1], ...smoothCurve(Math.max(0, swap - 0.5 * beat), D, (u) => 1 - 0.65 * smoothstep(u))]);
        plan.confidence = r3(clamp(0.82 + 0.08 * keyCompat));
      } else {
        // sidechain-pump-blend
        const aFadeEnd = Math.min(D, swap + 2.5 * barA);
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.35, B: 1.15 },
          sidechainDuckA: { depth: 0.78, releaseMs: 120 },
          softClipMaster: true,
        };
        lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bRampEnd, sinUp), [D, 1]]);
        lb.set('A', 'gain', [[0, 1], ...smoothCurve(0, swap, (u) => 1 - 0.18 * smoothstep(u)), ...smoothCurve(swap, aFadeEnd, cosDown), [D, 0]]);
        snapBassSwap(lb, swap, beat, D, 0, 0.03);
        lb.set('B', 'filter', [[0, -0.55], ...smoothCurve(0, swap, (u) => -0.55 + 0.37 * smoothstep(u)), ...smoothCurve(swap, Math.min(D, swap + 2 * barA), (u) => -0.18 * (1 - smoothstep(u))), [D, 0]]);
        lb.set('B', 'high', [[0, 0.58], ...smoothCurve(0, Math.min(D, swap + 0.5 * beat), (u) => 0.58 + 0.42 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.55 * smoothstep(u))]);
        lb.set('B', 'mid', [[0, 0.78], ...smoothCurve(0, Math.min(D, swap + beat), (u) => 0.78 + 0.22 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'mid', [[0, 1], ...smoothCurve(0, swap, (u) => 1 - 0.28 * smoothstep(u)), ...smoothCurve(swap, D, (u) => 0.72 - 0.47 * smoothstep(u)), [D, 0.25]]);
        lb.set('A', 'midPocket', [[0, 0.15], ...smoothCurve(0, swap, (u) => 0.15 + 0.60 * smoothstep(u)), [D, 0.75]]);
        lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, swap, (u) => 0.24 * smoothstep(u)), ...smoothCurve(swap, D, (u) => 0.24 + 0.26 * smoothstep(u)), [D, 0.50]]);
        plan.confidence = r3(clamp(0.78 + 0.12 * keyCompat));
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
  const rel = tempoRelation(ga.bpm, gb.bpm);
  if (settings.loopBridges === false || !ga.stable || !gb.stable || ga.confidence < 0.7 || ga.jitterMs > 16 ||
    rel.stretchPercent > Math.min(12, settings.maxStretchPercent)) return null;
  const barA = 4 * ga.period;
  const barB = 4 * gb.period;
  const tail = clamp(1.5 * barB, 2.2, 5.0);
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail * Math.max(1, rel.ratio), maxSkip);
  if (!bInfo) return null;

  const handoffs = findHandoffs(a, A, ga, 2 * barA, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const maxPreBars = Math.floor((maxBlend - tail) / barA);
    if (maxPreBars < 2) continue;
    const rollPlan = buildHalvingLoopRoll(A, ga.period, handoff, maxPreBars);
    if (!rollPlan) continue;
    if (rollPlan.aExit < minAllowedAExit(A)) continue;
    if (!isCleanLoopRollCandidate(a, A, rollPlan.loopA.start, rollPlan.loopA.end)) continue;

    const T = r3(rollPlan.T);
    const pickup = bInfo.pickup / rel.ratio;
    if (pickup > T) continue;
    const bDelay = r3(T - pickup);
    const D = r3(Math.max(T + 1.0, T + tail));
    if (D > maxBlend || bInfo.firstDownbeat + tail * Math.max(1, rel.ratio) > B.audibleEnd) continue;

    const vacuum = 0.025;
    const cutAt = r3(Math.max(0.05, T - vacuum));
    const fxClear = r3(Math.min(D, T + 2.5 * gb.period));
    const plan = makeBasePlan(a, b, A, B, settings, 'club-loop-roll', 'drop_mix', rollPlan.aExit, bInfo.entry, D, T, bDelay);
    plan.loopA = rollPlan.loopA;
    plan.tempoB = cueTempo(rel.ratio, pickup, tail);
    Object.assign(plan.debug.djLab as object, { tempoRelation: rel.m, entryRateB: rel.ratio });
    plan.echo = {
      delay: clampEchoDelay(0.5 * ga.period),
      feedback: 0.45,
      width: 0.78,
      lowpassHz: 4600,
      interp: 'hermite',
      sidechainDuck: 0.45,
      clearAt: fxClear,
    };
    plan.djDsp = {
      filterQ: { A: 1.45 },
      riser: { fromHz: 400, toHz: 6500, q: 1.8 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const rollStart = rollPlan.loopA.start - rollPlan.aExit;
    const lowRollEnd = Math.max(rollStart, cutAt - 1.5 * ga.period);
    const fxStart = Math.max(rollStart, cutAt - 1.5 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, cutAt - 0.015), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [rollStart, 1], [lowRollEnd, 0.55], ...smoothCurve(lowRollEnd, cutAt, (u) => 0.55 * (1 - smoothstep(u)), 4), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [rollStart, 0], ...smoothCurve(rollStart, cutAt, (u) => 0.45 * smoothstep(u)), [D, 0.45]]);
    lb.set('A', 'riser', [[0, 0], [rollStart, 0], ...smoothCurve(rollStart, Math.max(rollStart + 0.05, cutAt - 0.02), (u) => 0.30 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    lb.set('A', 'echo', [[0, 0], [fxStart, 0], [Math.max(fxStart + 0.02, cutAt - 0.015), 0.44], [cutAt, 0], [D, 0]]);
    applyPunchBEntry(lb, D, bDelay, { pickup });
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
  style: 'club-echo-drop' | 'last-beat-dub' = 'club-echo-drop',
): TransitionPlan | null {
  const dub = style === 'last-beat-dub';
  const delay = clampEchoDelay(dub ? ga.period * 2 / 3 : gb.period);
  const barA = 4 * ga.period;
  const barB = 4 * gb.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const pre = r3(barA >= 1.8 ? barA : 2 * barA);
  const tail = r3(dub ? Math.max(6 * delay, barB) : clamp(8 * delay, 2.6, 8));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const effectivePre = r3(Math.max(pre, bInfo.pickup + 0.15));
  const bDelay = r3(Math.max(0, effectivePre - bInfo.pickup));
  const D = r3(effectivePre + tail);
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, effectivePre, 0.1, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - effectivePre;
    if (aExit < A.audibleStart + 0.02 || aExit + effectivePre + 0.05 > A.audibleEnd) continue;

    const plan = makeBasePlan(a, b, A, B, settings, style, 'echo_out', aExit, bInfo.entry, D, effectivePre, bDelay);
    plan.echo = {
      delay,
      feedback: dub ? 0.48 : 0.60,
      width: dub ? 0.72 : 0.56,
      lowpassHz: dub ? 3500 : 3750,
      interp: 'hermite',
      saturation: 0.12,
      sidechainDuck: dub ? 0.25 : 0.32,
      clearAt: D,
    };
    plan.djDsp = {
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    // Echo Drop opens one beat of B before the handoff so the first repeat lands
    // on B's downbeat, even when A's last beat is shorter.
    const echoStart = r3(Math.max(0, effectivePre - (dub ? 1.05 * ga.period : delay)));
    const echoFullAt = r3(dub ? effectivePre - 0.98 * ga.period
      : echoStart + Math.min(0.014, 0.025 * delay));
    const releaseStart = r3(Math.max(0, effectivePre - (dub ? 0.028 : Math.min(0.055, 0.12 * ga.period))));
    const send = dub ? 0.82 : 0.80;

    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', dub ? [[0, 1], [releaseStart, 1], [effectivePre, 0], [D, 0]]
      : [[0, 1], ...smoothCurve(releaseStart, effectivePre, u => Math.cos(u * Math.PI / 2)), [D, 0]]);
    lb.set('A', 'low', dub ? [[0, 1], [echoFullAt, 1], [effectivePre, 0.28], [D, 0]]
      : [[0, 1], [Math.max(0, echoStart - 0.15 * ga.period), 1], [echoFullAt, 0.45], [effectivePre, 0.30], [D, 0]]);
    lb.set('A', 'echo', [
      [0, 0],
      [echoStart, 0],
      [echoFullAt, send],
      [dub ? effectivePre - 0.48 * ga.period : effectivePre - 0.016, send],
      [dub ? effectivePre - 0.33 * ga.period : effectivePre, 0],
      [D, 0],
    ]);
    if (dub) applyWarmBEntry(lb, D, bDelay, gb.period, bInfo, -0.26, 0.85, 0.35);
    else applyWarmBEntry(lb, D, bDelay, gb.period, bInfo, -0.43, 1.5, 0.045);
    plan.automation = lb.build();
    plan.confidence = dub ? 0.82 : 0.84;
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
  forced = false,
): TransitionPlan | null {
  // Slow the wet repeats across the handoff while the dry deck reaches its real downbeat.
  if (!forced && gb.bpm >= ga.bpm * 0.94) return null;

  const beatA = ga.period;
  const beatB = gb.period;
  const barA = 4 * beatA;
  const barB = 4 * beatB;
  const basePre = r3(barA);
  const tail = r3(clamp(Math.max(4 * beatB, 1.5 * barB), 3.0, 6.0));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const pre = r3(Math.max(basePre, bInfo.pickup + 0.15));
  const bDelay = r3(pre - bInfo.pickup);
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.1, preferredHandoffA, 0.52);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre + 0.05 > A.audibleEnd) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'club-slowing-echo', 'echo_out', aExit, bInfo.entry, D, pre, bDelay);
    const slowStart = r3(pre);
    const d0 = clampEchoDelay(0.75 * beatA);
    const d1 = clampEchoDelay(Math.max(d0 * 1.48, 0.75 * beatB));
    const slowEnd = Math.min(D, pre + 2.2 * beatB);
    const slowDelayPts: Points = [[0, d0], [slowStart, d0]];
    for (let i = 1; i <= 6; i++) {
      const u = i / 6;
      const t = r3(slowStart + (slowEnd - slowStart) * u);
      slowDelayPts.push([t, r3(clamp(d0 + (d1 - d0) * smoothstep(u), 0.04, 2.35))]);
    }
    slowDelayPts.push([D, r3(clamp(d1, 0.04, 2.35))]);
    plan.echo = {
      delay: d0,
      feedback: 0.60,
      width: 0.76,
      lowpassHz: 3600,
      interp: 'hermite',
      saturation: 0.16,
      sidechainDuck: 0.22,
      clearAt: D,
      delayPoints: buildPoints(slowDelayPts, D, 0.04, 2.35),
    };
    plan.reverb = {
      decay: 0.62,
      highpassHz: 340,
      damp: 0.36,
      sidechainDuck: 0.45,
      clearAt: r3(Math.min(D, pre + 2.0 * beatB)),
    };
    plan.djDsp = {
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const echoStart = r3(Math.max(0, pre - d0));
    const echoFullAt = r3(echoStart + 0.025);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, pre - 0.025), 1], [pre, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [Math.max(0, pre - beatA), 1], [pre, 0.35], [D, 0]]);
    lb.set('A', 'echo', [[0, 0], [echoStart, 0], [echoFullAt, 0.78], [Math.max(echoFullAt, pre - 0.015), 0.78], [pre, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [Math.max(0, pre - 0.5 * beatA), 0], [Math.max(0.02, pre - 0.02), 0.12], [Math.min(D, pre + 0.02), 0], [D, 0]]);
    applyWarmBEntry(lb, D, bDelay, beatB, bInfo, -0.45, 1.4, 0.35);
    plan.automation = lb.build();
    plan.confidence = 0.83;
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
  const brakeBeats = ga.bpm >= 120 ? 2 : 1;
  const brakeDur = r3(clamp(brakeBeats * beatA, 0.35, 1.05));
  const tail = r3(clamp(1.5 * 4 * gb.period, 2.2, 4.5));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const pre = r3(Math.max(barA, brakeDur + 0.4, bInfo.pickup + 0.15));
  const bDelay = r3(Math.max(0, pre - bInfo.pickup));
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const stopStart = r3(handoff - brakeDur);
    const stopEnd = r3(handoff);
    const aExit = r3(handoff - pre);
    if (aExit < A.audibleStart + 0.02 || stopEnd > A.audibleEnd) continue;
    if (vocalLikelihoodMean(a, stopStart, stopEnd) > 0.6) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'club-vinyl-brake', 'drop_mix', aExit, bInfo.entry, D, pre, bDelay);
    plan.reverb = { decay: 0.78, highpassHz: 220, damp: 0.38, sidechainDuck: 0.25, clearAt: D };
    plan.tapeStopA = { start: stopStart, end: stopEnd, crossfade: 0.025, curve: 'exp' };
    plan.djDsp = {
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
    lb.set('A', 'gain', [[0, 1], [Math.max(0, pre - 0.025), 1], [pre, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [brakeRel, 1], ...smoothCurve(brakeRel, pre, (u) => 1 - 0.35 * smoothstep(u), 4), [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], ...smoothCurve(brakeRel, pre - 0.08, (u) => 0.72 * sinUp(u)), [pre, 0], [D, 0]]);
    applyWarmBEntry(lb, D, bDelay, gb.period, bInfo, -0.59, 2, 0.65);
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
  const rel = tempoRelation(ga.bpm, gb.bpm);
  if (drop.time + tail * Math.max(1, rel.ratio) > B.audibleEnd) return null;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);

  const handoffs = findHandoffs(a, A, ga, 2 * barA, 0.05, preferredHandoffA, 0.48);
  for (const handoff of handoffs) {
    const canRoll = settings.loopBridges !== false && ga.confidence >= 0.7 && ga.jitterMs <= 16 &&
      rel.stretchPercent <= Math.min(12, settings.maxStretchPercent);
    const candidate = canRoll ? buildHalvingLoopRoll(A, ga.period, handoff, Math.floor((maxBlend - tail) / barA)) : null;

    const rollPlan = candidate && isCleanLoopRollCandidate(a, A, candidate.loopA.start, candidate.loopA.end) ? candidate : null;
    const aExit = rollPlan ? rollPlan.aExit : r3(handoff - 2 * barA);
    const T = rollPlan ? r3(rollPlan.T) : r3(2 * barA);
    if (aExit < A.audibleStart + 0.02 || handoff > A.audibleEnd) continue;

    const vacuum = 0.025;
    const cutAt = r3(Math.max(0.05, T - vacuum));
    const bDelay = T;
    const D = r3(T + tail);
    if (D > maxBlend) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'fakeout-drop-swap', 'drop_mix', aExit, drop.time, D, T, bDelay);
    if (rollPlan) {
      plan.loopA = rollPlan.loopA;
      plan.tempoB = cueTempo(rel.ratio, 0, tail);
    }
    const fxClear = r3(Math.min(D, T + 2.5 * gb.period));
    plan.reverb = {
      decay: 0.78,
      highpassHz: 280,
      damp: 0.34,
      freezeAt: cutAt,
      sidechainDuck: 0.32,
      clearAt: fxClear,
    };
    plan.djDsp = {
      filterQ: { A: 1.5 },
      riser: { fromHz: 400, toHz: 7500, q: 1.8 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: 'section',
      skippedSeconds: r3(drop.time - B.audibleStart),
      arrivalTime: r3(drop.time),
      confidence: r3(drop.confidence),
    };

    const sweepStart = rollPlan ? Math.max(0, rollPlan.loopA.start - aExit) : 0;
    const lowStart = Math.max(sweepStart, cutAt - 1.5 * ga.period);
    const revStart = Math.max(sweepStart, cutAt - 2 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, cutAt - 0.015), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [lowStart, 1], ...smoothCurve(lowStart, cutAt, (u) => 1 - smoothstep(u), 4), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [sweepStart, 0], ...smoothCurve(sweepStart, cutAt, (u) => 0.45 * smoothstep(u)), [D, 0.45]]);
    lb.set('A', 'riser', [[0, 0], [sweepStart, 0], ...smoothCurve(sweepStart, Math.max(sweepStart + 0.05, cutAt - 0.02), (u) => 0.32 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [revStart, 0], [Math.max(revStart + 0.02, cutAt - 0.015), 0.52], [cutAt, 0], [D, 0]]);
    applyWarmBEntry(lb, D, bDelay, gb.period, { pickup: 0 }, -0.52, 1.25, 0.25);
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
  if (settings.loopBridges === false) return null;
  const rel = tempoRelation(ga.bpm, gb.bpm);
  const maxStretch = Math.min(10, settings.maxStretchPercent);
  if (rel.stretchPercent > maxStretch || rel.m !== 1) return null;

  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const barB = 4 * gb.period;
  const barA = 4 * ga.period;
  const crossfade = 0.008;

  // Preserve mode cannot cue past the opening to grab a later intro loop.
  if (!maxSkip) return null;
  let loopStart = 0;
  let loopEnd = 0;
  const safe =
    b.dj?.safeLoops.find(
      (l) =>
        l.bars === 1 &&
        l.start >= Math.max(B.audibleStart, 0.02) &&
        l.start <= B.audibleStart + maxSkip &&
        l.meanVocal <= 0.35 &&
        l.end - l.start >= 0.5 &&
        l.end - l.start <= 2.6 &&
        l.end + barB <= B.audibleEnd,
    ) ??
    b.dj?.safeLoops.find(
      (l) =>
        l.start >= Math.max(B.audibleStart, 0.02) &&
        l.start <= B.audibleStart + maxSkip &&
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
      (t) => t >= Math.max(B.audibleStart, 0.02) && t <= B.audibleStart + Math.min(12, maxSkip) && t + 2 * barB <= B.audibleEnd,
    );
    if (firstDb === undefined || barB > 2.6) return null;
    if (vocalLikelihoodMean(b, firstDb, firstDb + barB) > 0.42) return null;
    loopStart = firstDb;
    loopEnd = firstDb + barB;
  }

  const loopLen = loopEnd - loopStart;
  if (loopLen < 0.4 || loopLen > 2.6 || crossfade > loopLen / 8) return null;
  const cycles = loopLen * 2 <= 2.6 ? 3 : 2;
  const totalBars = 4;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const tg = buildTempoGlide(totalBars, ga.period, rel);
  if (tg.duration > maxBlend) return null;

  const nativeA = totalBars * barA;
  const releaseBSourceConsumed = (totalBars - (cycles - 1)) * barB;
  if (loopEnd + releaseBSourceConsumed > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, nativeA, 0.05, preferredHandoffA, 0.45);
  for (const handoff of handoffs) {
    const aExit = handoff - nativeA;
    if (aExit < A.audibleStart + 0.02 || aExit + nativeA > A.audibleEnd) continue;

    const outgoing = aExit + 1.5 * barA;
    const incoming = loopStart + 0.5 * loopLen;
    const aKey = keyAt(A, outgoing);
    const bKey = keyAt(B, incoming);
    const compatibility = camelotCompatibility(aKey, bKey).score;
    const loudnessGap = Math.abs(
      measured(A, 'rmsDb', outgoing - barA, outgoing + barA) + computeNormGain(A, settings) -
      measured(B, 'rmsDb', loopStart, loopEnd) - computeNormGain(B, settings),
    );
    const brightness = (an: TrackAnalysis, start: number, end: number) =>
      measured(an, 'highDb', start, end) - measured(an, 'rmsDb', start, end);
    const brightnessGap = Math.abs(brightness(A, outgoing - barA, outgoing + barA) - brightness(B, loopStart, loopEnd));
    const keyConflict = !!aKey && !!bKey && compatibility < 0.55;
    const modeChanges = !!aKey && !!bKey && aKey.slice(-1) !== bKey.slice(-1);
    if (keyConflict || loudnessGap > 5 || (modeChanges && (loudnessGap > 2.5 || brightnessGap > 5))) continue;
    const percussionFirst = !aKey || !bKey || modeChanges || brightnessGap > 5;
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
      filterQ: { A: 1.35 },
      sidechainDuckA: { depth: 0.30, releaseMs: 105 },
      softClipMaster: true,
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

    const lb = new LaneBuilder(D, 0);
    const blendEnd = percussionFirst ? Math.min(D, swap + 2 * beat) : D;
    const midOpen = percussionFirst ? Math.min(blendEnd, swap + beat) : Math.min(swap, D);
    const bedGain = percussionFirst ? 0.50 : 0.76;
    lb.set('B', 'gain', [
      ...smoothCurve(0, swap, (u) => bedGain * sinUp(u)),
      ...smoothCurve(swap, Math.min(D, swap + 1.5 * beat), (u) => bedGain + (1 - bedGain) * smoothstep(u)), [D, 1],
    ]);
    lb.set('B', 'mid', [[0, percussionFirst ? 0.22 : 0.58], ...smoothCurve(
      percussionFirst ? swap : 0, midOpen, (u) => (percussionFirst ? 0.22 : 0.58) + (percussionFirst ? 0.78 : 0.42) * smoothstep(u),
    ), [D, 1]]);
    lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, blendEnd, cosDown), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [swap, 0], ...smoothCurve(swap, D, (u) => 0.35 * smoothstep(u))]);
    lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + beat), (u) => 0.65 * smoothstep(u)), [D, 0.65]]);
    snapBassSwap(lb, swap, beat, D, 0, 0.03);
    Object.assign(plan.debug.djLab as object, { aKey, bKey, loudnessGap: r3(loudnessGap), brightnessGap: r3(brightnessGap), percussionFirst });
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
  const basePre = r3(2 * barA >= 2.8 ? 2 * barA : 3 * barA);
  const tail = r3(clamp(2.5 * barB, 3.5, 6.5));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const pre = r3(Math.max(basePre, bInfo.pickup + ga.period));
  const bDelay = r3(pre - bInfo.pickup);
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const plan = makeBasePlan(a, b, A, B, settings, 'space-reverb-wash', 'echo_out', aExit, bInfo.entry, D, pre, bDelay);
    const outgoingKey = keyAt(A, handoff - ga.period);
    const incomingKey = keyAt(B, bInfo.firstDownbeat);
    const clash = outgoingKey && incomingKey && camelotCompatibility(outgoingKey, incomingKey).score < 0.45;
    plan.reverb = {
      decay: 0.88,
      highpassHz: 150,
      damp: 0.32,
      freezeAt: pre,
      clearAt: clash ? r3(pre + Math.min(tail, gb.period)) : D,
      sidechainDuck: 0.38,
    };
    plan.djDsp = {
      filterQ: { A: 1.35, B: 1.35 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const aFadeStart = r3(pre - 0.18 * ga.period);
    const colourStart = r3(pre - ga.period);
    const revLead = r3(pre - 3 * ga.period);
    const revHoldAt = r3(pre - 0.6 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'low', [[0, 1], [colourStart, 1], ...smoothCurve(colourStart, pre, (u) => 1 - 0.45 * smoothstep(u)), [D, 0.55]]);
    lb.set('A', 'filter', [[0, 0], [colourStart, 0], ...smoothCurve(colourStart, pre, (u) => 0.16 * smoothstep(u)), [D, 0.16]]);
    lb.set('A', 'reverb', [[0, 0], [revLead, 0], ...smoothCurve(revLead, revHoldAt, (u) => 0.96 * smoothstep(u)), [pre, 0.96], [pre + 0.01, 0], [D, 0]]);
    lb.set('A', 'gain', [[0, 1], [aFadeStart, 1], ...smoothCurve(aFadeStart, pre, cosDown), [D, 0]]);
    applyWarmBEntry(lb, D, bDelay, gb.period, bInfo, -0.64, 3.5, 1.15);
    plan.automation = lb.build();
    plan.confidence = 0.84;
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
  const basePre = barA;
  const tail = r3(clamp(1.5 * barB, 2.2, 4.5));
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const pre = r3(Math.max(basePre, Math.ceil(bInfo.pickup / barA) * barA));
  const bDelay = r3(pre - bInfo.pickup);
  const D = r3(Math.max(pre + tail, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const rateHz = 2 / ga.period;
  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const fxClear = r3(Math.min(D, pre + 2.5 * gb.period));
    const plan = makeBasePlan(a, b, A, B, settings, 'beat-gate-cut', 'drop_mix', aExit, bInfo.entry, D, pre, bDelay);
    plan.reverb = {
      decay: 0.78,
      highpassHz: 280,
      damp: 0.34,
      freezeAt: pre,
      sidechainDuck: 0.30,
      clearAt: fxClear,
    };
    plan.djDsp = {
      gaterA: { rateHz, duty: 0.44, autoPan: 0.34 },
      filterQ: { A: 1.45 },
      riser: { fromHz: 320, toHz: 7500, q: 1.8 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const gateStart = Math.max(0, pre - barA);
    const revStart = Math.max(0, pre - 2 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gate', [[0, 0], [gateStart, 0], [gateStart + 0.015, 0.92], [Math.max(gateStart + 0.02, pre - 2 * ga.period), 0.96], [pre, 1], [D, 1]]);
    lb.set('A', 'low', [[0, 1], [gateStart, 1], ...smoothCurve(gateStart, pre, (u) => 1 - 0.9 * smoothstep(u)), [D, 0.1]]);
    lb.set('A', 'filter', [[0, 0], [gateStart, 0], ...smoothCurve(gateStart, pre, (u) => 0.52 * smoothstep(u)), [D, 0.52]]);
    lb.set('A', 'riser', [[0, 0], [revStart, 0], [Math.max(revStart + 0.02, pre - 0.02), 0.36], [pre, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [revStart, 0], [Math.max(revStart + 0.02, pre - 0.02), 0.46], [pre, 0], [D, 0]]);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, pre - 0.03), 1], [Math.min(D, pre + 0.04), 0], [D, 0]]);
    applyPunchBEntry(lb, D, bDelay, bInfo, true);
    plan.automation = lb.build();
    plan.confidence = 0.83;
    return plan;
  }
  return null;
}

function planBeatGateStaggered(
  a: DjLabTrack,
  b: DjLabTrack,
  A: TrackAnalysis,
  B: TrackAnalysis,
  ga: BeatGrid,
  gb: BeatGrid,
  settings: AutoMixSettings,
  mode: 'beat-gate-vocal-first' | 'beat-gate-beat-first',
  preferredHandoffA?: number,
  forced = false,
): TransitionPlan | null {
  const barA = 4 * ga.period;
  const maxBlend = Math.min(48, settings.maxBlendSeconds);
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const rel = tempoRelation(ga.bpm, gb.bpm);
  const maxStretch = forced ? Math.min(12, Math.max(settings.maxStretchPercent, 8)) : Math.min(7, settings.maxStretchPercent);
  const canMatch = rel.stretchPercent <= maxStretch;
  if (!canMatch && !forced) return null;

  const bars = 4;
  const nativeA = bars * barA;
  const tg = canMatch ? buildTempoGlide(bars, ga.period, rel) : null;
  const nativeB = tg ? nativeA * rel.ratio : nativeA;
  if (nativeB + 2 >= B.audibleEnd - B.audibleStart) return null;

  const bInfo = pickCleanBEntry(b, B, gb, nativeB, maxSkip);
  if (!bInfo) return null;

  const D = tg ? tg.duration : r3(nativeA);
  if (D > maxBlend) return null;
  const swap = tg ? tg.swapAt : r3(2 * barA);
  const beat = tg ? tg.beatAtSwap : ga.period;
  const b1 = tg ? r3(tg.tOfA(barA)) : r3(barA);
  const b3 = tg ? r3(tg.tOfA(3 * barA)) : r3(3 * barA);

  const handoffs = findHandoffs(a, A, ga, nativeA, 0.05, preferredHandoffA, 0.45);
  for (const handoff of handoffs) {
    const aExit = handoff - nativeA;
    if (aExit < A.audibleStart + 0.02 || aExit + nativeA > A.audibleEnd) continue;

    const method = tg ? 'beatmatch_blend' : 'drop_mix';
    const plan = makeBasePlan(a, b, A, B, settings, mode, method, aExit, bInfo.entry, D, swap, 0);
    if (tg) {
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
    }
    plan.djDsp = {
      clubCrossoverHz: 250,
      monoBassBelowHz: 120,
      gaterA: { rateHz: 2 / beat, duty: 0.44, autoPan: 0.50 },
      filterQ: { A: 1.75 },
      softClipMaster: true,
    };
    plan.echo = {
      delay: clampEchoDelay(0.5 * beat),
      feedback: 0.54,
      width: 0.78,
      lowpassHz: 4400,
      interp: 'hermite',
      sidechainDuck: 0.26,
      clearAt: D,
    };
    plan.reverb = {
      decay: 0.62,
      highpassHz: 380,
      damp: 0.34,
      sidechainDuck: 0.35,
      clearAt: D,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    const lb = new LaneBuilder(D, 0);
    const gap = r3(Math.min(0.08, 0.125 * beat));
    const echoStart = r3(Math.max(swap, D - 2 * beat));
    const revStart = r3(Math.max(swap, D - beat));
    const fadeEnd = r3(Math.max(swap + 0.05, D - 0.02));

    if (mode === 'beat-gate-vocal-first') {
      // Stage 1 (0..swap): vocal A fades/gates out as vocal B enters over beat A.
      const bAttackEnd = r3(Math.min(b1, 2 * beat));
      const midOutEnd = r3(Math.max(0.2, swap - 0.5 * beat));
      lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bAttackEnd, sinUp), [D, 1]]);
      lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, fadeEnd, cosDown), [D, 0]]);
      lb.set('A', 'mid', [[0, 1], ...smoothCurve(0, midOutEnd, (u) => 1 - 0.88 * smoothstep(u)), [D, 0.12]]);
      lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(0, midOutEnd, (u) => 0.85 * smoothstep(u)), [D, 0.85]]);
      lb.set('A', 'high', [[0, 1], ...smoothCurve(0, swap, (u) => 1 - 0.52 * smoothstep(u)), [D, 0.48]]);
      lb.set('B', 'mid', [[0, 0], ...smoothCurve(0, b1, (u) => smoothstep(u)), [D, 1]]);
      lb.set('B', 'high', [[0, 0.35], ...smoothCurve(0, b1, (u) => 0.35 + 0.65 * smoothstep(u)), [D, 1]]);
      // Stage 2 (swap..D): swap beats cleanly on the bar-2 downbeat and stereo-gate A's rhythm out.
      lb.set('A', 'low', [[0, 1], [Math.max(0.02, swap - gap), 1], [swap, 0], [D, 0]]);
      lb.set('B', 'low', [[0, 0], [Math.max(0.02, swap - gap), 0], [swap, 1], [D, 1]]);
      lb.set('A', 'gate', [[0, 0], [b1, 0], ...smoothCurve(b1, Math.max(b1 + 0.02, swap - 0.02), (u) => 0.42 * smoothstep(u), 4), [swap, 0.95], [D, 1]]);
      lb.set('A', 'filter', [[0, 0], [swap, 0], ...smoothCurve(swap, D, (u) => 0.58 * smoothstep(u)), [D, 0.58]]);
    } else {
      // Stage 1 (0..swap): beat A swaps out for beat B at bar 1 while vocal A rides cleanly over B's beat.
      const bassAt = b1;
      lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bassAt, sinUp), [D, 1]]);
      lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, fadeEnd, cosDown), [D, 0]]);
      lb.set('A', 'low', [[0, 1], [Math.max(0.02, bassAt - gap), 1], [bassAt, 0], [D, 0]]);
      lb.set('B', 'low', [[0, 0], [Math.max(0.02, bassAt - gap), 0], [bassAt, 1], [D, 1]]);
      lb.set('B', 'mid', [[0, 0.14], [swap, 0.14], ...smoothCurve(swap, b3, (u) => 0.14 + 0.86 * smoothstep(u)), [D, 1]]);
      lb.set('B', 'midPocket', [[0, 0.84], [swap, 0.84], ...smoothCurve(swap, b3, (u) => 0.84 * (1 - smoothstep(u))), [D, 0]]);
      lb.set('B', 'high', [[0, 0.55], [swap, 0.55], ...smoothCurve(swap, b3, (u) => 0.55 + 0.45 * smoothstep(u)), [D, 1]]);
      // Stage 2 (swap..D): vocal A gets stereo-gated out and opens space for vocal B.
      lb.set('A', 'mid', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - smoothstep(u)), [D, 0]]);
      lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.55 * smoothstep(u)), [D, 0.45]]);
      lb.set('A', 'gate', [[0, 0], [Math.max(0, swap - 0.015), 0], [swap, 0.94], [D, 1]]);
      lb.set('A', 'filter', [[0, 0], [swap, 0], ...smoothCurve(swap, D, (u) => 0.55 * smoothstep(u)), [D, 0.55]]);
    }
    lb.set('A', 'echo', [[0, 0], [echoStart, 0], [Math.max(echoStart + 0.02, fadeEnd), mode === 'beat-gate-beat-first' ? 0.56 : 0.52], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [revStart, 0], [Math.max(revStart + 0.02, fadeEnd), 0.14], [D, 0]]);
    plan.automation = lb.build();
    plan.confidence = canMatch ? 0.84 : 0.78;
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

  // Prefer an energetic buildup/drop or phrase downbeat in A's late active body for the double drop alignment
  const strongA = detectStrongSections(A);
  const doubleWin = recommendedExitWindow(A, preBars * barA, postBars * barA);
  const minExitA = minAllowedAExit(A, strongA.activeEnd);
  const earliestDropA = Math.max(
    doubleWin.earliest,
    minExitA + preBars * barA,
    A.audibleStart + preBars * barA + 0.05,
  );
  const latestDropA = Math.min(doubleWin.latest, A.audibleEnd - postBars * barA - 0.05);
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
        const earlyPenalty = 0.015 * Math.max(0, strongA.activeEnd - t);
        return hasDrop + hasBuild + clamp(rmsJump / 10, -0.2, 0.4) + (rmsPost >= A.bodyRmsDb - 4 ? 0.2 : 0) - earlyPenalty;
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
      sidechainDuckA: { depth: 0.30, releaseMs: 90 },
      filterQ: { A: 1.35, B: 1.35 },
      softClipMaster: true,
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
    // Two-bar bass call-and-response with short, beat-scaled swaps:
    // [swap..b2]: B bass; [b2..b3]: A bass; [b3..D]: B bass as A fades cleanly out
    const snap = clamp(0.09 * beat, 0.022, 0.05);
    const breath = snap;
    if (preBars > 0) {
      lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, swap, sinUp), [D, 1]]);
      lb.set('B', 'filter', [...smoothCurve(0, swap, (u) => -0.25 * (1 - smoothstep(u))), [D, 0]]);
      lb.set('A', 'low', [[0, 1], [Math.max(0, swap - snap), 1], [swap, 0], [b2 - breath, 0], [b2, 0.5], [b2 + snap, 1], [b3 - breath, 1], [b3, 0.42], [b3 + snap, 0], [D, 0]]);
      lb.set('B', 'low', [[0, 0], [swap, 0], [swap + snap, 1], [b2 - breath, 1], [b2, 0.5], [b2 + snap, 0], [b3 - breath, 0], [b3, 0.58], [b3 + snap, 1], [D, 1]]);
    } else {
      lb.set('B', 'gain', [[0, 0], [0.02, 1], [D, 1]]);
      lb.set('A', 'low', [[0, 0], [b2 - breath, 0], [b2, 0.5], [b2 + snap, 1], [b3 - breath, 1], [b3, 0.42], [b3 + snap, 0], [D, 0]]);
      lb.set('B', 'low', [[0, 1], [b2 - breath, 1], [b2, 0.5], [b2 + snap, 0], [b3 - breath, 0], [b3, 0.58], [b3 + snap, 1], [D, 1]]);
    }
    lb.set('A', 'mid', [[0, 1], [swap, 1], ...smoothCurve(swap, b3, (u) => 1 - 0.55 * smoothstep(u)), [D, 0.45]]);
    lb.set('A', 'filter', [[0, 0], [b2, 0], ...smoothCurve(b2, D, (u) => 0.42 * smoothstep(u))]);
    lb.set('A', 'midPocket', [[0, 0], [swap, 0.65], [D, 0.65]]);
    lb.set('A', 'high', [[0, 1], [b2, 1], [b3, 0.72], [D, 0.45]]);
    lb.set('A', 'gain', [[0, 1], [b3, 1], ...smoothCurve(b3, D, cosDown)]);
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
  if (dropB && dropB.time - nativePreB >= B.audibleStart && dropB.time + 2 * barA * rel.ratio <= B.audibleEnd) {
    bEntry = dropB.time - nativePreB;
    arrivalTime = dropB.time;
  } else {
    const bInfo = pickCleanBEntry(b, B, gb, nativeB, maxSkip);
    if (bInfo && (maxSkip > 0 || bInfo.pickup <= 0.02)) {
      bEntry = bInfo.firstDownbeat;
      arrivalTime = bEntry + nativePreB;
    }
  }
  if (bEntry === null || bEntry + nativeB > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, 4 * barA, 2 * barA, preferredHandoffA, 0.45);
  const local = A.local;
  const hasFill = (t: number) => {
    if (a.dj?.fills.some((f) => Math.abs(f.barEnd - t) <= 0.06)) return true;
    if (!local) return false;
    const final = curveSliceMean(local.transients, local.rate, t - 2 * ga.period, t);
    const previous = curveSliceMean(local.transients, local.rate, t - barA, t - 2 * ga.period);
    return final >= 0.5 && final >= previous + 0.18 &&
      measured(A, 'highDb', t - 2 * ga.period, t) >= measured(A, 'highDb', t - barA, t - 2 * ga.period) + 1.5;
  };
  if (preferredHandoffA === undefined) {
    // Look for a measured fill among the highest-scoring exits, within the same end window.
    const fillIndex = handoffs.slice(0, 5).findIndex(hasFill);
    if (fillIndex > 0) handoffs.unshift(...handoffs.splice(fillIndex, 1));
  }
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
      filterQ: { A: 1.45, B: 1.15 },
      riser: { fromHz: 340, toHz: 7500, q: 2.0 },
      softClipMaster: true,
    };
    plan.reverb = {
      decay: 0.80,
      highpassHz: 280,
      damp: 0.34,
      freezeAt: swap,
      sidechainDuck: 0.35,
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
    const fillLeads = hasFill(handoff);
    (plan.debug.djLab as Record<string, unknown>).variant = fillLeads ? 'fill-to-drop' : 'teaser-stabs';

    const lb = new LaneBuilder(D, 0);
    const stab1End = r3(Math.min(b1, tg.tOfA(ga.period)));
    const stab2End = r3(Math.min(swap, tg.tOfA(2 * barA + ga.period)));

    lb.set('B', 'gain', [
      [0, 0],
      [0.015, 0.94],
      [Math.max(0.03, stab1End - 0.04), 0.94],
      [stab1End, 0],
      [b2, 0],
      [b2 + 0.015, fillLeads ? 0.48 : 0.98],
      [Math.max(b2 + 0.03, stab2End - 0.04), fillLeads ? 0.48 : 0.98],
      [stab2End, 0],
      [Math.max(stab2End + 0.02, swap - 0.02), 0],
      [swap, 1],
      [D, 1],
    ]);
    lb.set('B', 'filter', [[0, -0.24], [b2, -0.18], [swap - 0.02, -0.10], [swap, -0.10], [Math.min(D, swap + 0.4 * beat), 0], [D, 0]]);
    lb.set('A', 'midPocket', [
      [0, 0],
      [0.02, 0.72],
      [stab1End, 0.15],
      [b2, 0.15],
      [b2 + 0.02, 0.78],
      [stab2End, 0.35],
      [swap, 0.78],
      [D, 0.78],
    ]);
    snapBassSwap(lb, swap, beat, D, 0, 0.03);
    lb.set('A', 'mid', [[0, 1], [Math.max(0, swap - 0.5 * beat), 1], ...smoothCurve(Math.max(0, swap - 0.5 * beat), Math.min(D, swap + 2.5 * beat), (u) => 1 - 0.65 * smoothstep(u)), [D, 0.35]]);
    lb.set('A', 'gain', [
      [0, 1],
      [0.015, 0.18],
      [stab1End, 0.90],
      [b2, 0.85],
      [b2 + 0.015, 0.15],
      [stab2End, 0.78],
      [b3, 0.74],
      [Math.max(b3 + 0.02, swap - 0.02), 0.55],
      [Math.min(D, swap + 0.5 * beat), 0],
      [D, 0],
    ]);
    lb.set('A', 'filter', [[0, 0], [b1, 0.16], [b2, 0.32], [b3, 0.44], ...smoothCurve(b3, swap, (u) => 0.44 + 0.16 * smoothstep(u)), [D, 0.60]]);
    lb.set('A', 'riser', [[0, 0], [b3, 0], ...smoothCurve(b3, Math.max(b3 + 0.05, swap - 0.02), (u) => 0.38 * smoothstep(u)), [swap, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [b3, 0], [Math.max(b3 + 0.02, swap - 0.015), 0.56], [swap, 0], [D, 0]]);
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

function planPhraseCut(
  a: DjLabTrack, b: DjLabTrack, A: TrackAnalysis, B: TrackAnalysis,
  ga: BeatGrid, gb: BeatGrid, settings: AutoMixSettings,
  style: 'dry-phrase-cut' | 'pickup-answer-cut', preferredHandoffA?: number,
): TransitionPlan | null {
  if (ga.downbeatConfidence < 0.6 || gb.downbeatConfidence < 0.6) return null;
  const answer = style === 'pickup-answer-cut';
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const tail = 4 * gb.period;
  const cue = pickCleanBEntry(b, B, gb, tail, answer ? 0 : maxSkip);
  if (!cue || !gb.downbeats.some(t => Math.abs(t - cue.firstDownbeat) <= 0.001)) return null;
  const entry = answer ? B.audibleStart : Math.max(B.audibleStart, cue.firstDownbeat);
  const pickup = cue.firstDownbeat - entry;
  if (entry - B.audibleStart > maxSkip || cue.firstDownbeat + tail > B.audibleEnd) return null;
  if (!(measured(B, 'rmsDb', cue.firstDownbeat, cue.firstDownbeat + gb.period) >= B.bodyRmsDb - 8)) return null;
  if (answer && (pickup < 0.5 * gb.period || pickup > 2 * gb.period ||
    !(measured(B, 'rmsDb', entry, cue.firstDownbeat) >= B.bodyRmsDb - 12))) return null;

  const lead = Math.max(4 * ga.period, pickup + 0.1);
  const duration = r3(lead + tail);
  if (duration > settings.maxBlendSeconds) return null;
  const markers = A.phraseConfidence >= 0.55 ? [...A.phrases, ...A.sectionBoundaries] : A.sectionBoundaries;
  const handoff = findHandoffs(a, A, ga, lead, tail + 0.05, preferredHandoffA)
    .find(t => t + tail <= A.audibleEnd && markers.some(marker => Math.abs(marker - t) <= Math.min(0.09, ga.period / 6)));
  if (handoff === undefined) return null;

  const delay = r3(lead - pickup);
  const plan = makeBasePlan(a, b, A, B, settings, style, 'drop_mix', handoff - lead, entry, duration, lead, delay);
  const lb = new LaneBuilder(duration, delay);
  // Finish A before the answering syllable, even when it precedes the bar line.
  lb.set('A', 'gain', [[0, 1], [delay - 0.008, 1], [delay, 0], [duration, 0]]);
  lb.set('B', 'gain', answer
    ? [[0, 0], [0.008, 0.84], [pickup, 1], [duration - delay, 1]]
    : [[0, 0], [0.004, 1], [duration - delay, 1]]);
  plan.automation = lb.build();
  plan.entrySelection = { kind: entry > B.audibleStart + 0.1 ? 'section' : 'start',
    skippedSeconds: r3(entry - B.audibleStart), arrivalTime: r3(cue.firstDownbeat), confidence: r3(gb.downbeatConfidence) };
  return plan;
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
  const tail = r3(clamp(6 * gb.period, 2.2, 4.5));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo || !gb.downbeats.some((t) => Math.abs(t - bInfo.firstDownbeat) <= 0.001)) return null;

  const bEntry = bInfo.entry;
  const pre = r3(Math.max(exactPreBars(barA, 2.2, 5.2), Math.ceil(bInfo.pickup / barA) * barA));
  const bDelay = r3(pre - bInfo.pickup);
  const D = r3(pre + tail);
  if (D > maxBlend || bInfo.firstDownbeat + tail > B.audibleEnd) return null;

  const extraRelease = Math.min(0.25, 0.35 * gb.period);
  const handoffs = findHandoffs(a, A, ga, pre, extraRelease + 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || handoff + extraRelease > A.audibleEnd) continue;

    const fxClear = r3(Math.min(D, pre + 2 * gb.period));
    const throwStart = r3(pre - beatA);

    const plan = makeBasePlan(a, b, A, B, settings, 'slam-on-the-one', 'drop_mix', aExit, bEntry, D, pre, bDelay);
    plan.echo = {
      delay: clampEchoDelay(0.5 * beatA),
      feedback: 0.34,
      width: 0.80,
      lowpassHz: 4200,
      interp: 'hermite',
      sidechainDuck: 0.48,
      clearAt: fxClear,
    };
    plan.reverb = { decay: 0.72, highpassHz: 300, damp: 0.35, sidechainDuck: 0.25, clearAt: fxClear };
    plan.djDsp = {
      riser: { fromHz: 450, toHz: 5300, q: 1.5 },
      filterQ: { A: 1.3, B: 0.85 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bEntry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bEntry - B.audibleStart),
      arrivalTime: bInfo.firstDownbeat,
      confidence: r3(gb.downbeatConfidence),
    };

    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [pre - 0.35 * beatA, 1], [pre, 0.22], [pre + extraRelease, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [pre - 0.35 * beatA, 1], [pre, 0.12], [pre + extraRelease, 0], [D, 0]]);
    lb.set('A', 'filter', [[0, 0], [throwStart, 0], ...smoothCurve(throwStart, pre, (u) => 0.35 * smoothstep(u), 4), [D, 0.35]]);
    lb.set('A', 'echo', [[0, 0], [throwStart, 0], [pre - 0.6 * beatA, 0.36], [pre - 0.04, 0.36], [pre, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [throwStart, 0], [pre - 0.25 * beatA, 0.20], [pre, 0], [D, 0]]);
    lb.set('A', 'riser', [[0, 0], [throwStart, 0], [pre - 0.11, 0.21], [pre - 0.012, 0], [D, 0]]);
    applyWarmBEntry(lb, D, bDelay, gb.period, bInfo, -0.36, 1.1, 0.65);
    plan.automation = lb.build();
    plan.confidence = 0.82;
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
        const dive = tg.tOfA(4 * barA / 3);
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
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.75, B: 1.55 },
          sidechainDuckA: { depth: 0.30, releaseMs: 95 },
          softClipMaster: true,
        };
        plan.reverb = {
          decay: 0.84,
          highpassHz: 200,
          damp: 0.34,
          sidechainDuck: 0.28,
          clearAt: D,
        };
        plan.entrySelection = {
          kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
          skippedSeconds: r3(bInfo.entry - B.audibleStart),
          arrivalTime: r3(bInfo.firstDownbeat),
          confidence: r3(gb.downbeatConfidence),
        };
        const lb = new LaneBuilder(D, 0);
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
        lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, Math.min(swap, 2 * barA), sinUp), [D, 1]]);
        snapBassSwap(lb, swap, tg.beatAtSwap, D, 0, 0.03);
        const fastDive = r3(swap * 0.35);
        lb.set('A', 'filter', [
          [0, 0],
          ...smoothCurve(0, fastDive, (u) => -0.48 * smoothstep(u)),
          ...smoothCurve(fastDive, swap, (u) => -0.48 - 0.34 * smoothstep(u)),
          ...smoothCurve(swap, D, (u) => -0.82 - 0.08 * smoothstep(u)),
          [D, -0.90],
        ]);
        lb.set('A', 'reverb', [
          [0, 0],
          ...smoothCurve(0, swap, (u) => 0.52 * smoothstep(u)),
          ...smoothCurve(swap, D, (u) => 0.52 * (1 - smoothstep(u))),
          [D, 0],
        ]);
        lb.set('B', 'filter', [[0, -0.77], [dive, -0.77], ...smoothCurve(dive, Math.min(D, swap + 4 * tg.beatAtSwap), (u) => -0.77 * (1 - smoothstep(u))), [D, 0]]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - 2 * tg.beatAtSwap), Math.min(D, swap + tg.beatAtSwap), (u) => 0.65 * smoothstep(u)), [D, 0.65]]);
        plan.automation = lb.build();
        plan.confidence = 0.83;
        return plan;
      }
    }
  }

  const basePre = r3(clamp(2 * barA, 2.6, 5.0));
  const tail = r3(clamp(2 * barB, 2.8, 5.4));
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;
  const pre = r3(Math.max(basePre, bInfo.pickup + beatA));
  const bDelay = r3(pre - bInfo.pickup);
  const D = r3(Math.max(pre + 0.8 * gb.period, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.48);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;
    const plan = makeBasePlan(a, b, A, B, settings, 'submerge-emerge', 'crossfade', aExit, bInfo.entry, D, pre, bDelay);
    plan.djDsp = {
      clubCrossoverHz: 250,
      monoBassBelowHz: 120,
      filterQ: { A: 1.35, B: 1.35 },
      sidechainDuckA: { depth: 0.30, releaseMs: 95 },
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
    lb.set('A', 'gain', [[0, 1], [aFadeStart, 1], ...smoothCurve(aFadeStart, pre + Math.min(0.6, 0.6 * beatA), cosDown), [D, 0]]);
    lb.set('A', 'low', [[0, 1], ...smoothCurve(Math.max(0, pre - 1.5 * beatA), pre, (u) => 1 - smoothstep(u)), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, pre, (u) => -0.82 * smoothstep(u)), [D, -0.82]]);
    lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, pre - 2 * beatA), pre, (u) => 0.65 * smoothstep(u)), [D, 0.65]]);
    applyWarmBEntry(lb, D, bDelay, gb.period, bInfo, -0.78, 3.2, 1.2);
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
    if (rel.m !== 1 || rel.stretchPercent <= 4 || rel.stretchPercent > 14) return null;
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
      const bRampEnd = Math.min(swap, 2 * barA);
      if (styleId === 'half-double-gearshift') {
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.35 },
          sidechainDuckA: { depth: 0.30, releaseMs: 110 },
          softClipMaster: true,
        };
        lb.set('A', 'gain', [[0, 1], [swap, 1], ...smoothCurve(swap, D, cosDown)]);
        lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bRampEnd, sinUp), [D, 1]]);
        snapBassSwap(lb, swap, beat, D, 0, 0.03);
        lb.set('A', 'filter', [[0, 0], [swap, 0], ...smoothCurve(swap, D, (u) => 0.35 * smoothstep(u))]);
        lb.set('B', 'high', [[0, 0.55], ...smoothCurve(0, swap, (u) => 0.55 + 0.45 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.55 * smoothstep(u))]);
        lb.set('B', 'mid', [[0, 0.65], ...smoothCurve(0, swap, (u) => 0.65 + 0.35 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + beat), (u) => 0.72 * smoothstep(u)), [D, 0.72]]);
        plan.confidence = 0.86;
      } else {
        plan.djDsp = {
          clubCrossoverHz: 250,
          monoBassBelowHz: 120,
          filterQ: { A: 1.35, B: 1.15 },
          sidechainDuckA: { depth: 0.35, releaseMs: 110 },
          softClipMaster: true,
        };
        plan.reverb = {
          decay: 0.82,
          highpassHz: 260,
          damp: 0.34,
          freezeAt: swap,
          sidechainDuck: 0.28,
          clearAt: D,
        };
        lb.set('A', 'gain', [[0, 1], [swap, 0.88], ...smoothCurve(swap, D, (u) => 0.88 * cosDown(u))]);
        lb.set('B', 'gain', [[0, 0], ...smoothCurve(0, bRampEnd, sinUp), [D, 1]]);
        snapBassSwap(lb, swap, beat, D, 0, 0.03);
        lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, swap, (u) => 0.24 * smoothstep(u)), ...smoothCurve(swap, D, (u) => 0.24 + 0.24 * smoothstep(u)), [D, 0.48]]);
        lb.set('A', 'reverb', [[0, 0.08], ...smoothCurve(0, swap, (u) => 0.08 + 0.44 * smoothstep(u)), [Math.min(D, swap + 0.04), 0], [D, 0]]);
        lb.set('B', 'filter', [[0, -0.48], ...smoothCurve(0, swap, (u) => -0.48 + 0.34 * smoothstep(u)), ...smoothCurve(swap, Math.min(D, swap + 1.5 * beat), (u) => -0.14 * (1 - smoothstep(u))), [D, 0]]);
        lb.set('B', 'high', [[0, 0.50], ...smoothCurve(0, swap, (u) => 0.50 + 0.50 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'high', [[0, 1], [swap, 1], ...smoothCurve(swap, D, (u) => 1 - 0.60 * smoothstep(u))]);
        lb.set('B', 'mid', [[0, 0.65], ...smoothCurve(0, swap, (u) => 0.65 + 0.35 * smoothstep(u)), [D, 1]]);
        lb.set('A', 'midPocket', [[0, 0], ...smoothCurve(Math.max(0, swap - beat), Math.min(D, swap + beat), (u) => 0.72 * smoothstep(u)), [D, 0.72]]);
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
  const basePre = 2 * barA;
  const tail = r3(clamp(1.5 * barB, 2.2, 4.5));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const drop = maxSkip > 0 ? findBDrop(b, B, gb, maxSkip) : null;
  const bInfo = drop && drop.time + tail <= B.audibleEnd
    ? { entry: drop.time, firstDownbeat: drop.time, pickup: 0 }
    : pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const pre = r3(Math.max(basePre, Math.ceil(bInfo.pickup / barA) * barA));
  const bDelay = r3(pre - bInfo.pickup);
  const D = r3(Math.max(pre + 1.5 * gb.period, bDelay + bInfo.pickup + tail));
  if (D > maxBlend || bInfo.entry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.5);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const cutAt = pre;
    const fxClear = r3(Math.min(D, pre + 2.5 * gb.period));
    const plan = makeBasePlan(a, b, A, B, settings, 'filter-stutter-drop', 'drop_mix', aExit, bInfo.entry, D, pre, bDelay);
    plan.echo = {
      delay: clampEchoDelay(0.5 * ga.period),
      feedback: 0.44,
      width: 0.78,
      lowpassHz: 4600,
      interp: 'hermite',
      sidechainDuck: 0.45,
      clearAt: fxClear,
    };
    plan.reverb = {
      decay: 0.62,
      highpassHz: 360,
      damp: 0.35,
      sidechainDuck: 0.40,
      clearAt: fxClear,
    };
    plan.djDsp = {
      filterQ: { A: 2.0 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bInfo.entry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bInfo.entry - B.audibleStart),
      arrivalTime: r3(bInfo.firstDownbeat),
      confidence: r3(gb.downbeatConfidence),
    };

    // Choke the offbeats in A's final bar with a resonant low-pass sweep and deep level chop.
    const halfBeat = 0.5 * beatA;
    const stutterPts: Points = [[0, 0]];
    const gainPts: Points = [[0, 1]];
    for (let subdivisionsLeft = 7; subdivisionsLeft >= 1; subdivisionsLeft--) {
      const t = r3(cutAt - subdivisionsLeft * halfBeat);
      const closed = subdivisionsLeft % 2 === 1;
      const depth = -(0.68 + 0.02 * (7 - subdivisionsLeft));
      stutterPts.push([t - 0.015, stutterPts.at(-1)![1]], [t, closed ? depth : 0]);
      gainPts.push([t - 0.015, gainPts.at(-1)![1]], [t, closed ? 0.18 : 1]);
    }
    stutterPts.push([D, stutterPts.at(-1)![1]]);
    gainPts.push([cutAt - 0.012, 0.18], [cutAt, 0], [D, 0]);
    const echoStart = Math.max(0, cutAt - ga.period);
    const lowStart = Math.max(0, cutAt - 1.5 * ga.period);
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', gainPts);
    lb.set('A', 'low', [[0, 1], [lowStart, 1], ...smoothCurve(lowStart, cutAt, (u) => 1 - smoothstep(u), 4), [D, 0]]);
    lb.set('A', 'filter', stutterPts);
    lb.set('A', 'echo', [[0, 0], [echoStart, 0], [Math.max(echoStart + 0.02, cutAt - 0.015), 0.28], [cutAt, 0], [D, 0]]);
    lb.set('A', 'reverb', [[0, 0], [echoStart, 0], [Math.max(echoStart + 0.02, cutAt - 0.015), 0.10], [cutAt, 0], [D, 0]]);
    applyPunchBEntry(lb, D, bDelay, bInfo, true);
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
  const basePre = 2 * barA;
  const tail = r3(clamp(2 * barB, 2.8, 5.0));
  const maxSkip = settings.entryMode === 'preserve' ? 0 : settings.maxEntrySkipSeconds ?? 45;
  const bInfo = pickCleanBEntry(b, B, gb, tail, maxSkip);
  if (!bInfo) return null;

  const drop = maxSkip >= 4 ? findBDrop(b, B, gb, maxSkip) : null;
  const useDrop = !!drop && drop.time + tail <= B.audibleEnd;
  const bEntry = useDrop ? drop.time : bInfo.entry;
  const effectivePickup = useDrop ? 0 : bInfo.pickup;
  const pre = r3(Math.max(basePre, Math.ceil((effectivePickup + 0.25) / barA) * barA));
  const bDelay = r3(pre - effectivePickup);
  const D = r3(Math.max(pre + tail, bDelay + effectivePickup + tail));
  if (D > maxBlend || bEntry + D - bDelay > B.audibleEnd) return null;

  const handoffs = findHandoffs(a, A, ga, pre, 0.05, preferredHandoffA, 0.48);
  for (const handoff of handoffs) {
    const aExit = handoff - pre;
    if (aExit < A.audibleStart + 0.02 || aExit + pre > A.audibleEnd) continue;

    const cutAt = r3(Math.max(0.1, pre - Math.min(0.14, 0.24 * beatA)));
    const fxClear = r3(Math.min(D, pre + 2.5 * gb.period));
    const echoStart = Math.max(0, cutAt - beatA);

    const plan = makeBasePlan(a, b, A, B, settings, 'riser-tension-hijack', 'drop_mix', aExit, bEntry, D, pre, bDelay);
    plan.echo = {
      delay: clampEchoDelay(0.5 * beatA),
      feedback: 0.48,
      width: 0.82,
      lowpassHz: 4800,
      interp: 'hermite',
      sidechainDuck: 0.46,
      clearAt: fxClear,
    };
    plan.djDsp = {
      filterQ: { A: 1.5 },
      riser: { fromHz: 310, toHz: 6800, q: 1.5 },
      softClipMaster: true,
    };
    plan.entrySelection = {
      kind: bEntry > B.audibleStart + 0.1 ? 'section' : 'start',
      skippedSeconds: r3(bEntry - B.audibleStart),
      arrivalTime: r3(useDrop ? drop.time : bInfo.firstDownbeat),
      confidence: r3(useDrop ? drop.confidence : gb.downbeatConfidence),
    };

    const lowStart = r3(Math.max(0, cutAt - 1.5 * beatA));
    const lb = new LaneBuilder(D, bDelay);
    lb.set('A', 'gain', [[0, 1], [Math.max(0, cutAt - 0.015), 1], [cutAt, 0], [D, 0]]);
    lb.set('A', 'low', [[0, 1], [lowStart, 1], ...smoothCurve(lowStart, cutAt, (u) => 1 - smoothstep(u), 4), [D, 0]]);
    lb.set('A', 'filter', [[0, 0], ...smoothCurve(0, cutAt, (u) => 0.71 * smoothstep(u)), [D, 0.71]]);
    lb.set('A', 'riser', [[0, 0], ...smoothCurve(0, Math.max(0.05, cutAt - 0.045), (u) => 0.88 * smoothstep(u)), [cutAt, 0], [D, 0]]);
    lb.set('A', 'echo', [[0, 0], [echoStart, 0], [Math.max(echoStart + 0.02, cutAt - 0.015), 0.50], [cutAt, 0], [D, 0]]);
    applyPunchBEntry(lb, D, bDelay, { pickup: effectivePickup });

    plan.automation = lb.build();
    plan.confidence = 0.83;
    return plan;
  }
  return null;
}

const RELAXED_GRID_STYLES = new Set<DjLabStyleId>([
  'space-reverb-wash',
  'submerge-emerge',
  'club-echo-drop',
  'last-beat-dub',
  'club-slowing-echo',
  'club-vinyl-brake',
  'beat-gate-cut',
  'beat-gate-vocal-first',
  'beat-gate-beat-first',
  'filter-stutter-drop',
  'riser-tension-hijack',
]);

export function planDjLabTransition(
  a: DjLabTrack,
  b: DjLabTrack,
  settings: AutoMixSettings,
  styleId: DjLabStyleId,
  preferredHandoffA?: number,
  forced = false,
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
    case 'phrase-bass-relay':
      return planBeatmatchStyle(a, b, A, B, ga, gb, settings, styleId, preferredHandoffA);
    case 'club-loop-roll':
      return planClubLoopRoll(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'club-echo-drop':
    case 'last-beat-dub':
      return planClubEchoDrop(a, b, A, B, ga, gb, settings, preferredHandoffA, styleId);
    case 'club-slowing-echo':
      return planClubSlowingEcho(a, b, A, B, ga, gb, settings, preferredHandoffA, forced);
    case 'club-vinyl-brake':
      return planClubVinylBrake(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'fakeout-drop-swap':
      return planFakeoutDropSwap(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'loop-b-intro-lock':
      return planLoopBIntroLock(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'space-reverb-wash':
      return planSpaceReverbWash(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'beat-gate-cut':
      return planBeatGateCut(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'beat-gate-vocal-first':
    case 'beat-gate-beat-first':
      return planBeatGateStaggered(a, b, A, B, ga, gb, settings, styleId, preferredHandoffA, forced);
    case 'double-drop':
      return planDoubleDrop(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'teaser-stabs':
      return planTeaserStabs(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'dry-phrase-cut':
    case 'pickup-answer-cut':
      return planPhraseCut(a, b, A, B, ga, gb, settings, styleId, preferredHandoffA);
    case 'slam-on-the-one':
      return planSlamOnTheOne(a, b, A, B, ga, gb, settings, preferredHandoffA);
    case 'submerge-emerge':
      return planSubmergeEmerge(a, b, A, B, ga, gb, settings, preferredHandoffA);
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
  'club-vinyl-brake',
  'beat-gate-cut',
  'beat-gate-vocal-first',
  'beat-gate-beat-first',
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
  'last-beat-dub',
]);

const LOOP_FAMILY = new Set<DjLabStyleId>([
  'club-loop-roll',
  'fakeout-drop-swap',
  'loop-b-intro-lock',
]);

const ECHO_FAMILY = new Set<DjLabStyleId>([
  'club-echo-drop',
  'club-slowing-echo',
  'space-reverb-wash',
  'last-beat-dub',
]);

const FILTER_FAMILY = new Set<DjLabStyleId>([
  'cross-filter-x-swap',
  'submerge-emerge',
  'filter-stutter-drop',
]);

const BLEND_FAMILY = new Set<DjLabStyleId>([
  'club-beatmatch-blend',
  'eq-ghost-blend',
  'sidechain-pump-blend',
  'tempo-ladder-ride',
  'phrase-bass-relay',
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
  'phrase-bass-relay',
]);

const CLUB_BOOST_STYLES = new Set<DjLabStyleId>([
  'double-drop',
  'slam-on-the-one',
  'riser-tension-hijack',
  'sidechain-pump-blend',
  'filter-stutter-drop',
  'beat-gate-cut',
  'beat-gate-vocal-first',
  'beat-gate-beat-first',
  'teaser-stabs',
]);

const CHAOS_BOOST_STYLES = new Set<DjLabStyleId>([
  'club-vinyl-brake',
  'filter-stutter-drop',
  'riser-tension-hijack',
  'fakeout-drop-swap',
  'beat-gate-cut',
  'beat-gate-vocal-first',
  'beat-gate-beat-first',
]);

export function sanitizeDjGenreRules(value: unknown): NonNullable<AutoMixSettings['djGenreRules']> {
  const rules = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return Object.fromEntries(DJ_LAB_STYLES.flatMap(({ id }) => {
    const groups = rules[id];
    return Array.isArray(groups) ? [[id, DJ_GENRE_GROUPS.filter(group => groups.includes(group))]] : [];
  }));
}

function genreFamily(genre: string | null | undefined): DjGenreGroup {
  const tag = (genre ?? '').trim().toLowerCase().replace(/[-_]/g, ' ');
  if (!tag || /^(unknown|unspecified|неизвестно)$/.test(tag)) return 'unknown';
  if (/classical|ambient|acoustic|folk|jazz|ballad|piano|классик|джаз|акуст|эмбиент/.test(tag)) return 'quiet';
  if (/hip\s*hop|rap|trap|grime|drill|boom\s*bap|рэп|хип\s*хоп|трэп/.test(tag)) return 'breaks';
  if (/house|techno|trance|electronic|edm|garage|dance|dnb|drum\s*(and|&)\s*bass|хаус|техно|электрон/.test(tag)) return 'club';
  return 'other';
}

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
    const preferred = planDjLabTransition(a, b, settings, preferredStyle, preferredHandoffA, true);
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
  const genreA = genreFamily(a.genre), genreB = genreFamily(b.genre);
  const quietPair = genreA === 'quiet' || genreB === 'quiet';
  const clubPair = genreA === 'club' && genreB === 'club';
  const unclassified = (genre: DjGenreGroup) => genre === 'unknown' || genre === 'other';
  const brakeFits = !quietPair && !clubPair && (genreA === 'breaks' || genreB === 'breaks' || (unclassified(genreA) && unclassified(genreB) && hasDropB && bpmGap >= 12));
  const hasSafeLoopB =
    (b.dj?.safeLoops.some((l) => l.start <= B.audibleStart + 45 && l.meanVocal <= 0.35) ?? false) ||
    (B.intro.end - B.audibleStart >= 4 * gb.period &&
      measured(B, 'midDensity', B.audibleStart, Math.min(B.intro.end, B.audibleStart + 8 * gb.period)) <= 0.52);

  let best: { styleId: DjLabStyleId; plan: TransitionPlan; score: number; why: string[] } | null = null;

  for (const spec of DJ_LAB_STYLES) {
    if (disabledSet.has(spec.id)) continue;
    if (profile === 'chill' && (SHOCKER_STYLES.has(spec.id) || LOOP_FAMILY.has(spec.id))) continue;
    const allowedGenres = settings.djGenreRules?.[spec.id];
    if (allowedGenres) {
      if (!allowedGenres.includes(genreB)) continue;
    } else {
      if (spec.id === 'club-vinyl-brake' && !brakeFits) continue;
      if (quietPair && (SHOCKER_STYLES.has(spec.id) || spec.id === 'slam-on-the-one')) continue;
    }
    const plan = planDjLabTransition(a, b, settings, spec.id, preferredHandoffA);
    if (!plan) continue;

    const aLevel = measured(A, 'rmsDb', Math.max(A.audibleStart, plan.aExit - 8), Math.min(A.audibleEnd, plan.aExit + plan.swapAt)) + gainA;
    const bLevel = measured(B, 'rmsDb', plan.bEntry, Math.min(B.audibleEnd, plan.bEntry + 12)) + gainB;
    const energyDelta = Number.isFinite(aLevel) && Number.isFinite(bLevel) ? bLevel - aLevel : 0;

    let score = plan.confidence * 0.5;
    const why: string[] = [];
    if (quietPair && ['dry-phrase-cut', 'pickup-answer-cut', 'eq-ghost-blend'].includes(spec.id)) {
      score += 0.14;
      why.push('спокойная подача жанра');
    } else if (clubPair && ['club-beatmatch-blend', 'phrase-bass-relay', 'cross-filter-x-swap'].includes(spec.id)) {
      score += 0.12;
      why.push('танцевальные жанры: сохранить непрерывный грув');
    }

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
        if (spec.id === 'club-beatmatch-blend') { score += 0.31; why.push('гармоничное сведение'); }
        if (spec.id === 'eq-ghost-blend') { score += 0.30; why.push('призрачная ротация EQ в тональности'); }
        if (spec.id === 'phrase-bass-relay') { score += 0.30; why.push('совместимый темп, чистый вход B и смена баса на сильной доле'); }
        if (spec.id === 'cross-filter-x-swap') { score += 0.30; why.push('встречные фильтры в тональности'); }
        if (spec.id === 'sidechain-pump-blend') { score += 0.26; why.push('ритмический сайдчейн-грув'); }
        if (spec.id === 'submerge-emerge') { score += 0.26; why.push('подводный фильтр-туннель'); }
        if (spec.id === 'club-echo-drop') { score += 0.14; why.push('чистый echo-out на фразе'); }
        if (spec.id === 'slam-on-the-one') { score += 0.21; why.push('чистый слэм в сильную долю'); }
        if (spec.id === 'double-drop') { score += hasDropB ? 0.23 : 0.14; why.push('совместимые BPM и тональность + дроп'); }
        if (spec.id === 'teaser-stabs') { score += hasDropB ? 0.22 : 0.12; why.push('тизеры перед дропом'); }
        if (spec.id === 'beat-gate-vocal-first') score += 0.19;
        if (spec.id === 'beat-gate-beat-first') score += 0.19;
        if (spec.id === 'loop-b-intro-lock') { score += hasSafeLoopB ? 0.18 : 0.08; why.push('чистый луп интро B'); }
      } else if (keyCompat < 0.45) {
        if (spec.id === 'dry-phrase-cut') { score += 0.36; why.push('смена тональности на границе фразы'); }
        if (spec.id === 'pickup-answer-cut') { score += 0.35; why.push('затакт B звучит отдельно'); }
        if (spec.id === 'cross-filter-x-swap') { score += 0.25; why.push('конфликт тональностей → встречный фильтр'); }
        if (spec.id === 'club-beatmatch-blend') { score += 0.24; why.push('конфликт тональностей → чистый bass swap'); }
        if (spec.id === 'submerge-emerge') { score += 0.23; why.push('конфликт тональностей → подводный LPF'); }
        if (spec.id === 'club-echo-drop') { score += 0.22; why.push('конфликт тональностей → echo-out'); }
        if (spec.id === 'slam-on-the-one') { score += 0.21; why.push('конфликт тональностей → чистый слэм'); }
        if (spec.id === 'beat-gate-vocal-first') score += 0.16;
        if (spec.id === 'beat-gate-beat-first') score += 0.16;
        if (spec.id === 'filter-stutter-drop') { score += 0.14; }
        if (spec.id === 'club-loop-roll') { score += 0.12; }
      } else {
        if (spec.id === 'club-beatmatch-blend') score += 0.29;
        if (spec.id === 'eq-ghost-blend') score += 0.28;
        if (spec.id === 'cross-filter-x-swap') score += 0.26;
        if (spec.id === 'submerge-emerge') score += 0.24;
        if (spec.id === 'sidechain-pump-blend') score += 0.22;
        if (spec.id === 'club-echo-drop') score += 0.21;
        if (spec.id === 'slam-on-the-one') score += 0.20;
        if (spec.id === 'beat-gate-vocal-first') score += 0.21;
        if (spec.id === 'beat-gate-beat-first') score += 0.21;
        if (spec.id === 'loop-b-intro-lock') score += hasSafeLoopB ? 0.16 : 0.08;
      }
    } else {
      // Incompatible BPM or relaxed beat grid: prioritize clean pro club/open-format staples; keep novelty shockers as spice
      if (bpmRatio >= 0.5 && bpmRatio <= 0.88) {
        if (spec.id === 'club-slowing-echo') { score += 0.35; why.push('сброс темпа вниз → замедляющееся эхо'); }
        if (spec.id === 'club-echo-drop') { score += 0.29; why.push('сброс темпа вниз → чистый echo-out'); }
        if (spec.id === 'submerge-emerge') { score += 0.26; why.push('сброс темпа вниз → подводный фильтр'); }
        if (spec.id === 'space-reverb-wash') { score += 0.26; why.push('сброс темпа вниз → заморозка реверба'); }
        if (spec.id === 'slam-on-the-one') { score += 0.25; why.push('сброс темпа вниз → слэм в сильную долю'); }
        if (spec.id === 'club-vinyl-brake') score += 0.18;
      }
      if (gb.bpm > ga.bpm) {
        if (spec.id === 'slam-on-the-one') { score += 0.30; why.push('разгон темпа вверх → чистый слэм'); }
        if (spec.id === 'club-echo-drop') { score += 0.18; why.push('разгон темпа вверх → echo-out'); }
        if (spec.id === 'riser-tension-hijack') { score += 0.29; why.push('разгон темпа вверх → райзер-дроп'); }
        if (spec.id === 'submerge-emerge') score += 0.27;
        if (spec.id === 'space-reverb-wash') score += 0.27;
        if (spec.id === 'filter-stutter-drop') score += 0.20;
        if (spec.id === 'beat-gate-cut') score += 0.22;
        if (spec.id === 'fakeout-drop-swap') score += hasDropB ? 0.23 : 0.16;
        if (spec.id === 'club-loop-roll') score += 0.14;
      }
      if (spec.id === 'slam-on-the-one' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88) && !(gb.bpm > ga.bpm)) score += 0.26;
      if (spec.id === 'club-echo-drop' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88) && !(gb.bpm > ga.bpm)) { score += 0.26; why.push('смена темпа через ping-pong эхо'); }
      if (spec.id === 'last-beat-dub') { score += 0.24; why.push('короткий посыл при смене темпа'); }
      if (spec.id === 'submerge-emerge' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88) && !(gb.bpm > ga.bpm)) score += 0.24;
      if (spec.id === 'space-reverb-wash' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88) && !(gb.bpm > ga.bpm)) score += 0.23;
      if (spec.id === 'club-vinyl-brake' && !(bpmRatio >= 0.5 && bpmRatio <= 0.88)) { score += 0.15; }
      if (spec.id === 'beat-gate-cut' && !(gb.bpm > ga.bpm)) { score += 0.14; }
      if (spec.id === 'filter-stutter-drop' && !(gb.bpm > ga.bpm)) { score += bpmRatio >= 0.5 && bpmRatio <= 0.88 ? 0.10 : 0.15; }
      if (spec.id === 'club-loop-roll' && !(gb.bpm > ga.bpm)) { score += 0.11; }
    }

    if (energyDelta >= 1.5) {
      if (spec.id === 'slam-on-the-one') score += 0.19;
      if (spec.id === 'riser-tension-hijack') { score += 0.18; why.push('подъём энергии через райзер'); }
      if (spec.id === 'club-echo-drop') score += 0.16;
      if (spec.id === 'teaser-stabs') score += 0.15;
      if (spec.id === 'filter-stutter-drop') score += 0.12;
      if (spec.id === 'fakeout-drop-swap') score += 0.11;
      if (spec.id === 'club-loop-roll') score += 0.08;
    } else if (energyDelta <= -1.5) {
      if (spec.id === 'submerge-emerge') { score += 0.22; why.push('спад энергии → подводное погружение'); }
      if (spec.id === 'space-reverb-wash') { score += 0.22; why.push('спад энергии → атмосферный шлейф'); }
      if (spec.id === 'club-slowing-echo') score += 0.19;
      if (spec.id === 'club-vinyl-brake') score += 0.14;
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
