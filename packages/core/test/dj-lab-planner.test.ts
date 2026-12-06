import { describe, expect, it } from 'vitest';
import { planToArmed, renderTransitionOffline } from '../src/engine/arm.ts';
import { LoopPcmSource } from '../src/engine/loop.ts';
import { analyzePcm } from '../src/mir/analyzePcm.ts';
import { extractDjFeatures } from '../src/mir/dj-features.ts';
import {
  DJ_LAB_STYLES,
  chooseDjLabTransition,
  findBDrop,
  planDjLabTransition,
  type DjLabStyleId,
  type DjLabTrack,
} from '../src/plan/dj-lab.ts';
import { synthesize, type SynthSpec } from '../src/synth/synth.ts';
import {
  ANALYZER_VERSION,
  CURVE_RATE,
  DEFAULT_AUTOMIX_SETTINGS,
  type BeatGrid,
  type TrackAnalysis,
  type TransitionPlan,
} from '../src/types.ts';
import { peakAbs, rms } from './helpers.ts';
import { creativeTrack } from './creative-fixtures.ts';

const SR = 44100;

interface SynthDjFixture {
  track: DjLabTrack;
  pcm: { L: Float32Array; R: Float32Array; sampleRate: number };
}

const fixtureCache = new Map<string, SynthDjFixture>();

function makeDjFixture(id: string, spec: SynthSpec, opts?: { introBreakdownDrop?: boolean }): SynthDjFixture {
  const key = JSON.stringify({ id, spec, opts });
  const hit = fixtureCache.get(key);
  if (hit) return hit;

  const syn = synthesize({ ...spec, clean: true, sampleRate: SR });
  const L = Float32Array.from(syn.L);
  const R = Float32Array.from(syn.R);

  // Optionally carve a 4-bar breakdown before bar 8 so MIR 2.0 detects a clear drop at bar 8 (~15s)
  if (opts?.introBreakdownDrop && syn.downbeats.length > 10) {
    const bdStart = Math.round(syn.downbeats[4] * SR);
    const dropAt = Math.round(syn.downbeats[8] * SR);
    for (let i = bdStart; i < dropAt && i < L.length; i++) {
      const u = (i - bdStart) / Math.max(1, dropAt - bdStart);
      const duck = 0.12 + 0.1 * (1 - u);
      L[i] *= duck;
      R[i] *= duck;
    }
    const postEnd = Math.min(L.length, Math.round(syn.downbeats[12] * SR));
    for (let i = dropAt; i < postEnd; i++) {
      L[i] = Math.max(-0.92, Math.min(0.92, L[i] * 1.25));
      R[i] = Math.max(-0.92, Math.min(0.92, R[i] * 1.25));
    }
  }

  const analysis = analyzePcm(L, R);
  const dj = extractDjFeatures({ L, R, sampleRate: SR }, analysis);
  const track: DjLabTrack = {
    id,
    duration: L.length / SR,
    mixingAllowed: true,
    analysis,
    dj,
  };
  const out = { track, pcm: { L, R, sampleRate: SR } };
  fixtureCache.set(key, out);
  return out;
}

function assertValidPlan(plan: TransitionPlan, fxA: SynthDjFixture, fxB: SynthDjFixture): void {
  expect(plan.duration).toBeGreaterThan(0);
  expect(plan.duration).toBeLessThanOrEqual(DEFAULT_AUTOMIX_SETTINGS.maxBlendSeconds);
  expect(plan.aExit).toBeGreaterThanOrEqual(fxA.track.analysis!.audibleStart);
  expect(plan.bEntry).toBeGreaterThanOrEqual(fxB.track.analysis!.audibleStart);
  expect(plan.swapAt).toBeGreaterThanOrEqual(0);
  expect(plan.swapAt).toBeLessThanOrEqual(plan.duration);
  expect(plan.voiceEcho).toBeUndefined();
  expect(plan.vocalA).toBeUndefined();
  expect(plan.vocalB).toBeUndefined();
  if (plan.djDsp?.clubCrossoverHz !== undefined) {
    expect(plan.djDsp.clubCrossoverHz).toBe(250);
  }
  const bGain = plan.automation.find((l) => l.deck === 'B' && l.lane === 'gain');
  if (bGain) {
    expect(bGain.points[0][0]).toBe(0);
    expect(bGain.points[0][1]).toBe(0);
  }

  for (const lane of plan.automation) {
    expect(lane.lane).not.toBe('voiceEcho');
    const end = plan.duration - (lane.deck === 'B' ? plan.bDelay ?? 0 : 0);
    expect(lane.points.length).toBeGreaterThanOrEqual(2);
    expect(lane.points[0][0]).toBe(0);
    expect(lane.points.at(-1)![0]).toBeCloseTo(end, 2);
    for (let i = 0; i < lane.points.length; i++) {
      const [t, v] = lane.points[i];
      expect(Number.isFinite(t) && Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(lane.lane === 'filter' ? -1 : 0);
      expect(v).toBeLessThanOrEqual(1);
      if (i > 0) expect(t).toBeGreaterThan(lane.points[i - 1][0]);
    }
  }

  for (const sr of [44100, 48000]) {
    const armed = planToArmed(plan, sr, 'A', 'B');
    if (armed.loopA) {
      const src = new LoopPcmSource({ totalFrames: Math.ceil(fxA.track.duration * sr), read: () => true }, sr);
      expect(src.setLoop(armed.loopA)).toBe(true);
    }
    if (armed.loopB) {
      const src = new LoopPcmSource({ totalFrames: Math.ceil(fxB.track.duration * sr), read: () => true }, sr);
      expect(src.setLoop(armed.loopB)).toBe(true);
    }
    if (armed.tapeStopA) {
      const src = new LoopPcmSource({ totalFrames: Math.ceil(fxA.track.duration * sr), read: () => true }, sr);
      expect(src.setTapeStop(armed.tapeStopA)).toBe(true);
    }
    if (armed.backspinA) {
      const src = new LoopPcmSource({ totalFrames: Math.ceil(fxA.track.duration * sr), read: () => true }, sr);
      expect(src.setBackspin(armed.backspinA)).toBe(true);
    }
  }
}

describe('DJ Lab Planner', () => {
  it('defines 26 unique styles', () => {
    expect(DJ_LAB_STYLES).toHaveLength(26);
    expect(DJ_LAB_STYLES.filter((s) => s.category === 'upgraded')).toHaveLength(5);
    expect(DJ_LAB_STYLES.filter((s) => s.category === 'new')).toHaveLength(21);
    expect(new Set(DJ_LAB_STYLES.map((s) => s.id)).size).toBe(DJ_LAB_STYLES.length);
  });

  const houseA = () =>
    makeDjFixture('house-a', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 101, introBars: 8, outroBars: 8 });
  const houseB = () =>
    makeDjFixture('house-b', { style: 'house', bpm: 126, tonic: 0, mode: 'minor', bars: 32, seed: 102, introBars: 8, outroBars: 8 }, { introBreakdownDrop: true });
  const technoB = () =>
    makeDjFixture('techno-b', { style: 'techno', bpm: 128, tonic: 7, mode: 'minor', bars: 32, seed: 103, introBars: 8, outroBars: 8 }, { introBreakdownDrop: true });
  const hiphop90 = () =>
    makeDjFixture('hiphop-90', { style: 'hiphop', bpm: 90, tonic: 5, mode: 'minor', bars: 32, seed: 106, introBars: 4, outroBars: 4 });
  const hiphopB = () =>
    makeDjFixture('hiphop-b', { style: 'hiphop', bpm: 92, tonic: 5, mode: 'minor', bars: 32, seed: 104, introBars: 4, outroBars: 4 });
  const pop105 = () =>
    makeDjFixture('pop-105', { style: 'house', bpm: 105, tonic: 0, mode: 'minor', bars: 32, seed: 107, introBars: 4, outroBars: 4 });
  const house118 = () =>
    makeDjFixture('house-118', { style: 'house', bpm: 118, tonic: 7, mode: 'minor', bars: 32, seed: 108, introBars: 4, outroBars: 4 });
  const dnbB = () =>
    makeDjFixture('dnb-b', { style: 'dnb', bpm: 170, tonic: 2, mode: 'minor', bars: 36, seed: 105, introBars: 4, outroBars: 4 }, { introBreakdownDrop: true });
  const dnb176 = () =>
    makeDjFixture('dnb-176', { style: 'dnb', bpm: 176, tonic: 5, mode: 'minor', bars: 36, seed: 109, introBars: 4, outroBars: 4 });

  const stylePairs: { style: DjLabStyleId; getA: () => SynthDjFixture; getB: () => SynthDjFixture }[] = [
    { style: 'club-beatmatch-blend', getA: houseA, getB: houseB },
    { style: 'club-loop-roll', getA: houseA, getB: houseB },
    { style: 'club-echo-drop', getA: houseA, getB: dnbB },
    { style: 'club-slowing-echo', getA: houseA, getB: hiphopB },
    { style: 'club-vinyl-brake', getA: houseA, getB: hiphopB },
    { style: 'fakeout-drop-swap', getA: houseA, getB: dnbB },
    { style: 'loop-b-intro-lock', getA: houseA, getB: houseB },
    { style: 'space-reverb-wash', getA: houseA, getB: hiphopB },
    { style: 'cross-filter-x-swap', getA: houseA, getB: technoB },
    { style: 'beat-gate-cut', getA: houseA, getB: dnbB },
    { style: 'beat-gate-vocal-first', getA: houseA, getB: technoB },
    { style: 'beat-gate-beat-first', getA: houseA, getB: technoB },
    { style: 'sidechain-pump-blend', getA: houseA, getB: technoB },
    { style: 'double-drop', getA: houseA, getB: houseB },
    { style: 'teaser-stabs', getA: houseA, getB: houseB },
    { style: 'slam-on-the-one', getA: houseA, getB: dnbB },
    { style: 'submerge-emerge', getA: houseA, getB: hiphopB },
    { style: 'eq-ghost-blend', getA: houseA, getB: technoB },
    { style: 'half-double-gearshift', getA: hiphop90, getB: dnb176 },
    { style: 'filter-stutter-drop', getA: houseA, getB: dnbB },
    { style: 'tempo-ladder-ride', getA: pop105, getB: house118 },
    { style: 'riser-tension-hijack', getA: houseA, getB: dnbB },
    { style: 'phrase-bass-relay', getA: houseA, getB: houseB },
    { style: 'last-beat-dub', getA: houseA, getB: hiphopB },
  ];

  for (const { style, getA, getB } of stylePairs) {
    it(`${style}: builds valid armed plan and renders cleanly offline`, () => {
      const fxA = getA();
      const fxB = getB();
      const plan = planDjLabTransition(fxA.track, fxB.track, DEFAULT_AUTOMIX_SETTINGS, style);
      expect(plan).not.toBeNull();
      if (!plan) return;

      assertValidPlan(plan, fxA, fxB);
      expect((plan.debug.djLab as { style: string }).style).toBe(style);

      const res = renderTransitionOffline(fxA.pcm, fxB.pcm, plan, 4, 4);
      expect(res.transitionStartFrame).toBeGreaterThanOrEqual(0);
      expect(res.metrics.underruns).toBe(0);
      expect(res.events.some((e) => e.type === 'transitionEnd' && !e.forced)).toBe(true);
      expect(res.events.some((e) => e.type === 'transitionAborted' || e.type === 'fallback')).toBe(false);
      expect(res.L.every(Number.isFinite)).toBe(true);
      expect(res.R.every(Number.isFinite)).toBe(true);
      expect(peakAbs(res.L, res.R)).toBeLessThan(1.0);
      expect(rms(res.L)).toBeGreaterThan(0.05);
    });
  }

  it('produces exact beat-synced vinyl brake, multi-step 4*L loop roll, and audible frozen space reverb tail', () => {
    const fxA = houseA();
    const fxB = hiphopB();
    const beatA = fxA.track.analysis!.beat!.period;

    const brakePlan = planDjLabTransition(fxA.track, fxB.track, DEFAULT_AUTOMIX_SETTINGS, 'club-vinyl-brake')!;
    expect(brakePlan?.tapeStopA).toBeDefined();
    const brakeBeats = (brakePlan.tapeStopA!.end - brakePlan.tapeStopA!.start) / beatA;
    expect(Math.abs(brakeBeats - Math.round(brakeBeats))).toBeLessThan(0.08);

    const rollPlan = planDjLabTransition(fxA.track, houseB().track, DEFAULT_AUTOMIX_SETTINGS, 'club-loop-roll')!;
    expect(rollPlan?.loopA?.roll?.length).toBeGreaterThanOrEqual(3);
    const L = rollPlan.loopA!.end - rollPlan.loopA!.start;
    expect(L).toBeCloseTo(2 * beatA, 6);
    for (const sr of [44100, 48000]) {
      const armedRoll = planToArmed(rollPlan, sr, 'a', 'b').loopA!;
      expect(Math.abs(armedRoll.end - armedRoll.start - L * sr)).toBeLessThan(9);
      expect(armedRoll.until - armedRoll.start).toBe(4 * (armedRoll.end - armedRoll.start));
    }
    expect(rollPlan.loopA!.until - rollPlan.loopA!.start).toBeCloseTo(4 * L, 3);

    const washPlan = planDjLabTransition(fxA.track, fxB.track, DEFAULT_AUTOMIX_SETTINGS, 'space-reverb-wash')!;
    expect(washPlan?.reverb?.freezeAt).toBe(washPlan.swapAt);
    const washGain = washPlan.automation.find((l) => l.deck === 'A' && l.lane === 'gain')!;
    expect(washGain.points.find(([t, v]) => t > 0 && v === 0)?.[0]).toBe(washPlan.swapAt);
    const washRes = renderTransitionOffline(fxA.pcm, fxB.pcm, washPlan, 4, 4);
    const dryWash = renderTransitionOffline(fxA.pcm, fxB.pcm, {
      ...washPlan,
      reverb: undefined,
      automation: washPlan.automation.filter((lane) => lane.lane !== 'reverb'),
    }, 4, 4);
    const freezeOutFrame = washRes.transitionStartFrame + Math.round(washPlan.reverb!.freezeAt! * SR);
    const wetStart = freezeOutFrame + 100, wetEnd = freezeOutFrame + Math.round(SR * 0.25);
    const wetTail = washRes.L.slice(wetStart, wetEnd).map((sample, i) => sample - dryWash.L[wetStart + i]);
    const dryPreRms = rms(washRes.L, washRes.transitionStartFrame, washRes.transitionStartFrame + SR);
    expect(20 * Math.log10(rms(wetTail) / dryPreRms)).toBeGreaterThan(-24);
    expect(20 * Math.log10(rms(washRes.L, wetStart, wetEnd) / dryPreRms)).toBeGreaterThan(-15);
  });

  it('matches a 130 → 70 loop by doubling the incoming grid, then eases back to 70', () => {
    const a = creativeTrack('roll-130', 130);
    const b = creativeTrack('roll-70', 70);
    const plan = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'club-loop-roll')!;
    expect(plan.loopA?.roll).toHaveLength(4);
    expect(plan.tempoB[0][1] * 2 * 70).toBeCloseTo(130, 1);
    expect(plan.tempoB.at(-1)?.[1]).toBe(1);
    expect(planDjLabTransition(a, creativeTrack('roll-100', 100), DEFAULT_AUTOMIX_SETTINGS, 'club-loop-roll')).toBeNull();
  });

  it('rejects a same-BPM intro loop when its local harmony conflicts with A', () => {
    const a = creativeTrack('major', 124);
    const b = creativeTrack('minor', 124);
    a.analysis!.local!.camelot.fill('8B');
    b.analysis!.local!.camelot.fill('8A');
    for (const track of [a, b]) track.analysis!.local!.keyConfidence.fill(0.9);
    const relative = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'loop-b-intro-lock');
    expect(relative?.debug.djLab).toMatchObject({ percussionFirst: true });
    b.analysis!.local!.camelot.fill('3A');
    expect(planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'loop-b-intro-lock')).toBeNull();
  });

  it('prevents premature <75% exits on standard (160s) and short (100s) tracks, and starts B gain at zero', () => {
    const mkAnalysisTrack = (id: string, duration: number, bpm: number, earlyOutroAt: number): DjLabTrack => {
      const period = 60 / bpm;
      const beats: number[] = [];
      const downbeats: number[] = [];
      for (let i = 0; ; i++) {
        const t = Math.round(i * period * 10000) / 10000;
        if (t > duration) break;
        beats.push(t);
        if (i % 4 === 0) downbeats.push(t);
      }
      const beat: BeatGrid = {
        bpm,
        confidence: 0.92,
        period,
        stable: true,
        jitterMs: 2.5,
        beats,
        downbeats,
        downbeatConfidence: 0.9,
        downbeatPhase: 0,
        alternatives: [{ bpm, score: 1 }],
      };
      const rate = CURVE_RATE;
      const n = Math.ceil(duration * rate);
      const rmsDb = new Array<number>(n).fill(-9.5);
      const lowDb = new Array<number>(n).fill(-11.0);
      const midDb = new Array<number>(n).fill(-12.5);
      const highDb = new Array<number>(n).fill(-17.5);
      const midDensity = new Array<number>(n).fill(0.25);
      for (let i = Math.floor(earlyOutroAt * rate); i < Math.min(n, Math.ceil((earlyOutroAt + 4) * rate)); i++) {
        rmsDb[i] = -14.5;
        lowDb[i] = -18.0;
      }
      const analysis: TrackAnalysis = {
        version: ANALYZER_VERSION,
        duration,
        audibleStart: 0,
        audibleEnd: duration,
        loudness: { integratedLufs: -10, truePeakDb: -0.5, samplePeakDb: -0.6 },
        beat,
        rhythmStrength: 0.85,
        key: { tonic: 0, mode: 'minor', name: 'C minor', camelot: '5A', confidence: 0.85 },
        phrases: downbeats.filter((_, i) => i % 4 === 0),
        phraseConfidence: 0.8,
        sectionBoundaries: [earlyOutroAt],
        intro: { start: 0, end: 0 },
        outro: { start: earlyOutroAt, end: duration },
        bodyRmsDb: -9.5,
        curves: { rate, rmsDb, lowDb, midDb, highDb, midDensity },
        peaks: new Array<number>(n).fill(0.5),
        cues: { entry: [], exit: [] },
        features: {
          energy: 0.78,
          brightness: 0.5,
          rhythmStrength: 0.85,
          onsetRate: 0.6,
          bassWeight: 0.65,
          midDensity: 0.25,
          dynamics: 0.4,
          acousticness: 0.1,
        },
        warnings: [],
        elapsedMs: 10,
      };
      return { id, duration, mixingAllowed: true, analysis };
    };

    const shortA = mkAnalysisTrack('short-100', 100, 124, 58);
    const stdA = mkAnalysisTrack('std-160', 160, 124, 92);
    const cleanB = mkAnalysisTrack('clean-b', 160, 124, 148);

    for (const trackA of [shortA, stdA]) {
      for (const style of ['slam-on-the-one', 'club-echo-drop', 'riser-tension-hijack'] as const) {
        const plan = planDjLabTransition(trackA, cleanB, DEFAULT_AUTOMIX_SETTINGS, style)!;
        expect(plan).not.toBeNull();
        expect(plan.aExit + plan.swapAt).toBeGreaterThanOrEqual(trackA.duration * 0.75);
        expect(plan.aExit).toBeGreaterThanOrEqual(trackA.duration * 0.70);
      }
      const autoPlan = chooseDjLabTransition(trackA, cleanB, DEFAULT_AUTOMIX_SETTINGS, [])!;
      expect(autoPlan).not.toBeNull();
      expect(autoPlan.aExit + autoPlan.swapAt).toBeGreaterThanOrEqual(trackA.duration * 0.75);
    }

    for (const { style, getA, getB } of stylePairs) {
      const plan = planDjLabTransition(getA().track, getB().track, DEFAULT_AUTOMIX_SETTINGS, style)!;
      expect(plan).not.toBeNull();
      const bGain = plan.automation.find((l) => l.deck === 'B' && l.lane === 'gain');
      if (bGain) {
        expect(bGain.points[0]).toEqual([0, 0]);
      }
    }
  });

  it('findBDrop prefers an early 12s hook over a later 34s post-breakdown drop', () => {
    const duration = 180;
    const bpm = 120;
    const period = 60 / bpm;
    const beats: number[] = [];
    const downbeats: number[] = [];
    for (let i = 0; ; i++) {
      const t = Math.round(i * period * 10000) / 10000;
      if (t > duration) break;
      beats.push(t);
      if (i % 4 === 0) downbeats.push(t);
    }
    const beat: BeatGrid = {
      bpm,
      confidence: 0.92,
      period,
      stable: true,
      jitterMs: 2,
      beats,
      downbeats,
      downbeatConfidence: 0.9,
      downbeatPhase: 0,
      alternatives: [{ bpm, score: 1 }],
    };
    const rate = CURVE_RATE;
    const n = Math.ceil(duration * rate);
    const rmsDb = new Array<number>(n).fill(-9.5);
    const lowDb = new Array<number>(n).fill(-11.0);
    const midDb = new Array<number>(n).fill(-12.5);
    const highDb = new Array<number>(n).fill(-17.5);
    const midDensity = new Array<number>(n).fill(0.25);

    const paint = (from: number, to: number, r: number, l: number) => {
      for (let i = Math.floor(from * rate); i < Math.min(n, Math.ceil(to * rate)); i++) {
        rmsDb[i] = r;
        lowDb[i] = l;
      }
    };
    paint(0, 12, -22, -32);
    paint(12, 28, -8.5, -10.5);
    paint(28, 34, -21, -31);
    paint(34, 66, -7.8, -9.8);

    const an: TrackAnalysis = {
      version: ANALYZER_VERSION,
      duration,
      audibleStart: 0,
      audibleEnd: duration,
      loudness: { integratedLufs: -10, truePeakDb: -0.5, samplePeakDb: -0.6 },
      beat,
      rhythmStrength: 0.85,
      key: { tonic: 0, mode: 'minor', name: 'C minor', camelot: '5A', confidence: 0.85 },
      phrases: downbeats.filter((_, i) => i % 4 === 0),
      phraseConfidence: 0.8,
      sectionBoundaries: [12, 28, 34, 66],
      intro: { start: 0, end: 12 },
      outro: { start: 164, end: 180 },
      bodyRmsDb: -9,
      curves: { rate, rmsDb, lowDb, midDb, highDb, midDensity },
      peaks: new Array<number>(n).fill(0.5),
      cues: { entry: [], exit: [] },
      features: {
        energy: 0.8,
        brightness: 0.5,
        rhythmStrength: 0.85,
        onsetRate: 0.6,
        bassWeight: 0.65,
        midDensity: 0.25,
        dynamics: 0.4,
        acousticness: 0.1,
      },
      warnings: [],
      elapsedMs: 10,
    };

    const trackNoDj: DjLabTrack = { id: 'early-hook-nodj', duration, mixingAllowed: true, analysis: an };
    const dropFallback = findBDrop(trackNoDj, an, beat, 48);
    expect(dropFallback).not.toBeNull();
    expect(dropFallback!.time).toBeCloseTo(12, 1);

    const trackWithDj: DjLabTrack = {
      ...trackNoDj,
      id: 'early-hook-dj',
      dj: {
        rate: 10,
        centerMidRatio: [],
        syllableMod: [],
        vocalLikelihood: [],
        subDb: [],
        kickDb: [],
        centroidHz: [],
        tension: [],
        drops: [
          { time: 12.06, impactDb: 7.5, subRiseDb: 12, confidence: 0.72 },
          { time: 34, impactDb: 11.0, subRiseDb: 16, confidence: 0.90 },
        ],
        buildups: [],
        drumIntros: [],
        drumOutros: [],
        fills: [],
        swingRatio: 0.5,
        barChroma: [],
        safeLoops: [],
      },
    };
    const dropDj = findBDrop(trackWithDj, an, beat, 48);
    expect(dropDj).not.toBeNull();
    expect(dropDj!.time).toBeCloseTo(12, 1);
  });

  it('holds filter chops on subdivisions and slows the echo without moving the dry downbeat', () => {
    const fxA = houseA();
    const fxB = dnbB();
    const fxHip = hiphopB();

    const stutterPlan = planDjLabTransition(fxA.track, fxB.track, DEFAULT_AUTOMIX_SETTINGS, 'filter-stutter-drop')!;
    expect(stutterPlan).not.toBeNull();
    const aFilter = stutterPlan.automation.find((l) => l.deck === 'A' && l.lane === 'filter')!;
    const halfBeat = 0.5 * fxA.track.analysis!.beat!.period;
    const interior = aFilter.points.filter(([t]) => t > 0 && t < stutterPlan.swapAt - 0.05);
    expect(interior.length).toBeGreaterThanOrEqual(4);
    for (const [t] of interior) {
      const edge = Math.round(t / halfBeat) * halfBeat;
      const dist = Math.min(Math.abs(t - edge), Math.abs(t - edge + 0.015));
      expect(dist).toBeLessThan(0.002);
    }
    expect(interior.some(([, depth]) => depth <= -0.68)).toBe(true);
    expect(stutterPlan.echo).toBeDefined();
    expect(stutterPlan.reverb).toBeDefined();
    expect(aFilter.points[1][0]).toBeGreaterThan(stutterPlan.swapAt - 8 * halfBeat);
    const stutterGain = stutterPlan.automation.find((l) => l.deck === 'A' && l.lane === 'gain')!;
    expect(stutterGain.points.filter(([, gain]) => gain === 0.18).length).toBeGreaterThanOrEqual(4);
    expect(stutterGain.points.find(([, gain]) => gain === 0)?.[0]).toBe(stutterPlan.swapAt);

    const slowPlan = planDjLabTransition(fxA.track, fxHip.track, DEFAULT_AUTOMIX_SETTINGS, 'club-slowing-echo')!;
    expect(slowPlan).not.toBeNull();
    expect(slowPlan.echo?.delayPoints?.length).toBeGreaterThanOrEqual(4);
    expect(slowPlan.echo!.delayPoints!.at(-1)![1]).toBeGreaterThan(slowPlan.echo!.delayPoints![0][1]);
    expect(slowPlan.tempoA).toBeUndefined();
    expect(slowPlan.reverb).toBeDefined();

    // Forced club-slowing-echo works even when B is faster than A and delays start slowing at swapAt.
    const forcedSlow = chooseDjLabTransition(fxHip.track, fxA.track, DEFAULT_AUTOMIX_SETTINGS, [], 'club-slowing-echo')!;
    expect(forcedSlow).not.toBeNull();
    expect((forcedSlow.debug.djLab as { style?: string }).style).toBe('club-slowing-echo');
    const dp = forcedSlow.echo!.delayPoints!;
    expect(dp[0][1]).toBeCloseTo(dp.find(([t]) => t === forcedSlow.swapAt)![1], 3);
    expect(dp.at(-1)![1]).toBeGreaterThan(dp[0][1] * 1.4);

    // Echo drop does not trigger pre-cut flam repeats when B is faster than A.
    const fastB = creativeTrack('echo-fast-b', 128);
    const slowA = creativeTrack('echo-slow-a', 95);
    const fastEcho = planDjLabTransition(slowA, fastB, DEFAULT_AUTOMIX_SETTINGS, 'club-echo-drop')!;
    const fastSend = fastEcho.automation.find((l) => l.lane === 'echo')!;
    const sendStart = fastSend.points.find(([, v]) => v > 0)![0];
    expect(sendStart).toBeGreaterThanOrEqual(fastEcho.swapAt - fastEcho.echo!.delay - 0.05);

    // Beat Gate overhaul and staggered vocal/beat variations.
    const gateCut = planDjLabTransition(fxA.track, fxB.track, DEFAULT_AUTOMIX_SETTINGS, 'beat-gate-cut')!;
    expect(gateCut.djDsp?.gaterA?.duty).toBeLessThanOrEqual(0.45);
    expect(gateCut.djDsp?.gaterA?.autoPan).toBeGreaterThan(0.3);
    const gateCutLane = gateCut.automation.find((l) => l.deck === 'A' && l.lane === 'gate')!;
    expect(gateCutLane.points.some(([, v]) => v >= 0.9)).toBe(true);

    const vocalFirst = planDjLabTransition(houseA().track, technoB().track, DEFAULT_AUTOMIX_SETTINGS, 'beat-gate-vocal-first')!;
    const vfMidA = vocalFirst.automation.find((l) => l.deck === 'A' && l.lane === 'mid')!;
    const vfMidB = vocalFirst.automation.find((l) => l.deck === 'B' && l.lane === 'mid')!;
    const vfLowA = vocalFirst.automation.find((l) => l.deck === 'A' && l.lane === 'low')!;
    const vfLowB = vocalFirst.automation.find((l) => l.deck === 'B' && l.lane === 'low')!;
    expect(vfMidA.points.some(([t, v]) => t < vocalFirst.swapAt && v <= 0.15)).toBe(true);
    expect(vfMidB.points.some(([t, v]) => t < vocalFirst.swapAt && v === 1)).toBe(true);
    expect(vfLowA.points.find(([t]) => t === vocalFirst.swapAt)?.[1]).toBe(0);
    expect(vfLowB.points.find(([t]) => t === vocalFirst.swapAt)?.[1]).toBe(1);

    const beatFirst = planDjLabTransition(houseA().track, technoB().track, DEFAULT_AUTOMIX_SETTINGS, 'beat-gate-beat-first')!;
    const bfLowA = beatFirst.automation.find((l) => l.deck === 'A' && l.lane === 'low')!;
    const bfLowB = beatFirst.automation.find((l) => l.deck === 'B' && l.lane === 'low')!;
    const bfMidB = beatFirst.automation.find((l) => l.deck === 'B' && l.lane === 'mid')!;
    const bfGateA = beatFirst.automation.find((l) => l.deck === 'A' && l.lane === 'gate')!;
    expect(bfLowA.points.some(([t, v]) => t < beatFirst.swapAt && v === 0)).toBe(true);
    expect(bfLowB.points.some(([t, v]) => t < beatFirst.swapAt && v === 1)).toBe(true);
    expect(bfMidB.points.find(([t]) => t === beatFirst.swapAt)?.[1]).toBeLessThanOrEqual(0.2);
    expect(bfMidB.points.at(-1)?.[1]).toBe(1);
    expect(bfGateA.points.find(([t]) => t === beatFirst.swapAt)?.[1]).toBeGreaterThanOrEqual(0.9);
  });

  it('opens the echo under a filtered B, retaining more repeats than the short dub throw', () => {
    const a = creativeTrack('echo-a', 124);
    const b = creativeTrack('echo-b', 90);
    const echo = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'club-echo-drop')!;
    const dub = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'last-beat-dub')!;
    const bFilter = echo.automation.find((l) => l.deck === 'B' && l.lane === 'filter')!;
    const bGain = echo.automation.find((l) => l.deck === 'B' && l.lane === 'gain')!;
    const dubFilter = dub.automation.find((l) => l.deck === 'B' && l.lane === 'filter')!;
    const dubGain = dub.automation.find((l) => l.deck === 'B' && l.lane === 'gain')!;
    expect(bFilter.points[0][1]).toBeLessThan(dubFilter.points[0][1]);
    expect(bFilter.points.find(([, v]) => v === 0)![0]).toBeGreaterThan(dubFilter.points.find(([, v]) => v === 0)![0]);
    const pickup = echo.swapAt - echo.bDelay!;
    expect(bGain.points.find(([, v]) => v === 1)![0]).toBeLessThanOrEqual(Math.max(pickup, 0.045 * b.analysis!.beat!.period) + 0.002);
    expect(bGain.points.find(([, v]) => v === 1)![0]).toBeLessThan(dubGain.points.find(([, v]) => v === 1)![0]);
    expect(echo.echo!.delay).toBeCloseTo(b.analysis!.beat!.period, 3);
    expect(echo.echo!.clearAt! - echo.swapAt + 0.001).toBeGreaterThanOrEqual(8 * echo.echo!.delay);
    expect(dub.echo!.delay).toBeCloseTo(a.analysis!.beat!.period * 2 / 3, 3);
    expect(dub.echo!.feedback).toBeLessThan(echo.echo!.feedback);
    expect(dub.echo!.clearAt! - dub.swapAt).toBeLessThan(echo.echo!.clearAt! - echo.swapAt);
  });

  it('aligns dry cuts to measured phrases and gives a short, audible pickup its own space', () => {
    const a = creativeTrack('phrase-a'), b = creativeTrack('phrase-b');
    const settings = { ...DEFAULT_AUTOMIX_SETTINGS, entryMode: 'preserve' as const };
    const plan = (id: 'dry-phrase-cut' | 'pickup-answer-cut') => planDjLabTransition(a, b, settings, id);
    const dry = plan('dry-phrase-cut')!;
    expect(a.analysis!.phrases).toContain(dry.aExit + dry.swapAt);
    expect(dry.automation.map(l => l.lane)).toEqual(['gain', 'gain']);
    expect(dry.bDelay).toBe(dry.swapAt);
    expect(plan('pickup-answer-cut')).toBeNull();
    b.analysis!.audibleStart = 1.5;
    const answer = plan('pickup-answer-cut')!;
    expect(answer.bEntry).toBe(1.5);
    expect(answer.bDelay! + 0.5).toBe(answer.swapAt);
    expect(answer.automation[0].points).toContainEqual([answer.bDelay, 0]);
    expect(answer.automation[1].points).toContainEqual([0.5, 1]);
    expect(plan('dry-phrase-cut')).toBeNull();
    for (const maxEntrySkipSeconds of [0, 0.49, 0.5]) {
      const smart = { ...DEFAULT_AUTOMIX_SETTINGS, maxEntrySkipSeconds };
      const cut = planDjLabTransition(a, b, smart, 'dry-phrase-cut');
      expect(cut?.bEntry ?? null).toBe(maxEntrySkipSeconds < 0.5 ? null : 2);
      expect(planDjLabTransition(a, b, smart, 'pickup-answer-cut')!.bEntry).toBe(b.analysis!.audibleStart);
    }
    b.analysis!.curves.rmsDb.fill(-55, 30, 40);
    expect(plan('pickup-answer-cut')).toBeNull();
    b.analysis!.audibleStart = 0;
    a.analysis!.phrases = [126];
    a.analysis!.audibleEnd = 127;
    expect(plan('dry-phrase-cut')).toBeNull();
    a.analysis!.phrases = [112, 126];
    const earlier = plan('dry-phrase-cut')!;
    expect(earlier.aExit + earlier.swapAt).toBe(112);
    expect(earlier.aExit + earlier.duration).toBeLessThanOrEqual(a.analysis!.audibleEnd);
  });

  it('catches the last beat at full echo send and limits a harmonically clashing freeze', () => {
    const a = creativeTrack('fx-a'), b = creativeTrack('fx-b');
    const echo = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'club-echo-drop')!;
    const send = echo.automation.find(l => l.lane === 'echo')!;
    expect(send.points).toContainEqual([echo.swapAt - 0.5, 0]);
    expect(send.points.find(([, v]) => v === 0.80)![0] - (echo.swapAt - 0.5)).toBeLessThan(0.015);
    expect(send.points).toContainEqual([echo.swapAt, 0]);
    expect(echo.automation.find(l => l.deck === 'A' && l.lane === 'gain')!.points).toContainEqual([echo.swapAt, 0]);
    a.analysis!.local!.keyConfidence.fill(0.9);
    b.analysis!.local!.keyConfidence.fill(0.9);
    a.analysis!.local!.camelot.fill('8A');
    b.analysis!.local!.camelot.fill('2A');
    const wash = () => planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'space-reverb-wash')!;
    const clash = wash();
    expect(clash.reverb!.clearAt).toBeCloseTo(clash.swapAt + 0.5, 3);
    b.analysis!.local!.camelot.fill('8A');
    expect(wash().reverb!.clearAt).toBe(wash().duration);
  });

  it('starts the first echo on the incoming downbeat when the two tempos differ', () => {
    for (const [bpmA, bpmB] of [[130, 70], [70, 130]]) {
      const a = creativeTrack(`echo-${bpmA}`, bpmA);
      const b = creativeTrack(`echo-${bpmB}`, bpmB);
      const plan = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'club-echo-drop')!;
      const send = plan.automation.find(({ lane }) => lane === 'echo')!.points;
      const firstSend = send.findIndex(([, value]) => value > 0);
      expect(send[firstSend - 1][0] + plan.echo!.delay).toBeCloseTo(plan.swapAt, 2);
      expect(send[firstSend][0] + plan.echo!.delay - plan.swapAt).toBeLessThan(0.016);
    }
  });

  it('renders the echo of the outgoing audio after the downbeat at 130 → 70 BPM', () => {
    const a = creativeTrack('echo-audio-a', 130);
    const b = creativeTrack('echo-audio-b', 70);
    const plan = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, 'club-echo-drop')!;
    const sampleRate = 12000;
    const outgoing = new Float32Array(Math.ceil(a.duration * sampleRate));
    const silent = new Float32Array(Math.ceil(b.duration * sampleRate));
    const captureAt = plan.aExit + plan.swapAt - plan.echo!.delay + 0.05;
    for (let i = 0; i < 0.1 * sampleRate; i++) {
      outgoing[Math.round(captureAt * sampleRate) + i] = 0.3 * Math.sin(2 * Math.PI * i * 500 / sampleRate);
    }
    const render = renderTransitionOffline({ L: outgoing, R: outgoing, sampleRate }, { L: silent, R: silent, sampleRate }, plan, 0.3, 0.3);
    expect(render.transitionStartFrame).toBeGreaterThanOrEqual(0);
    const handoff = render.transitionStartFrame + Math.round(plan.swapAt * sampleRate);
    expect(rms(render.L.subarray(handoff, handoff + Math.round(0.035 * sampleRate)))).toBeLessThan(0.005);
    expect(rms(render.L.subarray(handoff + Math.round(0.06 * sampleRate), handoff + Math.round(0.15 * sampleRate)))).toBeGreaterThan(0.025);
  });

  it('preserves a recorded pickup for slam and reaches full B gain on the downbeat', () => {
    const a = creativeTrack('slam-a', 124);
    const b = creativeTrack('slam-b', 120);
    b.analysis!.audibleStart = 0.2;
    const plan = planDjLabTransition(a, b, { ...DEFAULT_AUTOMIX_SETTINGS, entryMode: 'preserve' }, 'slam-on-the-one')!;
    expect(plan.bEntry).toBe(0.2);
    expect(plan.entrySelection?.arrivalTime).toBe(2);
    expect(plan.bDelay! + (2 - plan.bEntry)).toBeCloseTo(plan.swapAt, 3);
    const bGain = plan.automation.find((l) => l.deck === 'B' && l.lane === 'gain')!;
    expect(bGain.points.find(([, gain]) => gain === 1)?.[0]).toBe(1.8);
  });

  it('lets the incoming downbeat through gently even without a pickup', () => {
    const a = creativeTrack('soft-a'), b = creativeTrack('soft-b');
    for (const style of ['slam-on-the-one', 'club-echo-drop'] as const) {
      const plan = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, style)!;
      const gain = plan.automation.find(l => l.deck === 'B' && l.lane === 'gain')!;
      const filter = plan.automation.find(l => l.deck === 'B' && l.lane === 'filter')!;
      expect(gain.points[0]).toEqual([0, 0]);
      const attack = gain.points.find(([, value]) => value === 1)![0];
      if (style === 'club-echo-drop') expect(attack).toBeLessThan(0.035);
      else expect(attack).toBeGreaterThan(0.2);
      expect(filter.points[0][1]).toBeLessThan(0);
      expect(filter.points.at(-1)?.[1]).toBe(0);
    }
  });
});

describe('chooseDjLabTransition (context-aware DJ Director)', () => {
  it('applies genre allowlists to the incoming track without changing a manual style request', () => {
    const a = { ...creativeTrack('custom-a', 124), genre: 'rap' };
    const b = creativeTrack('custom-b', 90);
    const style = 'club-vinyl-brake';
    const settings = { ...DEFAULT_AUTOMIX_SETTINGS, djProfile: 'chaos' as const,
      disabledDjStyles: DJ_LAB_STYLES.filter(item => item.id !== style).map(item => item.id),
      djGenreRules: { [style]: ['breaks' as const] } };
    const choose = (genre?: string) => chooseDjLabTransition(a, { ...b, genre }, settings);
    expect(choose('rusrap')?.debug.djLab).toMatchObject({ style });
    expect(choose('house')).toBeNull();
    expect(choose('indie rock')).toBeNull();
    expect(choose()).toBeNull();
    expect(chooseDjLabTransition(a, { ...b, genre: 'house' }, settings, [], style)?.debug.djLab).toMatchObject({ style });
    expect(chooseDjLabTransition(a, { ...b, genre: 'hip hop' }, { ...settings, djGenreRules: { [style]: [] } })).toBeNull();
  });
  it('keeps vinyl braking out of automatic calm and continuous club pairs but permits it by request', () => {
    const a = creativeTrack('brake-a', 124), b = creativeTrack('brake-b', 90);
    const settings = { ...DEFAULT_AUTOMIX_SETTINGS, djProfile: 'chaos' as const,
      disabledDjStyles: DJ_LAB_STYLES.filter(style => style.id !== 'club-vinyl-brake').map(style => style.id) };
    expect(chooseDjLabTransition({ ...a, genre: 'ambient' }, { ...b, genre: 'jazz' }, settings)).toBeNull();
    expect(chooseDjLabTransition({ ...a, genre: 'house' }, { ...b, genre: 'techno' }, settings)).toBeNull();
    expect(chooseDjLabTransition({ ...a, genre: 'house' }, { ...b, genre: 'rap' }, settings)?.debug.djLab).toMatchObject({ style: 'club-vinyl-brake' });
    expect(chooseDjLabTransition({ ...a, genre: 'ambient' }, { ...b, genre: 'jazz' }, settings, [], 'club-vinyl-brake')?.debug.djLab).toMatchObject({ style: 'club-vinyl-brake' });
  });
  it('picks slowing echo for large downward tempo gap and respects cooldowns in history', () => {
    const house124 = makeDjFixture('dir-house', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 201 });
    const hiphop90 = makeDjFixture('dir-hiphop', { style: 'hiphop', bpm: 90, tonic: 5, mode: 'minor', bars: 32, seed: 202 });

    const p1 = chooseDjLabTransition(house124.track, hiphop90.track, DEFAULT_AUTOMIX_SETTINGS, []);
    expect(p1).not.toBeNull();
    const s1 = (p1!.debug.djLab as { style: DjLabStyleId }).style;
    expect(s1).toBe('club-slowing-echo');

    // Repeating with recent history must rotate away from the recently used style
    const p2 = chooseDjLabTransition(house124.track, hiphop90.track, DEFAULT_AUTOMIX_SETTINGS, [s1]);
    expect(p2).not.toBeNull();
    const s2 = (p2!.debug.djLab as { style: DjLabStyleId }).style;
    expect(s2).not.toBe(s1);
  });

  it('prefers short dry or filtered exchanges on clashing keys and avoids repeating shockers back-to-back', () => {
    const a = makeDjFixture('dir-clash-a', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 203 });
    const b = makeDjFixture('dir-clash-b', { style: 'techno', bpm: 125, tonic: 6, mode: 'minor', bars: 32, seed: 204 }); // tritone clash

    const p = chooseDjLabTransition(a.track, b.track, DEFAULT_AUTOMIX_SETTINGS, []);
    expect(p).not.toBeNull();
    const style = (p!.debug.djLab as { style: DjLabStyleId }).style;
    expect(['dry-phrase-cut', 'pickup-answer-cut', 'club-loop-roll', 'cross-filter-x-swap', 'club-beatmatch-blend']).toContain(style);

    // Chaining a 5-transition set avoids repeating any shocker within its cooldown window
    const shockers = new Set<DjLabStyleId>(['club-vinyl-brake', 'beat-gate-cut', 'double-drop']);
    const dnb = makeDjFixture('dir-dnb', { style: 'dnb', bpm: 172, tonic: 2, mode: 'minor', bars: 36, seed: 205 }, { introBreakdownDrop: true });
    const hiphop = makeDjFixture('dir-hh', { style: 'hiphop', bpm: 92, tonic: 7, mode: 'minor', bars: 32, seed: 206 });
    const house2 = makeDjFixture('dir-h2', { style: 'house', bpm: 126, tonic: 0, mode: 'minor', bars: 32, seed: 207 }, { introBreakdownDrop: true });
    const deckSeq = [a.track, dnb.track, hiphop.track, house2.track, b.track, a.track];
    const history: DjLabStyleId[] = [];
    for (let i = 0; i < deckSeq.length - 1; i++) {
      const plan = chooseDjLabTransition(deckSeq[i], deckSeq[i + 1], DEFAULT_AUTOMIX_SETTINGS, history);
      expect(plan).not.toBeNull();
      const chosen = (plan!.debug.djLab as { style: DjLabStyleId }).style;
      if (shockers.has(chosen)) {
        expect(history.slice(-5)).not.toContain(chosen);
      }
      history.push(chosen);
    }
    expect(new Set(history).size).toBeGreaterThanOrEqual(4);
  });

  it('handles iOS 48k/44.1k duration rounding, moderate downbeats, and avoids echo streaks across 10 stemless pairs', () => {
    const a = makeDjFixture('ios-a', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 301 });
    const b = makeDjFixture('ios-b', { style: 'hiphop', bpm: 92, tonic: 4, mode: 'minor', bars: 32, seed: 302 });
    const aDrifted = {
      ...a.track,
      dj: undefined,
      duration: a.track.analysis!.audibleEnd - 0.005,
      analysis: {
        ...a.track.analysis!,
        beat: { ...a.track.analysis!.beat!, confidence: 0.78, downbeatConfidence: 0.28 },
      },
    };
    const bNoDj = { ...b.track, dj: undefined };
    const driftedPlan = chooseDjLabTransition(aDrifted, bNoDj, DEFAULT_AUTOMIX_SETTINGS, []);
    expect(driftedPlan).not.toBeNull();

    const echoFamily = new Set<DjLabStyleId>(['club-echo-drop', 'club-slowing-echo', 'space-reverb-wash', 'last-beat-dub']);
    const pool = [
      makeDjFixture('m1', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 311 }).track,
      makeDjFixture('m2', { style: 'hiphop', bpm: 92, tonic: 5, mode: 'minor', bars: 32, seed: 312 }).track,
      makeDjFixture('m3', { style: 'techno', bpm: 130, tonic: 2, mode: 'minor', bars: 32, seed: 313 }).track,
      makeDjFixture('m4', { style: 'dnb', bpm: 174, tonic: 7, mode: 'minor', bars: 36, seed: 314 }).track,
      makeDjFixture('m5', { style: 'house', bpm: 122, tonic: 0, mode: 'minor', bars: 32, seed: 315 }).track,
      makeDjFixture('m6', { style: 'hiphop', bpm: 88, tonic: 9, mode: 'minor', bars: 32, seed: 316 }).track,
      makeDjFixture('m7', { style: 'techno', bpm: 126, tonic: 11, mode: 'minor', bars: 32, seed: 317 }).track,
      makeDjFixture('m8', { style: 'dnb', bpm: 170, tonic: 4, mode: 'minor', bars: 36, seed: 318 }).track,
      makeDjFixture('m9', { style: 'house', bpm: 128, tonic: 0, mode: 'minor', bars: 32, seed: 319 }).track,
      makeDjFixture('m10', { style: 'hiphop', bpm: 96, tonic: 6, mode: 'minor', bars: 32, seed: 320 }).track,
      makeDjFixture('m11', { style: 'techno', bpm: 125, tonic: 0, mode: 'minor', bars: 32, seed: 321 }).track,
    ].map((t) => ({ ...t, dj: undefined }));

    const history: DjLabStyleId[] = [];
    for (let i = 0; i < pool.length - 1; i++) {
      const plan = chooseDjLabTransition(pool[i], pool[i + 1], DEFAULT_AUTOMIX_SETTINGS, history.slice(-6));
      expect(plan).not.toBeNull();
      const chosen = (plan!.debug.djLab as { style: DjLabStyleId }).style;
      if (i > 0 && echoFamily.has(chosen)) {
        expect(echoFamily.has(history[i - 1])).toBe(false);
      }
      history.push(chosen);
    }
    expect(new Set(history).size).toBeGreaterThanOrEqual(5);
  });

  it('prevents loop domination and achieves broad variety across a 16-track mixed-BPM set', () => {
    const loopFamily = new Set<DjLabStyleId>(['club-loop-roll', 'fakeout-drop-swap', 'loop-b-intro-lock']);
    const echoFamily = new Set<DjLabStyleId>(['club-echo-drop', 'club-slowing-echo', 'space-reverb-wash', 'last-beat-dub']);
    const basePool = [
      makeDjFixture('house-a', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 101, introBars: 8, outroBars: 8 }).track,
      makeDjFixture('hiphop-90', { style: 'hiphop', bpm: 90, tonic: 5, mode: 'minor', bars: 32, seed: 106, introBars: 4, outroBars: 4 }).track,
      makeDjFixture('dnb-176', { style: 'dnb', bpm: 176, tonic: 5, mode: 'minor', bars: 36, seed: 109, introBars: 4, outroBars: 4 }).track,
      makeDjFixture('techno-b', { style: 'techno', bpm: 128, tonic: 7, mode: 'minor', bars: 32, seed: 103, introBars: 8, outroBars: 8 }, { introBreakdownDrop: true }).track,
      makeDjFixture('pop-105', { style: 'house', bpm: 105, tonic: 0, mode: 'minor', bars: 32, seed: 107, introBars: 4, outroBars: 4 }).track,
      makeDjFixture('house-118', { style: 'house', bpm: 118, tonic: 7, mode: 'minor', bars: 32, seed: 108, introBars: 4, outroBars: 4 }).track,
      makeDjFixture('hiphop-b', { style: 'hiphop', bpm: 92, tonic: 5, mode: 'minor', bars: 32, seed: 104, introBars: 4, outroBars: 4 }).track,
      makeDjFixture('house-b', { style: 'house', bpm: 126, tonic: 0, mode: 'minor', bars: 32, seed: 102, introBars: 8, outroBars: 8 }, { introBreakdownDrop: true }).track,
      makeDjFixture('dnb-b', { style: 'dnb', bpm: 170, tonic: 2, mode: 'minor', bars: 36, seed: 105, introBars: 4, outroBars: 4 }, { introBreakdownDrop: true }).track,
    ];
    const pool = Array.from({ length: 16 }, (_, idx) => ({
      ...basePool[idx % basePool.length],
      id: `mix-set-${idx}`,
    }));
    const history: DjLabStyleId[] = [];
    for (let i = 0; i < pool.length - 1; i++) {
      const plan = chooseDjLabTransition(pool[i], pool[i + 1], DEFAULT_AUTOMIX_SETTINGS, history.slice(-8));
      expect(plan).not.toBeNull();
      const chosen = (plan!.debug.djLab as { style: DjLabStyleId }).style;
      if (loopFamily.has(chosen)) {
        const recent = history.slice(-4);
        expect(recent.some((s) => loopFamily.has(s))).toBe(false);
      }
      if (i > 0 && echoFamily.has(chosen)) {
        expect(echoFamily.has(history[i - 1])).toBe(false);
      }
      history.push(chosen);
    }
    const loopCount = history.filter((s) => loopFamily.has(s)).length;
    expect(loopCount).toBeLessThanOrEqual(3);
    expect(new Set(history).size).toBeGreaterThanOrEqual(8);
  });

  it('locks slam-on-the-one and riser-tension-hijack exactly to A and B bar downbeats across slow, medium and fast BPMs', () => {
    const slow = makeDjFixture('db-slow', { style: 'hiphop', bpm: 90, tonic: 5, mode: 'minor', bars: 32, seed: 501 }).track;
    const med = makeDjFixture('db-med', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 502 }).track;
    const fast = makeDjFixture('db-fast', { style: 'dnb', bpm: 176, tonic: 2, mode: 'minor', bars: 36, seed: 503 }).track;
    const pairs: [DjLabTrack, DjLabTrack][] = [[slow, med], [med, fast], [fast, slow]];
    const nearestDist = (xs: number[], target: number) => Math.min(...xs.map((x) => Math.abs(x - target)));

    for (const [a, b] of pairs) {
      for (const style of ['slam-on-the-one', 'riser-tension-hijack'] as const) {
        const plan = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, style);
        expect(plan).not.toBeNull();
        const aHit = plan!.aExit + plan!.swapAt;
        const bHit = plan!.bEntry + Math.max(0, plan!.swapAt - (plan!.bDelay ?? 0));
        expect(nearestDist(a.analysis!.beat!.downbeats, aHit)).toBeLessThan(0.005);
        expect(nearestDist(b.analysis!.beat!.downbeats, bHit)).toBeLessThan(0.005);
      }
    }
  });

  it('routes unstable-grid tracks into diverse FX styles while blocking beat-locked/loop/slam tricks', () => {
    const relaxedOnly = new Set<DjLabStyleId>([
      'space-reverb-wash',
      'submerge-emerge',
      'club-echo-drop',
      'club-slowing-echo',
      'club-vinyl-brake',
      'beat-gate-cut',
      'filter-stutter-drop',
      'last-beat-dub',
    ]);
    const filterFamily = new Set<DjLabStyleId>(['cross-filter-x-swap', 'submerge-emerge', 'filter-stutter-drop']);
    const makeUnstable = (id: string, style: 'house' | 'hiphop' | 'techno' | 'dnb', bpm: number, seed: number, tonic: number): DjLabTrack => {
      const base = makeDjFixture(id, { style, bpm, tonic, mode: 'minor', bars: 32, seed }).track;
      return {
        ...base,
        dj: undefined,
        analysis: {
          ...base.analysis!,
          beat: { ...base.analysis!.beat!, stable: false, confidence: 0.72, jitterMs: 19, downbeatConfidence: 0.08 },
        },
      };
    };

    const pool = [
      makeUnstable('u1', 'hiphop', 100, 601, 0),
      makeUnstable('u2', 'house', 104, 602, 5),
      makeUnstable('u3', 'hiphop', 88, 603, 7),
      makeUnstable('u4', 'techno', 128, 604, 2),
      makeUnstable('u5', 'dnb', 165, 605, 9),
      makeUnstable('u6', 'house', 110, 606, 4),
      makeUnstable('u7', 'hiphop', 94, 607, 11),
      makeUnstable('u8', 'techno', 132, 608, 1),
      makeUnstable('u9', 'dnb', 172, 609, 6),
      makeUnstable('u10', 'hiphop', 102, 610, 3),
    ];

    expect(planDjLabTransition(pool[0], pool[1], DEFAULT_AUTOMIX_SETTINGS, 'club-beatmatch-blend')).toBeNull();
    expect(planDjLabTransition(pool[0], pool[1], DEFAULT_AUTOMIX_SETTINGS, 'club-loop-roll')).toBeNull();
    expect(planDjLabTransition(pool[0], pool[1], DEFAULT_AUTOMIX_SETTINGS, 'slam-on-the-one')).toBeNull();
    expect(planDjLabTransition(pool[0], pool[1], DEFAULT_AUTOMIX_SETTINGS, 'riser-tension-hijack')).toBeNull();

    const history: DjLabStyleId[] = [];
    for (let i = 0; i < pool.length - 1; i++) {
      const plan = chooseDjLabTransition(pool[i], pool[i + 1], DEFAULT_AUTOMIX_SETTINGS, history.slice(-6));
      expect(plan).not.toBeNull();
      const chosen = (plan!.debug.djLab as { style: DjLabStyleId }).style;
      expect(relaxedOnly.has(chosen)).toBe(true);
      if (i > 0 && filterFamily.has(chosen)) {
        expect(filterFamily.has(history[i - 1])).toBe(false);
      }
      history.push(chosen);
    }
    expect(new Set(history).size).toBeGreaterThanOrEqual(5);
  });

  it('unlocks high-confidence beatmatched styles on low-downbeat tracks while keeping downbeat-locked styles strict', () => {
    const aBase = makeDjFixture('ld-a', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 701 }, { introBreakdownDrop: true }).track;
    const bBase = makeDjFixture('ld-b', { style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 702 }, { introBreakdownDrop: true }).track;
    const aLowDb: DjLabTrack = {
      ...aBase,
      analysis: { ...aBase.analysis!, beat: { ...aBase.analysis!.beat!, stable: true, confidence: 1.0, jitterMs: 6, downbeatConfidence: 0.04 } },
    };
    const bLowDb: DjLabTrack = {
      ...bBase,
      analysis: { ...bBase.analysis!, beat: { ...bBase.analysis!.beat!, stable: true, confidence: 1.0, jitterMs: 6, downbeatConfidence: 0.04 } },
    };

    expect(chooseDjLabTransition(aLowDb, bLowDb, DEFAULT_AUTOMIX_SETTINGS, [])).not.toBeNull();
    expect(planDjLabTransition(aLowDb, bLowDb, DEFAULT_AUTOMIX_SETTINGS, 'club-beatmatch-blend')).not.toBeNull();
    expect(planDjLabTransition(aLowDb, bLowDb, DEFAULT_AUTOMIX_SETTINGS, 'slam-on-the-one')).toBeNull();
    expect(planDjLabTransition(aLowDb, bLowDb, DEFAULT_AUTOMIX_SETTINGS, 'riser-tension-hijack')).toBeNull();
    expect(planDjLabTransition(aLowDb, bLowDb, DEFAULT_AUTOMIX_SETTINGS, 'double-drop')).toBeNull();
  });

  it('prefers active-body RMS (>= bodyRmsDb - 6.5) over quiet -25 dB fadeout tails and keeps punch B entries dry', () => {
    const duration = 180;
    const bpm = 124;
    const period = 60 / bpm;
    const beats: number[] = [];
    const downbeats: number[] = [];
    for (let i = 0; ; i++) {
      const t = Math.round(i * period * 10000) / 10000;
      if (t > duration) break;
      beats.push(t);
      if (i % 4 === 0) downbeats.push(t);
    }
    const beat: BeatGrid = {
      bpm,
      confidence: 0.94,
      period,
      stable: true,
      jitterMs: 2.0,
      beats,
      downbeats,
      downbeatConfidence: 0.92,
      downbeatPhase: 0,
      alternatives: [{ bpm, score: 1 }],
    };
    const rate = CURVE_RATE;
    const n = Math.ceil(duration * rate);
    const rmsDb = new Array<number>(n).fill(-9.5);
    const lowDb = new Array<number>(n).fill(-11.0);
    const midDb = new Array<number>(n).fill(-12.5);
    const highDb = new Array<number>(n).fill(-17.5);
    const midDensity = new Array<number>(n).fill(0.25);

    const activeEndAt = 152;
    for (let i = Math.floor(activeEndAt * rate); i < n; i++) {
      rmsDb[i] = -26.0;
      lowDb[i] = -34.0;
    }

    const mkAn = (withTail: boolean): TrackAnalysis => ({
      version: ANALYZER_VERSION,
      duration,
      audibleStart: 0,
      audibleEnd: duration,
      loudness: { integratedLufs: -10, truePeakDb: -0.5, samplePeakDb: -0.6 },
      beat,
      rhythmStrength: 0.85,
      key: { tonic: 0, mode: 'minor', name: 'C minor', camelot: '5A', confidence: 0.85 },
      phrases: downbeats.filter((_, i) => i % 4 === 0),
      phraseConfidence: 0.85,
      sectionBoundaries: [activeEndAt],
      intro: { start: 0, end: 0 },
      outro: { start: withTail ? activeEndAt : 168, end: duration },
      bodyRmsDb: -9.5,
      curves: {
        rate,
        rmsDb: withTail ? rmsDb : new Array<number>(n).fill(-9.5),
        lowDb: withTail ? lowDb : new Array<number>(n).fill(-11.0),
        midDb,
        highDb,
        midDensity,
      },
      peaks: new Array<number>(n).fill(0.5),
      cues: { entry: [], exit: [] },
      features: {
        energy: 0.8,
        brightness: 0.5,
        rhythmStrength: 0.85,
        onsetRate: 0.6,
        bassWeight: 0.65,
        midDensity: 0.25,
        dynamics: 0.4,
        acousticness: 0.1,
      },
      warnings: [],
      elapsedMs: 10,
    });

    const trackA: DjLabTrack = { id: 'fadeout-a', duration, mixingAllowed: true, analysis: mkAn(true) };
    const trackB: DjLabTrack = { id: 'punch-b', duration, mixingAllowed: true, analysis: mkAn(false) };

    for (const style of ['club-echo-drop', 'slam-on-the-one', 'club-beatmatch-blend'] as const) {
      const plan = planDjLabTransition(trackA, trackB, DEFAULT_AUTOMIX_SETTINGS, style)!;
      expect(plan).not.toBeNull();
      const handoff = plan.aExit + plan.swapAt;
      // Must exit inside active body (before the -26 dB fadeout tail at 152s), never inside dead silence!
      expect(handoff).toBeLessThanOrEqual(activeEndAt + 0.5);
      const i0 = Math.max(0, Math.floor((handoff - 2 * period) * rate));
      const i1 = Math.min(n, Math.ceil(handoff * rate));
      const preMean = rmsDb.slice(i0, i1).reduce((s, v) => s + v, 0) / Math.max(1, i1 - i0);
      expect(preMean).toBeGreaterThanOrEqual(trackA.analysis!.bodyRmsDb - 6.5);
    }

    for (const punchStyle of ['club-echo-drop', 'slam-on-the-one', 'club-vinyl-brake'] as const) {
      const plan = planDjLabTransition(trackA, trackB, DEFAULT_AUTOMIX_SETTINGS, punchStyle)!;
      expect(plan).not.toBeNull();
      const incomingFilter = plan.automation.find((l) => l.deck === 'B' && l.lane === 'filter');
      expect(incomingFilter?.points[0][1]).toBeLessThan(0);
      expect(incomingFilter?.points.at(-1)?.[1]).toBe(0);
      expect(plan.automation.find((l) => l.deck === 'B' && l.lane === 'reverb')).toBeUndefined();
      const bLow = plan.automation.find((l) => l.deck === 'B' && l.lane === 'low');
      expect(bLow?.points[0] ?? [0, 1]).toEqual([0, 1]);
    }
  });

  it('never exits a 140-240s Track A with 50+ seconds remaining (including beatmatch and double-drop)', () => {
    const mkLong = (id: string, duration: number, seed: number): DjLabTrack => {
      const bpm = 124;
      const period = 60 / bpm;
      const beats: number[] = [];
      const downbeats: number[] = [];
      for (let i = 0; ; i++) {
        const t = Math.round(i * period * 10000) / 10000;
        if (t > duration) break;
        beats.push(t);
        if (i % 4 === 0) downbeats.push(t);
      }
      const beat: BeatGrid = {
        bpm,
        confidence: 0.94,
        period,
        stable: true,
        jitterMs: 1.5,
        beats,
        downbeats,
        downbeatConfidence: 0.92,
        downbeatPhase: 0,
        alternatives: [{ bpm, score: 1 }],
      };
      const rate = CURVE_RATE;
      const n = Math.ceil(duration * rate);
      const rmsDb = new Array<number>(n).fill(-9.5);
      const lowDb = new Array<number>(n).fill(-11.0);
      const midDb = new Array<number>(n).fill(-12.5);
      const highDb = new Array<number>(n).fill(-17.5);
      const midDensity = new Array<number>(n).fill(0.25);
      const analysis: TrackAnalysis = {
        version: ANALYZER_VERSION,
        duration,
        audibleStart: 0,
        audibleEnd: duration,
        loudness: { integratedLufs: -10, truePeakDb: -0.5, samplePeakDb: -0.6 },
        beat,
        rhythmStrength: 0.85,
        key: { tonic: 0, mode: 'minor', name: 'C minor', camelot: '5A', confidence: 0.85 },
        phrases: downbeats.filter((_, i) => i % 4 === 0),
        phraseConfidence: 0.85,
        sectionBoundaries: [],
        intro: { start: 0, end: 0 },
        outro: { start: duration - 12, end: duration },
        bodyRmsDb: -9.5,
        curves: { rate, rmsDb, lowDb, midDb, highDb, midDensity },
        peaks: new Array<number>(n).fill(0.5),
        cues: { entry: [], exit: [] },
        features: {
          energy: 0.8,
          brightness: 0.5,
          rhythmStrength: 0.85,
          onsetRate: 0.6,
          bassWeight: 0.65,
          midDensity: 0.25,
          dynamics: 0.4,
          acousticness: 0.1,
        },
        warnings: [],
        elapsedMs: seed % 10,
      };
      return {
        id,
        duration,
        mixingAllowed: true,
        analysis,
        dj: {
          rate: 10,
          centerMidRatio: [],
          syllableMod: [],
          vocalLikelihood: [],
          subDb: [],
          kickDb: [],
          centroidHz: [],
          tension: [],
          drops: [
            { time: downbeats[Math.min(downbeats.length - 1, 7)], impactDb: 9, subRiseDb: 12, confidence: 0.88 },
            { time: downbeats[Math.floor(downbeats.length * 0.52)], impactDb: 11, subRiseDb: 14, confidence: 0.95 },
            { time: downbeats[Math.floor(downbeats.length * 0.88)], impactDb: 8, subRiseDb: 10, confidence: 0.85 },
          ],
          buildups: [],
          drumIntros: [],
          drumOutros: [],
          fills: [],
          swingRatio: 0.5,
          barChroma: [],
          safeLoops: [],
        },
      };
    };

    const trackA150 = mkLong('long-a-150', 150, 1);
    const trackA240 = mkLong('long-a-240', 240, 2);
    const trackB = mkLong('long-b-180', 180, 3);

    for (const aTrack of [trackA150, trackA240]) {
      for (const style of ['club-beatmatch-blend', 'double-drop', 'club-echo-drop'] as const) {
        const plan = planDjLabTransition(aTrack, trackB, DEFAULT_AUTOMIX_SETTINGS, style)!;
        expect(plan).not.toBeNull();
        expect(aTrack.duration - plan.aExit).toBeLessThanOrEqual(38);
      }
    }
  });
});
