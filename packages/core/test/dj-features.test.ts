import { describe, expect, it } from 'vitest';
import { analyzePcm } from '../src/mir/analyzePcm.ts';
import { extractDjFeatures } from '../src/mir/dj-features.ts';
import { CURVE_RATE } from '../src/types.ts';

const SR = 44100;

function makeRng(seed = 12345): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function addKick(L: Float32Array, R: Float32Array, tSec: number, amp = 0.65, subAmp = 0.0): void {
  const start = Math.round(tSec * SR);
  const dur = Math.round(0.28 * SR);
  let phase = 0;
  for (let i = 0; i < dur; i++) {
    const idx = start + i;
    if (idx < 0 || idx >= L.length) continue;
    const t = i / SR;
    const freq = 48 + 110 * Math.exp(-t / 0.035);
    phase += (2 * Math.PI * freq) / SR;
    const env = Math.exp(-t / 0.09) * Math.min(1, t / 0.003);
    const s = amp * env * Math.sin(phase) + subAmp * Math.exp(-t / 0.25) * Math.sin(2 * Math.PI * 50 * t);
    L[idx] += s;
    R[idx] += s;
  }
}

function addNoiseBurst(
  L: Float32Array,
  R: Float32Array,
  tSec: number,
  durSec: number,
  amp: number,
  rng: () => number,
  highPass = true,
  pan = 0,
): void {
  const start = Math.round(tSec * SR);
  const dur = Math.round(durSec * SR);
  let prev = 0;
  const gL = amp * Math.sqrt(0.5 * (1 - pan));
  const gR = amp * Math.sqrt(0.5 * (1 + pan));
  for (let i = 0; i < dur; i++) {
    const idx = start + i;
    if (idx < 0 || idx >= L.length) continue;
    const t = i / SR;
    const raw = rng() * 2 - 1;
    const x = highPass ? raw - prev : raw;
    prev = raw;
    const env = Math.exp(-t / (durSec * 0.35)) * Math.min(1, t / 0.002);
    L[idx] += x * env * gL;
    R[idx] += x * env * gR;
  }
}

function addCenterVocalSim(L: Float32Array, R: Float32Array, t0: number, t1: number, amp = 0.35): void {
  const i0 = Math.max(0, Math.round(t0 * SR));
  const i1 = Math.min(L.length, Math.round(t1 * SR));
  for (let i = i0; i < i1; i++) {
    const t = i / SR;
    // 5 Hz syllabic envelope over formant-rich harmonics (260, 520, 1040, 1820, 2600 Hz)
    const mod = 0.15 + 0.85 * Math.pow(0.5 + 0.5 * Math.sin(2 * Math.PI * 5.2 * (t - t0)), 1.5);
    const tone =
      0.45 * Math.sin(2 * Math.PI * 260 * t) +
      0.75 * Math.sin(2 * Math.PI * 520 * t) +
      0.55 * Math.sin(2 * Math.PI * 1040 * t) +
      0.45 * Math.sin(2 * Math.PI * 1820 * t) +
      0.30 * Math.sin(2 * Math.PI * 2600 * t);
    const v = amp * mod * tone * 0.45;
    L[i] += v;
    R[i] += v;
  }
}

function addWidePad(L: Float32Array, R: Float32Array, t0: number, t1: number, freqs: number[], amp = 0.25): void {
  const i0 = Math.max(0, Math.round(t0 * SR));
  const i1 = Math.min(L.length, Math.round(t1 * SR));
  const fade = Math.round(0.05 * SR);
  for (let i = i0; i < i1; i++) {
    const t = i / SR;
    const env = Math.min(1, (i - i0 + 1) / fade, (i1 - i) / fade);
    let sL = 0;
    let sR = 0;
    for (let k = 0; k < freqs.length; k++) {
      const f = freqs[k];
      // Wide stereo spread via opposite-polarity detuned harmonics + 90-deg phase shift
      const pL = Math.sin(2 * Math.PI * (f - 0.8) * t + k * 0.7);
      const pR = Math.sin(2 * Math.PI * (f + 0.8) * t + k * 0.7 + Math.PI * 0.65);
      sL += pL;
      sR += pR;
    }
    const norm = (amp * env) / Math.max(1, freqs.length);
    L[i] += sL * norm;
    R[i] += sR * norm;
  }
}

function meanSlice(arr: number[], t0: number, t1: number): number {
  const a = Math.max(0, Math.floor(t0 * CURVE_RATE));
  const b = Math.min(arr.length, Math.ceil(t1 * CURVE_RATE));
  let s = 0;
  for (let i = a; i < b; i++) s += arr[i];
  return b > a ? s / (b - a) : 0;
}

describe('extractDjFeatures (MIR 2.0)', () => {
  it('distinguishes center-panned syllabic vocal tone from wide stereo chord pad + kick', () => {
    const dur = 24;
    const n = dur * SR;
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const rng = makeRng(101);

    // Beat grid across whole 24s at 120 BPM (0.5 s beats)
    for (let t = 0; t < dur; t += 0.5) {
      addKick(L, R, t, 0.45);
      addNoiseBurst(L, R, t + 0.25, 0.04, 0.12, rng, true);
    }
    // Segment 1 (1..11s): wide stereo chord pad + steady kick (no vocals)
    addWidePad(L, R, 0.5, 11.5, [261.63, 329.63, 392.0, 523.25], 0.35);

    // Segment 2 (12..23s): center-panned 5.2 Hz AM-modulated harmonic vocal proxy
    addCenterVocalSim(L, R, 12.0, 23.0, 0.45);

    const analysis = analyzePcm(L, R);
    const dj = extractDjFeatures({ L, R, sampleRate: SR }, analysis);

    expect(dj.rate).toBe(CURVE_RATE);
    expect(dj.centerMidRatio).toHaveLength(analysis.curves.rmsDb.length);
    expect(dj.syllableMod).toHaveLength(analysis.curves.rmsDb.length);
    expect(dj.vocalLikelihood).toHaveLength(analysis.curves.rmsDb.length);
    expect(dj.subDb).toHaveLength(analysis.curves.rmsDb.length);
    expect(dj.kickDb).toHaveLength(analysis.curves.rmsDb.length);
    expect(dj.centroidHz).toHaveLength(analysis.curves.rmsDb.length);
    expect(dj.tension).toHaveLength(analysis.curves.rmsDb.length);

    const padMid = meanSlice(dj.centerMidRatio, 2, 10);
    const vocMid = meanSlice(dj.centerMidRatio, 13, 21);
    const padSyl = meanSlice(dj.syllableMod, 2, 10);
    const vocSyl = meanSlice(dj.syllableMod, 13, 21);
    const padVocal = meanSlice(dj.vocalLikelihood, 2, 10);
    const vocVocal = meanSlice(dj.vocalLikelihood, 13, 21);

    expect(vocMid).toBeGreaterThan(padMid + 0.15);
    expect(vocSyl).toBeGreaterThan(padSyl + 0.35);
    expect(vocVocal).toBeGreaterThanOrEqual(0.5);
    expect(padVocal).toBeLessThan(0.25);
    expect(vocVocal).toBeGreaterThan(padVocal + 0.35);
  });

  it('handles mono tracks with centerMidRatio near 1.0', () => {
    const dur = 8;
    const mono = new Float32Array(dur * SR);
    for (let i = 0; i < mono.length; i++) {
      mono[i] = 0.25 * Math.sin((2 * Math.PI * 800 * i) / SR);
    }
    const analysis = analyzePcm(mono, mono);
    const dj = extractDjFeatures({ L: mono, R: mono, sampleRate: SR }, analysis);
    expect(meanSlice(dj.centerMidRatio, 1, 7)).toBeGreaterThan(0.98);
  });

  it('detects a bassless rising buildup followed by a 50 Hz sub-bass + kick drop within ±0.2 s', () => {
    // 120 BPM => 1 bar = 2.0 s.
    // Bars 0..3 (0..8s): light groove with kick + sub
    // Bars 4..7 (8..16s): quiet/bassless buildup (rising high-passed noise + rising sine sweep + snare roll)
    // Bars 8..15 (16..32s): heavy 50 Hz sub-bass + kick drop at t = 16.0s!
    const dur = 32;
    const n = dur * SR;
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const rng = makeRng(202);

    // Bars 0..3: light intro groove (0..8s)
    for (let t = 0; t < 8; t += 0.5) {
      addKick(L, R, t, 0.35, 0.15);
      addNoiseBurst(L, R, t + 0.25, 0.03, 0.08, rng, true);
    }

    // Bars 4..7: bassless rising buildup (8..16s)
    const bStart = Math.round(8 * SR);
    const bEnd = Math.round(16 * SR);
    let sweepPhase = 0;
    let prevNoise = 0;
    for (let i = bStart; i < bEnd; i++) {
      const progress = (i - bStart) / (bEnd - bStart);
      const freq = 500 * Math.pow(10, progress); // 500 Hz -> 5000 Hz
      sweepPhase += (2 * Math.PI * freq) / SR;
      const amp = 0.04 + 0.14 * progress;
      const rawN = rng() * 2 - 1;
      const hpN = rawN - prevNoise;
      prevNoise = rawN;
      const sig = amp * (0.65 * Math.sin(sweepPhase) + 0.35 * hpN);
      L[i] += sig;
      R[i] += sig;
    }
    // Accelerating snare roll inside buildup (12..16s)
    for (let t = 12; t < 14; t += 0.25) addNoiseBurst(L, R, t, 0.04, 0.14, rng, true);
    for (let t = 14; t < 15.95; t += 0.125) addNoiseBurst(L, R, t, 0.03, 0.2, rng, true);

    // Bars 8..15: heavy drop at t = 16.0s (16..32s)
    for (let t = 16; t < dur; t += 0.5) {
      addKick(L, R, t, 0.75, 0.45);
      addNoiseBurst(L, R, t + 0.25, 0.04, 0.18, rng, true);
    }
    for (let i = bEnd; i < n; i++) {
      const t = i / SR;
      // Continuous 50 Hz sub bassline + warm mid chord
      const sub = 0.42 * Math.sin(2 * Math.PI * 50 * t);
      L[i] += sub;
      R[i] += sub;
    }
    addWidePad(L, R, 16.0, 31.8, [220, 261.63, 329.63], 0.28);

    const analysis = analyzePcm(L, R);
    const dj = extractDjFeatures({ L, R, sampleRate: SR }, analysis);

    const expectedDrop = 16.0;
    const drop = dj.drops.find((d) => Math.abs(d.time - expectedDrop) <= 0.2);
    expect(drop).toBeDefined();
    expect(drop!.subRiseDb).toBeGreaterThanOrEqual(5);
    expect(drop!.impactDb).toBeGreaterThanOrEqual(4);
    expect(drop!.confidence).toBeGreaterThan(0.5);

    const buildup = dj.buildups.find((b) => b.end >= 13.5 && b.end <= 16.3 && b.start <= 13.0);
    expect(buildup).toBeDefined();
    expect(buildup!.peakTension).toBeGreaterThanOrEqual(0.45);
    expect(Math.abs((buildup!.dropTime ?? buildup!.end) - expectedDrop)).toBeLessThanOrEqual(0.2);
  });

  it('detects drumIntros and ranks clean intro loops above chord-changing and fill bars', () => {
    // 120 BPM => 1 bar = 2.0 s. Total 24 bars = 48 s.
    // Bars 0..7 (0..16s): full-volume kick + hat intro (no vocals, no chords)
    // Bars 8..14 (16..30s): chord-changing synth progression (Am -> F -> C -> G) + kick + hat
    // Bar 15 (30..32s): snare fill roll in final 2 beats (31..32s)
    // Bars 16..23 (32..48s): chord progression + center vocal
    const dur = 48;
    const n = dur * SR;
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const rng = makeRng(303);

    for (let t = 0; t < dur; t += 0.5) {
      addKick(L, R, t, 0.72, 0.22);
      addNoiseBurst(L, R, t + 0.25, 0.035, 0.18, rng, true);
    }

    const chords = [
      [220, 261.63, 329.63], // Am
      [174.61, 220, 261.63], // F
      [261.63, 329.63, 392.0], // C
      [196.0, 246.94, 293.66], // G
    ];
    // Chord changes in bars 8..15 (16..32s) and bars 16..23 (32..48s)
    for (let bar = 8; bar < 24; bar++) {
      const chord = chords[bar % chords.length];
      addWidePad(L, R, bar * 2.0, (bar + 1) * 2.0 - 0.02, chord, 0.35);
    }

    // Add 1/16 fill roll in final 2 beats of bar 15 (31.0..32.0s) and bar 20 (41.0..42.0s)
    for (const fillStart of [31.0, 41.0]) {
      for (let t = fillStart; t < fillStart + 1.0; t += 0.125) {
        addNoiseBurst(L, R, t, 0.05, 0.45, rng, false);
      }
    }

    // Vocals in bars 16..23 (32..48s)
    addCenterVocalSim(L, R, 32.0, 47.5, 0.4);

    const analysis = analyzePcm(L, R);
    const dj = extractDjFeatures({ L, R, sampleRate: SR }, analysis);

    expect(dj.drumIntros.length).toBeGreaterThanOrEqual(1);
    const intro = dj.drumIntros[0];
    expect(intro.start).toBeLessThanOrEqual(1.0);
    expect(intro.end).toBeGreaterThanOrEqual(12.0);
    expect(intro.meanVocal).toBeLessThanOrEqual(0.30);

    // Check barChroma aligned with downbeats
    if (analysis.beat) {
      expect(dj.barChroma.length).toBe(analysis.beat.downbeats.length);
    }

    // Fills detected overlapping the injected snare rolls (31..32s or 41..42s)
    expect(
      dj.fills.some(
        (f) => Math.min(f.barEnd, 32.0) - Math.max(f.barStart, 31.0) >= 0.4 ||
               Math.min(f.barEnd, 42.0) - Math.max(f.barStart, 41.0) >= 0.4,
      ),
    ).toBe(true);

    // Top-ranked safe loop should lie cleanly inside the 8-bar drum intro (0..16s), never on a fill bar
    expect(dj.safeLoops.length).toBeGreaterThan(0);
    const topLoop = dj.safeLoops[0];
    expect(topLoop.start).toBeGreaterThanOrEqual(0);
    expect(topLoop.end).toBeLessThanOrEqual(16.2);
    expect(topLoop.meanVocal).toBeLessThan(0.25);

    // Any candidate loop in the chord-changing region (e.g. > 16s) must rank strictly below the drum intro loop
    const lateLoops = dj.safeLoops.filter((l) => l.start >= 16.0);
    for (const late of lateLoops) {
      expect(topLoop.score).toBeGreaterThan(late.score);
    }
    // No safeLoop should overlap the fill bars
    for (const loop of dj.safeLoops) {
      for (const fill of dj.fills) {
        const overlap = Math.min(loop.end, fill.barEnd) - Math.max(loop.start, fill.barStart);
        expect(overlap).toBeLessThanOrEqual(0.25);
      }
    }
  });

  it('measures straight (~0.50) vs swung (~0.64) swingRatio and handles drumOutros', () => {
    const dur = 24;
    const n = dur * SR;
    const makeGroove = (offbeatFraction: number) => {
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      const rng = makeRng(404);
      const beatLen = 0.5; // 120 BPM
      for (let t = 0; t < dur - 0.5; t += beatLen) {
        addKick(L, R, t, 0.7);
        addNoiseBurst(L, R, t + beatLen * offbeatFraction, 0.035, 0.25, rng, true);
      }
      return { L, R };
    };

    const straightPcm = makeGroove(0.5);
    const straightAnalysis = analyzePcm(straightPcm.L, straightPcm.R);
    const straightDj = extractDjFeatures({ ...straightPcm, sampleRate: SR }, straightAnalysis);
    expect(Math.abs(straightDj.swingRatio - 0.5)).toBeLessThan(0.04);

    const swungPcm = makeGroove(0.64);
    const swungAnalysis = analyzePcm(swungPcm.L, swungPcm.R);
    const swungDj = extractDjFeatures({ ...swungPcm, sampleRate: SR }, swungAnalysis);
    expect(swungDj.swingRatio).toBeGreaterThanOrEqual(0.56);
    expect(swungDj.swingRatio).toBeLessThanOrEqual(0.70);

    // Whole 24s kick+hat track has a drum outro in the final 40%
    expect(straightDj.drumOutros.length).toBeGreaterThanOrEqual(1);
  });

  it('handles silent tracks and missing beat grids gracefully and runs fast on a 3-minute stereo track', () => {
    const silent = new Float32Array(SR * 4);
    const silentAnalysis = analyzePcm(silent, silent);
    const silentDj = extractDjFeatures({ L: silent, R: silent, sampleRate: SR }, silentAnalysis);
    expect(silentDj.drops).toEqual([]);
    expect(silentDj.buildups).toEqual([]);
    expect(silentDj.fills).toEqual([]);
    expect(silentDj.safeLoops).toEqual([]);
    expect(silentDj.swingRatio).toBe(0.5);
    expect(silentDj.vocalLikelihood.every((v) => v === 0)).toBe(true);

    // Performance check on 3-minute (180 s) 44.1 kHz stereo PCM with a synthetic TrackAnalysis shell
    const dur3m = 180;
    const len3m = dur3m * SR;
    const L3 = new Float32Array(len3m);
    const R3 = new Float32Array(len3m);
    for (let i = 0; i < len3m; i += 22050) {
      L3[i] = 0.5;
      R3[i] = 0.5;
    }
    const nCurve3m = Math.ceil((len3m * CURVE_RATE) / SR);
    const mockAnalysis = {
      ...silentAnalysis,
      duration: dur3m,
      audibleStart: 0,
      audibleEnd: dur3m,
      bodyRmsDb: -14,
      beat: null,
      curves: {
        rate: CURVE_RATE,
        rmsDb: new Array<number>(nCurve3m).fill(-14),
        lowDb: new Array<number>(nCurve3m).fill(-16),
        midDb: new Array<number>(nCurve3m).fill(-20),
        highDb: new Array<number>(nCurve3m).fill(-24),
        midDensity: new Array<number>(nCurve3m).fill(0.2),
      },
    };
    const t0 = performance.now();
    const dj3m = extractDjFeatures({ L: L3, R: R3, sampleRate: SR }, mockAnalysis);
    const elapsedMs = performance.now() - t0;
    expect(dj3m.subDb).toHaveLength(nCurve3m);
    expect(elapsedMs).toBeLessThan(process.env.CI ? 2000 : 750);
  });

  it('keeps the original channels intact when a late stereo section follows a mono intro', () => {
    const sampleRate = 22050;
    const L = new Float32Array(2 * sampleRate + 7);
    for (let i = 0; i < L.length; i++) L[i] = 0.3 * Math.sin((2 * Math.PI * 500 * i) / sampleRate);
    const R = L.slice();
    for (let i = sampleRate; i < R.length; i++) R[i] = -R[i];
    const origL = L.slice(), origR = R.slice();
    const analysis = analyzePcm(new Float32Array(2 * SR), new Float32Array(2 * SR));
    analysis.beat = {
      stable: true, bpm: 120, period: 0.5, jitterMs: 0, confidence: 1, alternatives: [],
      beats: [0, 0.5, 1, 1.5], downbeats: [0, 2], downbeatPhase: 0, downbeatConfidence: 1,
    };
    const dj = extractDjFeatures({ L, R, sampleRate }, analysis);
    expect(dj.centerMidRatio[10]).toBe(1);
    expect(dj.centerMidRatio[30]).toBe(0);
    expect(L.every((v, i) => v === origL[i])).toBe(true);
    expect(R.every((v, i) => v === origR[i])).toBe(true);
    const mono = extractDjFeatures({ L, R: L, sampleRate }, analysis);
    expect(mono.centerMidRatio[30]).toBe(1);
    expect(L.every((v, i) => v === origL[i])).toBe(true);
  });
});
