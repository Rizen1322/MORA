import { describe, expect, it } from 'vitest';
import { analyzePcm } from '../src/mir/analyzePcm.ts';
import {
  detectStrongSections,
  pickStrongBEntry,
  recommendedExitWindow,
} from '../src/mir/strong-section.ts';
import { ANALYZER_VERSION, CURVE_RATE, type BeatGrid, type TrackAnalysis } from '../src/types.ts';

function makeBeatGrid(duration: number, bpm = 120, offset = 0): BeatGrid {
  const period = 60 / bpm;
  const beats: number[] = [];
  const downbeats: number[] = [];
  for (let i = 0; ; i++) {
    const t = Math.round((offset + i * period) * 10000) / 10000;
    if (t > duration) break;
    beats.push(t);
    if (i % 4 === 0) downbeats.push(t);
  }
  return {
    bpm,
    confidence: 0.9,
    period,
    stable: true,
    jitterMs: 1.5,
    beats,
    downbeats,
    downbeatConfidence: 0.9,
    downbeatPhase: 0,
    alternatives: [{ bpm, score: 1 }],
  };
}

interface SegmentSpec {
  from: number;
  to: number;
  rmsDb: number;
  lowDb: number;
}

function makeCachedAnalysis(opts: {
  duration: number;
  audibleStart?: number;
  audibleEnd?: number;
  bodyRmsDb?: number;
  beat?: BeatGrid | null;
  segments: SegmentSpec[];
  outroStart?: number;
  structure?: TrackAnalysis['structure'];
  sections?: TrackAnalysis['sections'];
}): TrackAnalysis {
  const rate = CURVE_RATE;
  const n = Math.ceil(opts.duration * rate);
  const rmsDb = new Array<number>(n).fill(-90);
  const lowDb = new Array<number>(n).fill(-90);
  const midDb = new Array<number>(n).fill(-90);
  const highDb = new Array<number>(n).fill(-90);
  const midDensity = new Array<number>(n).fill(0.2);

  for (const seg of opts.segments) {
    const i0 = Math.max(0, Math.floor(seg.from * rate));
    const i1 = Math.min(n, Math.ceil(seg.to * rate));
    for (let i = i0; i < i1; i++) {
      rmsDb[i] = seg.rmsDb;
      lowDb[i] = seg.lowDb;
      midDb[i] = seg.rmsDb - 3;
      highDb[i] = seg.rmsDb - 8;
    }
  }

  const audibleStart = opts.audibleStart ?? 0;
  const audibleEnd = opts.audibleEnd ?? opts.duration;
  const outroStart = opts.outroStart ?? audibleEnd - 12;

  return {
    version: ANALYZER_VERSION,
    duration: opts.duration,
    audibleStart,
    audibleEnd,
    loudness: { integratedLufs: -10, truePeakDb: -0.5, samplePeakDb: -0.6 },
    beat: opts.beat === undefined ? makeBeatGrid(opts.duration, 120, 0) : opts.beat,
    rhythmStrength: 0.85,
    key: { tonic: 9, mode: 'minor', name: 'A minor', camelot: '8A', confidence: 0.8 },
    phrases: [],
    phraseConfidence: 0.7,
    sectionBoundaries: opts.sections ? opts.sections.slice(1).map((s) => s.start) : [],
    sections: opts.sections,
    structure: opts.structure,
    intro: { start: audibleStart, end: audibleStart },
    outro: { start: outroStart, end: audibleEnd },
    bodyRmsDb: opts.bodyRmsDb ?? -10,
    curves: {
      rate,
      rmsDb,
      lowDb,
      midDb,
      highDb,
      midDensity,
    },
    peaks: new Array<number>(n).fill(0.5),
    cues: { entry: [], exit: [] },
    features: {
      energy: 0.75,
      brightness: 0.5,
      rhythmStrength: 0.85,
      onsetRate: 0.6,
      bassWeight: 0.6,
      midDensity: 0.4,
      dynamics: 0.4,
      acousticness: 0.1,
    },
    warnings: [],
    elapsedMs: 10,
  };
}

describe('strong-section detection and entry/exit selection', () => {
  it('skips a bassless loud intro and enters at the real drum+bass onset (~13.7s)', () => {
    const beat = makeBeatGrid(160, 120, 1.7); // downbeats: 1.7, 3.7, ..., 11.7, 13.7, ...
    const an = makeCachedAnalysis({
      duration: 160,
      audibleStart: 2.0,
      audibleEnd: 158.0,
      bodyRmsDb: -10,
      beat,
      segments: [
        { from: 2.0, to: 13.7, rmsDb: -10.5, lowDb: -30 }, // loud mid/synth, no kick/sub
        { from: 13.7, to: 148.0, rmsDb: -9.5, lowDb: -11 }, // full drum+bass body
        { from: 148.0, to: 158.0, rmsDb: -22, lowDb: -29 },
      ],
      outroStart: 148.0,
    });

    const summary = detectStrongSections(an);
    expect(summary.isFullFromStart).toBe(false);
    expect(summary.firstFullBeatAt).toBeCloseTo(13.7, 1);
    expect(summary.firstStrongAt).toBeCloseTo(13.7, 1);

    const pick = pickStrongBEntry(an, beat, 32, 30);
    expect(pick).not.toBeNull();
    expect(pick!.entry).toBeCloseTo(13.7, 1);
    expect(pick!.firstDownbeat).toBeCloseTo(13.7, 1);
    expect(pick!.pickup).toBe(0);
    expect(pick!.strongAt).toBeCloseTo(13.7, 1);
  });

  it('never skips past a full-energy start (firstFullBeatAt <= 2s -> entry = audibleStart)', () => {
    const beat = makeBeatGrid(180, 120, 0.5); // downbeats: 0.5, 2.5, 4.5, ...
    const an = makeCachedAnalysis({
      duration: 180,
      audibleStart: 0,
      audibleEnd: 180,
      bodyRmsDb: -9.5,
      beat,
      segments: [
        { from: 0, to: 30.5, rmsDb: -10.0, lowDb: -11.5 },
        { from: 30.5, to: 62.5, rmsDb: -8.5, lowDb: -10.0 },
        { from: 62.5, to: 168.0, rmsDb: -9.8, lowDb: -11.2 },
        { from: 168.0, to: 180.0, rmsDb: -21, lowDb: -28 },
      ],
      structure: {
        method: 'ssm-repeat-1',
        repetitionCoverage: 0.5,
        groups: [
          {
            id: 0,
            occurrences: [
              { start: 30.5, end: 62.5 },
              { start: 110.5, end: 142.5 },
            ],
            similarity: 0.85,
            relDb: 1.0,
            chorusLikelihood: 0.8,
          },
        ],
        likelyChorus: { group: 0, confidence: 0.75, tags: ['repeats-2x'] },
        segments: [
          {
            start: 0,
            end: 30.5,
            group: -1,
            occurrence: -1,
            repeatSimilarity: 0,
            chorusLikelihood: 0,
            rmsDb: -10,
            relDb: -0.5,
            slopeDb: 0,
            novelty: 0,
            endClosure: 0.7,
          },
          {
            start: 30.5,
            end: 62.5,
            group: 0,
            occurrence: 0,
            repeatSimilarity: 0.85,
            chorusLikelihood: 0.8,
            rmsDb: -8.5,
            relDb: 1.0,
            slopeDb: 0,
            novelty: 0.8,
            endClosure: 0.9,
          },
        ],
      },
      outroStart: 168,
    });

    const summary = detectStrongSections(an);
    expect(summary.firstFullBeatAt).toBeLessThanOrEqual(2);
    expect(summary.isFullFromStart).toBe(true);

    const pick = pickStrongBEntry(an, beat, 32, 45);
    expect(pick).not.toBeNull();
    expect(pick!.entry).toBe(0);
    expect(pick!.firstDownbeat).toBeCloseTo(0.5, 2);
    expect(pick!.pickup).toBeCloseTo(0.5, 2);
  });

  it('picks an early 12s hook rather than jumping across a 28s breakdown to a 34s second drop', () => {
    const beat = makeBeatGrid(180, 120, 0);
    const an = makeCachedAnalysis({
      duration: 180,
      audibleStart: 0,
      audibleEnd: 180,
      bodyRmsDb: -9,
      beat,
      segments: [
        { from: 0, to: 12, rmsDb: -22, lowDb: -32 },
        { from: 12, to: 28, rmsDb: -8.5, lowDb: -10.5 }, // early hook
        { from: 28, to: 34, rmsDb: -20, lowDb: -30 }, // breakdown
        { from: 34, to: 66, rmsDb: -8.0, lowDb: -10.0 }, // second drop / chorus
        { from: 66, to: 164, rmsDb: -9.5, lowDb: -11.0 },
        { from: 164, to: 180, rmsDb: -23, lowDb: -32 },
      ],
      structure: {
        method: 'ssm-repeat-1',
        repetitionCoverage: 0.45,
        groups: [
          {
            id: 0,
            occurrences: [
              { start: 34, end: 66 },
              { start: 98, end: 130 },
            ],
            similarity: 0.88,
            relDb: 1.0,
            chorusLikelihood: 0.82,
          },
        ],
        likelyChorus: { group: 0, confidence: 0.78, tags: ['repeats-2x'] },
        segments: [
          {
            start: 0,
            end: 12,
            group: -1,
            occurrence: -1,
            repeatSimilarity: 0,
            chorusLikelihood: 0,
            rmsDb: -22,
            relDb: -13,
            slopeDb: 0,
            novelty: 0,
            endClosure: 0.7,
          },
          {
            start: 12,
            end: 28,
            group: -1,
            occurrence: -1,
            repeatSimilarity: 0,
            chorusLikelihood: 0,
            rmsDb: -8.5,
            relDb: 0.5,
            slopeDb: 0,
            novelty: 0.7,
            endClosure: 0.8,
          },
          {
            start: 28,
            end: 34,
            group: -1,
            occurrence: -1,
            repeatSimilarity: 0,
            chorusLikelihood: 0,
            rmsDb: -20,
            relDb: -11,
            slopeDb: 0,
            novelty: 0.5,
            endClosure: 0.6,
          },
          {
            start: 34,
            end: 66,
            group: 0,
            occurrence: 0,
            repeatSimilarity: 0.88,
            chorusLikelihood: 0.82,
            rmsDb: -8.0,
            relDb: 1.0,
            slopeDb: 0,
            novelty: 0.85,
            endClosure: 0.9,
          },
        ],
      },
      outroStart: 164,
    });

    const summary = detectStrongSections(an);
    expect(summary.firstFullBeatAt).toBeCloseTo(12, 1);
    expect(summary.firstStrongAt).toBeCloseTo(12, 1);
    expect(summary.sections.some((s) => Math.abs(s.start - 12) <= 0.5)).toBe(true);

    const pick = pickStrongBEntry(an, beat, 32, 48);
    expect(pick).not.toBeNull();
    expect(pick!.entry).toBeCloseTo(12, 1);
    expect(pick!.firstDownbeat).toBeCloseTo(12, 1);
    expect(pick!.entry).toBeLessThan(20);
  });

  it('keeps full-to-the-end 96s/140s/220s tracks exiting late (>= 70s on 96s) despite early outroStart', () => {
    for (const dur of [96, 140, 220]) {
      const an = makeCachedAnalysis({
        duration: dur,
        audibleStart: 0,
        audibleEnd: dur,
        bodyRmsDb: -10,
        segments: [
          { from: 0, to: dur - 2, rmsDb: -9.5, lowDb: -11 },
          { from: dur - 2, to: dur, rmsDb: -18, lowDb: -25 },
        ],
        // Deliberately early outroStart (~58%) to ensure window never exits at 53-68%
        outroStart: dur * 0.58,
      });

      const summary = detectStrongSections(an);
      expect(summary.activeEnd).toBeCloseTo(dur - 2, 0);

      const win = recommendedExitWindow(an, 12, 6);
      expect(win.earliest).toBeGreaterThanOrEqual((dur - 2) * 0.74 - 0.001);
      if (dur === 96) {
        expect(win.earliest).toBeGreaterThanOrEqual(70);
      }
      expect(win.ideal).toBeGreaterThanOrEqual(win.earliest);
      expect(win.ideal).toBeLessThanOrEqual(win.latest);
      expect(win.latest).toBeCloseTo(dur - 6.05, 2);
    }

    // Short/edge track guards keep latest >= earliest
    const shortAn = makeCachedAnalysis({
      duration: 20,
      audibleStart: 0,
      audibleEnd: 20,
      segments: [{ from: 0, to: 20, rmsDb: -10, lowDb: -11 }],
      outroStart: 16,
    });
    const shortWin = recommendedExitWindow(shortAn, 5, 5);
    expect(shortWin.latest).toBeGreaterThanOrEqual(shortWin.earliest);
    expect(shortWin.ideal).toBeGreaterThanOrEqual(shortWin.earliest);
    expect(shortWin.ideal).toBeLessThanOrEqual(shortWin.latest);

    const tightAn = makeCachedAnalysis({
      duration: 12,
      audibleStart: 0,
      audibleEnd: 12,
      segments: [{ from: 0, to: 12, rmsDb: -10, lowDb: -11 }],
      outroStart: 10,
    });
    const tightWin = recommendedExitWindow(tightAn, 6, 5);
    expect(tightWin.latest).toBeGreaterThanOrEqual(tightWin.earliest);
    expect(tightWin.ideal).toBeGreaterThanOrEqual(tightWin.earliest);
    expect(tightWin.ideal).toBeLessThanOrEqual(tightWin.latest);
  });

  it('anchors activeEnd and recommendedExitWindow before a 35s -30 dB fadeout outro (145..180s)', () => {
    const an = makeCachedAnalysis({
      duration: 180,
      audibleStart: 0,
      audibleEnd: 180,
      bodyRmsDb: -10,
      segments: [
        { from: 0, to: 145, rmsDb: -9.5, lowDb: -11 },
        { from: 145, to: 180, rmsDb: -30, lowDb: -38 },
      ],
      outroStart: 145,
    });

    const summary = detectStrongSections(an);
    expect(summary.activeEnd).toBeGreaterThanOrEqual(144.5);
    expect(summary.activeEnd).toBeLessThanOrEqual(145.5);

    const win = recommendedExitWindow(an, 12, 6);
    expect(win.earliest).toBeLessThanOrEqual(win.ideal);
    expect(win.ideal).toBeLessThanOrEqual(win.latest);
    expect(win.ideal).toBeCloseTo(141, 0);
    expect(win.latest).toBeLessThanOrEqual(149);
    expect(win.latest).toBeLessThan(150);

    // Gradual fadeout starting at 145s whose 6s mean drops > 6 dB below body snaps activeEnd to 145s
    const fadeAn = makeCachedAnalysis({
      duration: 180,
      audibleStart: 0,
      audibleEnd: 180,
      bodyRmsDb: -10,
      segments: [
        { from: 0, to: 145, rmsDb: -9.5, lowDb: -11 },
        { from: 145, to: 147, rmsDb: -14.5, lowDb: -18 },
        { from: 147, to: 180, rmsDb: -30, lowDb: -38 },
      ],
      outroStart: 145,
    });
    const fadeSummary = detectStrongSections(fadeAn);
    expect(fadeSummary.activeEnd).toBeCloseTo(145, 1);
    const fadeWin = recommendedExitWindow(fadeAn, 12, 6);
    expect(fadeWin.latest).toBeLessThan(150);
  });

  it('handles loop-based tracks without likelyChorus and tightens intro.end on PCM bassless intros', () => {
    // 1) Cached loop-based track with no structure.likelyChorus
    const loopAn = makeCachedAnalysis({
      duration: 120,
      audibleStart: 0,
      audibleEnd: 120,
      bodyRmsDb: -10,
      segments: [
        { from: 0, to: 8, rmsDb: -24, lowDb: -32 },
        { from: 8, to: 112, rmsDb: -9.5, lowDb: -11 },
        { from: 112, to: 120, rmsDb: -23, lowDb: -30 },
      ],
      outroStart: 112,
    });
    const loopSummary = detectStrongSections(loopAn);
    expect(loopSummary.sections.length).toBeGreaterThanOrEqual(1);
    expect(loopSummary.sections[0].start).toBeCloseTo(8, 1);
    expect(loopSummary.sections[0].isChorus).toBe(false);

    // 2) Full PCM analysis with a loud bassless synth intro (0..12s) and drum+bass drop at 12s
    const sr = 44100;
    const dur = 40;
    const L = new Float32Array(sr * dur);
    const R = new Float32Array(sr * dur);
    for (let i = 0; i < L.length; i++) {
      const t = i / sr;
      // Mid synth throughout 0..40s
      let v = 0.16 * Math.sin(2 * Math.PI * 440 * t) + 0.08 * Math.sin(2 * Math.PI * 660 * t);
      if (t >= 12) {
        // Kick + sub enter at 12s (120 BPM)
        const beatPos = (t - 12) % 0.5;
        v += 0.55 * Math.exp(-beatPos * 22) * Math.sin(2 * Math.PI * 55 * beatPos);
        v += 0.25 * Math.sin(2 * Math.PI * 55 * t);
      }
      L[i] = v;
      R[i] = v;
    }
    const analyzed = analyzePcm(L, R);
    expect(analyzed.intro.end).toBeGreaterThanOrEqual(11.0);
    expect(analyzed.intro.end).toBeLessThanOrEqual(13.0);
  });

  it('picks early halftime kick+808 grooves (sparse even bars) while still skipping isolated 1-bar intro tags', () => {
    // Halftime groove: 2.0s bars (downbeats 0, 2, 4, ...), quiet until 12s,
    // then full odd bars (12..14, 16..18, 20..22) alternating with sparse even bars (14..16, 18..20).
    const beatHalf = makeBeatGrid(150, 120, 0);
    const halfSegs: { from: number; to: number; rmsDb: number; lowDb: number }[] = [
      { from: 0, to: 12, rmsDb: -22, lowDb: -34 },
      { from: 12, to: 14, rmsDb: -9, lowDb: -11 },
      { from: 14, to: 16, rmsDb: -15, lowDb: -21 },
      { from: 16, to: 18, rmsDb: -9, lowDb: -11 },
      { from: 18, to: 20, rmsDb: -15, lowDb: -21 },
      { from: 20, to: 32, rmsDb: -9, lowDb: -11 },
      { from: 32, to: 140, rmsDb: -8, lowDb: -10 },
      { from: 140, to: 150, rmsDb: -24, lowDb: -32 },
    ];
    const halfAn = makeCachedAnalysis({ duration: 150, audibleStart: 0, audibleEnd: 150, bodyRmsDb: -10, beat: beatHalf, segments: halfSegs });
    const halfPick = pickStrongBEntry(halfAn, beatHalf, 16, 45);
    expect(halfPick).not.toBeNull();
    expect(halfPick!.entry).toBeCloseTo(12, 1);

    // Isolated 1-bar tag at 10..12s followed by two quiet bars (12..16s -> drops at 32s): must skip tag and pick ~32s.
    const tagSegs: { from: number; to: number; rmsDb: number; lowDb: number }[] = [
      { from: 0, to: 10, rmsDb: -24, lowDb: -36 },
      { from: 10, to: 12, rmsDb: -11, lowDb: -13 },
      { from: 12, to: 32, rmsDb: -20, lowDb: -32 },
      { from: 32, to: 140, rmsDb: -9, lowDb: -10 },
      { from: 140, to: 150, rmsDb: -24, lowDb: -32 },
    ];
    const tagAn = makeCachedAnalysis({ duration: 150, audibleStart: 0, audibleEnd: 150, bodyRmsDb: -10, beat: beatHalf, segments: tagSegs });
    const tagPick = pickStrongBEntry(tagAn, beatHalf, 16, 45);
    expect(tagPick).not.toBeNull();
    expect(tagPick!.entry).toBeCloseTo(32, 1);
  });

  it('caps bEntry skip at <= 34s and <= 24% on long bassless intros', () => {
    const beat104 = makeBeatGrid(104, 120, 0);
    const shortIntroAn = makeCachedAnalysis({
      duration: 104,
      audibleStart: 0,
      audibleEnd: 104,
      bodyRmsDb: -10,
      beat: beat104,
      segments: [
        { from: 0, to: 44, rmsDb: -16, lowDb: -30 },
        { from: 44, to: 100, rmsDb: -9, lowDb: -10 },
        { from: 100, to: 104, rmsDb: -22, lowDb: -30 },
      ],
    });
    const shortPick = pickStrongBEntry(shortIntroAn, beat104, 16, 75);
    expect(shortPick).not.toBeNull();
    expect(shortPick!.entry).toBeLessThanOrEqual(28);

    const beat220 = makeBeatGrid(220, 120, 0);
    const longIntroAn = makeCachedAnalysis({
      duration: 220,
      audibleStart: 0,
      audibleEnd: 220,
      bodyRmsDb: -10,
      beat: beat220,
      segments: [
        { from: 0, to: 46, rmsDb: -16, lowDb: -30 },
        { from: 46, to: 210, rmsDb: -9, lowDb: -10 },
        { from: 210, to: 220, rmsDb: -22, lowDb: -30 },
      ],
    });
    const longPick = pickStrongBEntry(longIntroAn, beat220, 16, 75);
    expect(longPick).not.toBeNull();
    expect(longPick!.entry).toBeLessThanOrEqual(34);
  });
});
