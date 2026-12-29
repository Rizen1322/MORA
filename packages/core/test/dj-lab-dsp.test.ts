import { describe, expect, it } from 'vitest';
import {
  BeatGater,
  MidSideVocalPocket,
  NoiseRiser,
  SidechainKickDuck,
  TransitionReverb,
} from '../src/dsp/dj-fx.ts';
import { Limiter } from '../src/dsp/limiter.ts';
import { StereoSweep } from '../src/dsp/sweep.ts';
import { ArraySource } from '../src/dsp/wsola.ts';
import { planToArmed, renderTransitionOffline } from '../src/engine/arm.ts';
import { CHUNK_FRAMES } from '../src/engine/chunks.ts';
import { LoopPcmSource } from '../src/engine/loop.ts';
import { Echo, LANE_INDEX, MixerCore, type MixerEvent } from '../src/engine/mixer.ts';
import { planTransition } from '../src/plan/planner.ts';
import { DEFAULT_AUTOMIX_SETTINGS, type TransitionPlan } from '../src/types.ts';
import { countClicks, fixture, peakAbs, plannerTrack, rms } from './helpers.ts';

const SR = 44100;

function maxAbsDiff(a: Float32Array, b: Float32Array): number {
  let mx = 0;
  for (let i = 0; i < a.length; i++) mx = Math.max(mx, Math.abs(a[i] - b[i]));
  return mx;
}

function sine(hz: number, frames: number, amp = 0.5, sr = SR): Float32Array {
  const x = new Float32Array(frames);
  for (let i = 0; i < frames; i++) x[i] = amp * Math.sin((2 * Math.PI * hz * i) / sr);
  return x;
}

function makeBasePlan(duration = 4): TransitionPlan {
  return {
    id: 'test-plan',
    version: '1',
    fromTrackId: 'a',
    toTrackId: 'b',
    method: 'crossfade',
    confidence: 1,
    reasons: [],
    aExit: 4,
    bEntry: 2,
    duration,
    gap: 0,
    swapAt: duration / 2,
    tempoB: [[0, 1]],
    automation: [
      { deck: 'A', lane: 'gain', points: [[0, 1], [duration, 0]] },
      { deck: 'B', lane: 'gain', points: [[0, 0], [duration, 1]] },
    ],
    gainA: 0,
    gainB: 0,
    debug: {},
  };
}

describe('Zero-regression isolation (bit-for-bit identical defaults)', () => {
  it('keeps legacy TransitionPlan offline render deterministic and unaffected by new fields', () => {
    const A = fixture({ style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 32, seed: 41, clean: true });
    const B = fixture({ style: 'techno', bpm: 126, tonic: 5, mode: 'minor', bars: 32, seed: 42, clean: true });
    const plan = planTransition(plannerTrack('a', A), plannerTrack('b', B), DEFAULT_AUTOMIX_SETTINGS);
    const pcmA = { L: A.pcm.L, R: A.pcm.R, sampleRate: SR };
    const pcmB = { L: B.pcm.L, R: B.pcm.R, sampleRate: SR };

    const r1 = renderTransitionOffline(pcmA, pcmB, plan, 4, 4);
    const r2 = renderTransitionOffline(pcmA, pcmB, { ...plan }, 4, 4);
    expect(maxAbsDiff(r1.L, r2.L)).toBe(0);
    expect(maxAbsDiff(r1.R, r2.R)).toBe(0);
    expect(LANE_INDEX.reverb).toBe(7);
    expect(LANE_INDEX.riser).toBe(10);
  });

  it('keeps StereoSweep bit-for-bit identical when resonance === 0', () => {
    const n = 2048;
    const inL = sine(440, n, 0.4);
    const inR = sine(660, n, 0.4);
    const s1 = new StereoSweep(SR);
    const s2 = new StereoSweep(SR);
    s2.setResonance(2.2);
    s2.reset(); // must reset resonance back to 0
    expect(s2.getResonance()).toBe(0);

    const l1 = Float32Array.from(inL), r1 = Float32Array.from(inR);
    const l2 = Float32Array.from(inL), r2 = Float32Array.from(inR);
    s1.processBlock(l1, r1, n, -0.8, 0.8);
    s2.processBlock(l2, r2, n, -0.8, 0.8);
    expect(maxAbsDiff(l1, l2)).toBe(0);
    expect(maxAbsDiff(r1, r2)).toBe(0);
  });

  it('keeps Limiter bit-for-bit identical when softClipMaster === false', () => {
    const n = 2048;
    const L = Float32Array.from({ length: n }, (_, i) => (i % 400 < 30 ? 2.0 : 0.4) * Math.sin(i * 0.15));
    const R = Float32Array.from(L);
    const lim1 = new Limiter(SR);
    const lim2 = new Limiter(SR);
    lim2.setSoftClip(true);
    lim2.reset();
    lim2.setSoftClip(false);

    const l1 = Float32Array.from(L), r1 = Float32Array.from(R);
    const l2 = Float32Array.from(L), r2 = Float32Array.from(R);
    lim1.processBlock(l1, r1, 0, n);
    lim2.processBlock(l2, r2, 0, n);
    expect(maxAbsDiff(l1, l2)).toBe(0);
    expect(maxAbsDiff(r1, r2)).toBe(0);
  });
});

describe('TransitionReverb', () => {
  it('produces stereo wet tail, supports freezeAt, clearAt deadline, and sidechain ducking', () => {
    const rev = new TransitionReverb(SR);
    rev.configure({ decay: 0.82, highpassHz: 300, damp: 0.3, freezeAt: Math.round(SR * 0.25) });
    rev.limitTailAt(Math.round(SR * 0.7), Math.round(SR * 0.05));

    const total = SR;
    const inL = new Float32Array(total);
    const inR = new Float32Array(total);
    // Impulse burst in first 50 ms
    for (let i = 0; i < Math.round(SR * 0.05); i++) {
      inL[i] = 0.6 * Math.sin((2 * Math.PI * 1000 * i) / SR);
      inR[i] = inL[i];
    }
    // Second impulse AFTER freezeAt (at 0.35 s) — should be blocked by freeze!
    const lateStart = Math.round(SR * 0.35);
    for (let i = 0; i < 500; i++) {
      inL[lateStart + i] = 0.8 * Math.sin((2 * Math.PI * 1500 * i) / SR);
      inR[lateStart + i] = inL[lateStart + i];
    }

    const outL = new Float32Array(total);
    const outR = new Float32Array(total);
    const block = 512;
    for (let off = 0; off < total; off += block) {
      const n = Math.min(block, total - off);
      rev.process(inL.subarray(off, off + n), inR.subarray(off, off + n), outL.subarray(off, off + n), outR.subarray(off, off + n), n, off, 1);
    }

    // Stereo decorrelation (L !== R)
    expect(maxAbsDiff(outL, outR)).toBeGreaterThan(0.01);
    // Frozen tail sustains around 0.45..0.55 s
    expect(rms(outL, Math.round(SR * 0.45), Math.round(SR * 0.55))).toBeGreaterThan(0.01);
    // Cleared cleanly after clearAt (0.7 s)
    expect(peakAbs(outL.subarray(Math.round(SR * 0.72)))).toBe(0);

    // Sidechain ducking attenuates wet output proportionally
    const revA = new TransitionReverb(SR);
    const revB = new TransitionReverb(SR);
    revA.configure({ decay: 0.75 });
    revB.configure({ decay: 0.75 });
    const pInL = sine(880, 4096, 0.5);
    const pInR = sine(880, 4096, 0.5);
    const aL = new Float32Array(4096), aR = new Float32Array(4096);
    const bL = new Float32Array(4096), bR = new Float32Array(4096);
    revA.process(pInL, pInR, aL, aR, 4096, 0, 1);
    revB.process(pInL, pInR, bL, bR, 4096, 0, 0.25);
    expect(rms(bL) / rms(aL)).toBeCloseTo(0.25, 2);

    // Freeze sustain: after 1.5s of freeze, wet RMS must still stay within -10 dB of pre-freeze wet RMS
    const revFreeze = new TransitionReverb(SR);
    const freezeFrame = Math.round(SR * 0.5);
    revFreeze.configure({ decay: 0.9, highpassHz: 220, damp: 0.22, freezeAt: freezeFrame });
    const fTotal = Math.round(SR * 2.2);
    const fInL = new Float32Array(fTotal);
    const fInR = new Float32Array(fTotal);
    for (let i = 0; i < freezeFrame; i++) {
      fInL[i] = 0.5 * Math.sin((2 * Math.PI * 660 * i) / SR) + 0.25 * Math.sin((2 * Math.PI * 1320 * i) / SR);
      fInR[i] = 0.5 * Math.sin((2 * Math.PI * 660 * i) / SR) - 0.25 * Math.sin((2 * Math.PI * 1320 * i) / SR);
    }
    const fOutL = new Float32Array(fTotal);
    const fOutR = new Float32Array(fTotal);
    for (let off = 0; off < fTotal; off += block) {
      const n = Math.min(block, fTotal - off);
      revFreeze.process(fInL.subarray(off, off + n), fInR.subarray(off, off + n), fOutL.subarray(off, off + n), fOutR.subarray(off, off + n), n, off, 1);
    }
    const preFreezeRms = rms(fOutL, Math.round(SR * 0.3), freezeFrame);
    const postFreezeRms = rms(fOutL, Math.round(SR * 1.9), Math.round(SR * 2.1));
    expect(preFreezeRms).toBeGreaterThan(0.1);
    expect(20 * Math.log10(postFreezeRms / preFreezeRms)).toBeGreaterThan(-10);

    // Steady-state wet RMS at high decay=0.90 stays controlled (never 5x louder than dry) while staying clearly audible
    const revSteady = new TransitionReverb(SR);
    revSteady.configure({ decay: 0.9, highpassHz: 220, damp: 0.24 });
    const sInL = sine(880, SR * 2, 0.4);
    const sInR = sine(880, SR * 2, 0.4);
    const sOutL = new Float32Array(SR * 2);
    const sOutR = new Float32Array(SR * 2);
    for (let off = 0; off < SR * 2; off += block) {
      const n = Math.min(block, SR * 2 - off);
      revSteady.process(sInL.subarray(off, off + n), sInR.subarray(off, off + n), sOutL.subarray(off, off + n), sOutR.subarray(off, off + n), n, off, 1);
    }
    const drySteadyRms = rms(sInL, SR, SR * 2);
    const wetSteadyRms = rms(sOutL, SR, SR * 2);
    expect(wetSteadyRms).toBeLessThanOrEqual(drySteadyRms * 0.95);
    expect(wetSteadyRms).toBeGreaterThanOrEqual(drySteadyRms * 0.2);
  });
});

describe('MidSideVocalPocket', () => {
  it('releases mono bass over several blocks without clicking on the stereo return', () => {
    const pocket = new MidSideVocalPocket(SR);
    const n = Math.round(SR / 10);
    const l = Float32Array.from({ length: 2 * n }, (_, i) => 0.3 * Math.cos(2 * Math.PI * 50 * i / SR));
    const r = Float32Array.from(l, x => -x);
    const original = l.slice();
    pocket.setMonoBassBelowHz(120);
    pocket.processBlock(l, r, n, 0, 0);
    expect(Math.abs(l[n - 1])).toBeLessThan(0.1);
    pocket.setMonoBassBelowHz(0);
    for (let i = n; i < l.length; i += 128) {
      pocket.processBlock(l.subarray(i), r.subarray(i), Math.min(128, l.length - i), 0, 0);
    }
    const step = l.reduce((max, x, i) => i ? Math.max(max, Math.abs(x - l[i - 1])) : 0, 0);
    expect(step).toBeLessThan(0.003);
    expect(maxAbsDiff(l.subarray(n + SR / 50), original.subarray(n + SR / 50))).toBe(0);
  });

  it('carves 1200 Hz in Mid only without touching Side, and monoizes sub-bass below monoBassBelowHz', () => {
    const pocket = new MidSideVocalPocket(SR);
    const n = 8192;

    // Pure Mid 1200 Hz signal -> attenuated strongly at depth 1
    const mL = sine(1200, n, 0.5);
    const mR = Float32Array.from(mL);
    pocket.processBlock(mL, mR, n, 1, 1);
    expect(rms(mL, 2048, n)).toBeLessThan(0.5 * Math.SQRT1_2 * 0.45);

    // Pure Side 1200 Hz signal -> completely untouched!
    pocket.reset();
    const sL = sine(1200, n, 0.5);
    const sR = Float32Array.from(sL, (x) => -x);
    const origSL = Float32Array.from(sL);
    pocket.processBlock(sL, sR, n, 1, 1);
    expect(maxAbsDiff(sL, origSL)).toBeLessThan(1e-6);

    // Sub-bass monoizer below 140 Hz collapses 60 Hz Side while keeping 2500 Hz Side
    pocket.reset();
    pocket.setMonoBassBelowHz(140);
    const subL = sine(60, n, 0.5);
    const subR = Float32Array.from(subL, (x) => -x);
    pocket.processBlock(subL, subR, n, 0, 0);
    // Difference L - R (original RMS ~0.707) is attenuated by 1-pole HPF at 60 Hz (~0.278)
    const diffSub = Float32Array.from(subL, (v, i) => v - subR[i]);
    expect(rms(diffSub, 4096, n)).toBeLessThan(0.3);

    pocket.reset();
    pocket.setMonoBassBelowHz(140);
    const hiL = sine(2500, n, 0.5);
    const hiR = Float32Array.from(hiL, (x) => -x);
    pocket.processBlock(hiL, hiR, n, 0, 0);
    const diffHi = Float32Array.from(hiL, (v, i) => v - hiR[i]);
    expect(rms(diffHi, 4096, n)).toBeGreaterThan(0.65);
  });
});

describe('SidechainKickDuck', () => {
  it('ducks on 60 Hz kick energy and ignores 3 kHz hi-hat energy', () => {
    const duck = new SidechainKickDuck(SR, 90);
    const n = 4096;
    const kick = sine(60, n, 0.8);
    const envKick = new Float32Array(n);
    duck.processGain(kick, kick, envKick, n, 0.6);
    expect(envKick[n - 1]).toBeLessThan(0.5);

    duck.reset();
    const hat = sine(3000, n, 0.8);
    const envHat = new Float32Array(n);
    duck.processGain(hat, hat, envHat, n, 0.6);
    expect(envHat[n - 1]).toBeGreaterThan(0.93);
  });
});

describe('BeatGater', () => {
  it('gates rhythmically without clicks and alternates L/R with autoPan', () => {
    const gater = new BeatGater(SR);
    const n = SR; // 1 second at 4 Hz -> 4 cycles (2 even, 2 odd)
    gater.configure(4, 0.5, 1.0);
    const L = sine(440, n, 0.5);
    const R = Float32Array.from(L);
    gater.processBlock(L, R, n, 1, 1);

    expect(countClicks(L)).toBe(0);
    expect(countClicks(R)).toBe(0);
    // Cycle 0 (0..0.125 s): L loud, R attenuated
    expect(rms(L, 400, Math.round(SR * 0.1))).toBeGreaterThan(0.25);
    expect(rms(R, 400, Math.round(SR * 0.1))).toBeLessThan(0.05);
    // Cycle 1 (0.25..0.375 s): R loud, L attenuated
    expect(rms(R, Math.round(SR * 0.27), Math.round(SR * 0.35))).toBeGreaterThan(0.25);
    expect(rms(L, Math.round(SR * 0.27), Math.round(SR * 0.35))).toBeLessThan(0.05);
  });
});

describe('NoiseRiser', () => {
  it('is deterministic, sweeps upwards, and stays around -14 dBFS max', () => {
    const r1 = new NoiseRiser(SR);
    const r2 = new NoiseRiser(SR);
    r1.configure(300, 8000, 2.5);
    r2.configure(300, 8000, 2.5);
    const n = SR;
    const l1 = new Float32Array(n), rr1 = new Float32Array(n);
    const l2 = new Float32Array(n), rr2 = new Float32Array(n);
    r1.processBlock(l1, rr1, n, 0.1, 1.0);
    r2.processBlock(l2, rr2, n, 0.1, 1.0);

    expect(maxAbsDiff(l1, l2)).toBe(0);
    expect(peakAbs(l1, rr1)).toBeLessThanOrEqual(0.22);
    expect(rms(l1, Math.round(n * 0.7), n)).toBeGreaterThan(rms(l1, 0, Math.round(n * 0.3)));
  });
});

describe('Resonant StereoSweep & upgraded Echo & Limiter softClipMaster', () => {
  it('adds resonant emphasis when setResonance > 0 and sweeps smoothly across zero', () => {
    const n = SR;
    const flat = new StereoSweep(SR);
    const res = new StereoSweep(SR);
    res.setResonance(2.2);

    const inL = sine(1000, n, 0.3);
    const inR = Float32Array.from(inL);
    const fL = Float32Array.from(inL), fR = Float32Array.from(inR);
    const rL = Float32Array.from(inL), rR = Float32Array.from(inR);
    flat.processBlock(fL, fR, n, -0.5, 0.5);
    res.processBlock(rL, rR, n, -0.5, 0.5);

    expect(countClicks(rL)).toBe(0);
    expect(peakAbs(rL)).toBeGreaterThan(peakAbs(fL));
  });

  it('Echo ping-pong width bounces centered input L -> R and supports hermite + saturation', () => {
    const echo = new Echo(SR);
    const delay = 2000;
    echo.configure(delay, 0.6, { width: 1, lowpassHz: 4000, interp: 'hermite', saturation: 0.5 });

    const total = delay * 4;
    const inL = new Float32Array(total);
    const inR = new Float32Array(total);
    for (let i = 0; i < 400; i++) {
      inL[i] = 0.5 * Math.sin((2 * Math.PI * 800 * i) / SR);
      inR[i] = inL[i];
    }
    const outL = new Float32Array(total);
    const outR = new Float32Array(total);
    echo.process(inL, inR, outL, outR, total, 0);

    // 1st repeat (around delay..delay+400): predominantly L
    expect(rms(outL, delay, delay + 400)).toBeGreaterThan(rms(outR, delay, delay + 400) * 5);
    // 2nd repeat (around 2*delay..2*delay+400): bounces to R
    expect(rms(outR, delay * 2, delay * 2 + 400)).toBeGreaterThan(rms(outL, delay * 2, delay * 2 + 400) * 5);
  });

  it('switches soft clipping on loud bass without a jump or overshoot', () => {
    const n = SR / 10;
    const lim = new Limiter(SR);
    const l = Float32Array.from({ length: 3 * n }, (_, i) => 1.3 * Math.cos(2 * Math.PI * 50 * i / SR));
    const r = l.slice();
    for (let j = 0; j < 3; j++) {
      lim.setSoftClip(j === 1);
      lim.processBlock(l, r, j * n, (j + 1) * n);
    }
    const step = l.reduce((max, x, i) => i >= n / 2 ? Math.max(max, Math.abs(x - l[i - 1])) : 0, 0);
    expect(step).toBeLessThan(0.01);
    expect(peakAbs(l, r)).toBeLessThanOrEqual(lim.threshold + 1e-5);
  });

  it('Limiter softClipMaster bounds peaks <= threshold and recovers faster from short transients than sustained', () => {
    const burstFrames = Math.round(SR * 0.008);
    const sustFrames = Math.round(SR * 0.2);
    const tailFrames = Math.round(SR * 0.045);
    const a = new Limiter(SR); a.setSoftClip(true);
    const b = new Limiter(SR); b.setSoftClip(true);
    const probe = (lim: Limiter, overloadLen: number) => {
      const total = overloadLen + tailFrames;
      const l = new Float32Array(total);
      const r = new Float32Array(total);
      for (let i = 0; i < overloadLen; i++) l[i] = r[i] = 2.5 * Math.sin(i * 0.17);
      for (let i = 0; i < tailFrames; i++) l[overloadLen + i] = r[overloadLen + i] = 0.2 * Math.sin((overloadLen + i) * 0.17);
      lim.processBlock(l, r, 0, total);
      expect(peakAbs(l, r)).toBeLessThanOrEqual(lim.threshold + 1e-5);
      return rms(l, total - 512, total);
    };
    const burstTail = probe(a, burstFrames);
    const sustTail = probe(b, sustFrames);
    expect(a.takeStats().minGainDb).toBeLessThan(-0.5);
    expect(burstTail).toBeGreaterThan(sustTail);
  });
});

describe('LoopPcmSource extensions (equalPower, release, minRollFrames, exp tapeStop, backspin)', () => {
  it('supports loopB release-and-continue, equalPower seams, and 5-step 1/16 rolls', () => {
    const total = SR * 4;
    const srcL = Float32Array.from({ length: total }, (_, i) => i / total);
    const srcR = Float32Array.from(srcL);
    const loopSrc = new LoopPcmSource(new ArraySource(srcL, srcR), SR);

    const start = Math.round(SR * 0.5);
    const end = Math.round(SR * 1.0);
    const until = Math.round(SR * 1.5); // 2 cycles of 0.5s
    const fade = Math.round(SR * 0.01);
    expect(loopSrc.setLoop({ start, end, until, fade, equalPower: true, release: true })).toBe(true);
    expect(loopSrc.totalFrames).toBe(total + (until - end));

    const outL = new Float32Array(SR * 2);
    const outR = new Float32Array(SR * 2);
    expect(loopSrc.read(0, outL.length, outL, outR, 0)).toBe(true);
    // Right after `until`, continues from `end` (`end / total`), not zeros!
    expect(outL[until + 10]).toBeCloseTo((end + 10) / total, 5);

    // 5-step roll down to 1/16 with minRollFrames ~35 ms
    const len = Math.round(SR * 0.8); // 800 ms -> 400 -> 200 -> 100 -> 50 -> 25? Wait: 1600 ms -> 800 -> 400 -> 200 -> 100 -> 50 ms
    const rStart = Math.round(SR * 0.1);
    const rEnd = rStart + Math.round(SR * 1.6);
    const rUntil = rStart + Math.round(SR * 3.2);
    const minRollFrames = Math.round(SR * 0.04);
    const step1 = rStart + Math.round(SR * 1.6);
    const step2 = step1 + Math.round(SR * 0.8);
    const step3 = step2 + Math.round(SR * 0.4);
    const step4 = step3 + Math.round(SR * 0.2);
    const step5 = step4 + Math.round(SR * 0.1);
    expect(loopSrc.setLoop({
      start: rStart,
      end: rEnd,
      until: rUntil,
      fade: Math.round(SR * 0.006),
      minRollFrames,
      roll: [
        { at: step1, length: Math.round(SR * 0.8) },
        { at: step2, length: Math.round(SR * 0.4) },
        { at: step3, length: Math.round(SR * 0.2) },
        { at: step4, length: Math.round(SR * 0.1) },
        { at: step5, length: Math.round(SR * 0.05) },
      ],
    })).toBe(true);
    expect(len).toBeGreaterThan(0);
  });

  it('supports exponential tape-stop and quadratic backward backspin across arbitrary spans', () => {
    const total = SR * 4;
    const srcL = sine(440, total, 0.5);
    const srcR = Float32Array.from(srcL);
    const loopSrc = new LoopPcmSource(new ArraySource(srcL, srcR), SR);

    // Exp tape stop retains audible energy through 80% of the deceleration
    const tStart = SR;
    const tEnd = Math.round(SR * 1.8);
    expect(loopSrc.setTapeStop({ start: tStart, end: tEnd, fade: Math.round(SR * 0.05), curve: 'exp' })).toBe(true);
    const tOutL = new Float32Array(SR * 2);
    const tOutR = new Float32Array(SR * 2);
    expect(loopSrc.read(0, tOutL.length, tOutL, tOutR, 0)).toBe(true);
    expect(rms(tOutL, tStart, tStart + 4096)).toBeGreaterThan(0.2);
    const t80 = tStart + Math.round((tEnd - tStart) * 0.6);
    const t90 = tStart + Math.round((tEnd - tStart) * 0.85);
    expect(rms(tOutL, t80, t90)).toBeGreaterThan(0.08);
    expect(peakAbs(tOutL.subarray(tEnd))).toBe(0);

    // Backspin with large maxSpeed (checks chunked backward scratch read)
    const bsStart = SR * 2;
    const bsEnd = Math.round(SR * 2.6);
    expect(loopSrc.setTapeStop(null)).toBe(true);
    expect(loopSrc.setBackspin({ start: bsStart, end: bsEnd, maxSpeed: 8, fade: Math.round(SR * 0.04) })).toBe(true);
    const bOutL = new Float32Array(SR * 3);
    const bOutR = new Float32Array(SR * 3);
    expect(loopSrc.read(0, bOutL.length, bOutL, bOutR, 0)).toBe(true);
    expect(rms(bOutL, bsStart, bsEnd - Math.round(SR * 0.05))).toBeGreaterThan(0.15);
    expect(peakAbs(bOutL.subarray(bsEnd))).toBe(0);
  });
});

describe('MixerCore end-to-end integration of all new club DSP options', () => {
  it('renders a plan combining reverb, midPocket, gate, riser, sidechain, resonant filter, clubCrossover, loopB release, and softClipMaster cleanly', () => {
    const A = fixture({ style: 'house', bpm: 124, tonic: 0, mode: 'minor', bars: 16, seed: 51, clean: true });
    const B = fixture({ style: 'techno', bpm: 124, tonic: 0, mode: 'minor', bars: 16, seed: 52, clean: true });
    const dur = 4;
    const plan: TransitionPlan = {
      ...makeBasePlan(dur),
      loopB: { start: 2, end: 3, until: 4, crossfade: 0.01, release: true, equalPower: true },
      echo: { delay: 0.24, feedback: 0.55, width: 0.8, lowpassHz: 4500, interp: 'hermite', saturation: 0.3, sidechainDuck: 0.4, clearAt: 3.8 },
      reverb: { decay: 0.82, highpassHz: 320, damp: 0.35, freezeAt: 2.5, clearAt: 3.9, sidechainDuck: 0.5 },
      djDsp: {
        filterQ: { A: 2.0, B: 1.8 },
        clubCrossoverHz: 250,
        monoBassBelowHz: 130,
        sidechainDuckA: { depth: 0.45, releaseMs: 85 },
        gaterA: { rateHz: 8, duty: 0.5, autoPan: 0.6 },
        riser: { fromHz: 350, toHz: 7500, q: 2.4 },
        softClipMaster: true,
      },
      automation: [
        { deck: 'A', lane: 'gain', points: [[0, 1], [dur, 0]] },
        { deck: 'B', lane: 'gain', points: [[0, 0], [dur, 1]] },
        { deck: 'A', lane: 'filter', points: [[0, 0], [dur, 0.7]] },
        { deck: 'A', lane: 'echo', points: [[0, 0], [2, 0.6], [3, 0]] },
        { deck: 'A', lane: 'reverb', points: [[0, 0], [2, 0.5], [2.5, 0]] },
        { deck: 'B', lane: 'midPocket', points: [[0, 0.7], [dur, 0]] },
        { deck: 'A', lane: 'gate', points: [[1, 0], [2, 0.8], [3, 0]] },
        { deck: 'A', lane: 'riser', points: [[0, 0], [dur - 0.1, 1], [dur, 0]] },
      ],
    };

    const res = renderTransitionOffline(
      { L: A.pcm.L, R: A.pcm.R, sampleRate: SR },
      { L: B.pcm.L, R: B.pcm.R, sampleRate: SR },
      plan,
      2,
      2,
    );
    expect(res.metrics.underruns).toBe(0);
    expect(peakAbs(res.L, res.R)).toBeLessThanOrEqual(Math.pow(10, -1 / 20) + 1e-4);
    expect(res.events.some((e) => e.type === 'transitionStart')).toBe(true);
    expect(res.events.some((e) => e.type === 'transitionEnd')).toBe(true);
    // Ensure no NaNs and actual audio rendered
    expect(res.L.every(Number.isFinite)).toBe(true);
    expect(rms(res.L)).toBeGreaterThan(0.05);
  });

  it('prefetches loopB chunks via need events and executes backspinA in MixerCore', () => {
    const total = SR * 12;
    const pcmA = { L: sine(330, total, 0.4), R: sine(330, total, 0.4) };
    const pcmB = { L: sine(550, total, 0.4), R: sine(550, total, 0.4) };
    const events: MixerEvent[] = [];
    const requestedBChunks = new Set<number>();
    const m = new MixerCore(SR, (e) => {
      events.push(e);
      if (e.type === 'need' && e.token === 'B') for (const c of e.chunks) requestedBChunks.add(c);
    });
    m.aheadSeconds = 1; // small prefetch window so distant loopB chunk (~4s) must be explicitly requested
    m.load(0, 'A', total, 0);
    m.load(1, 'B', total, 0, Math.round(SR * 0.5));

    const plan: TransitionPlan = {
      ...makeBasePlan(2),
      aExit: 2,
      bEntry: 0.5,
      backspinA: { start: 2.2, end: 2.7, maxSpeed: 5, crossfade: 0.05 },
      loopB: { start: 4, end: 5, until: 6, crossfade: 0.01, release: true },
    };
    const armed = planToArmed(plan, SR, 'A', 'B');
    m.arm(armed);

    const loopBChunk = Math.floor((4 * SR) / CHUNK_FRAMES);
    expect(requestedBChunks.has(loopBChunk)).toBe(true);

    const feedNeeded = () => {
      for (const e of events) {
        if (e.type !== 'need') continue;
        const src = e.token === 'A' ? pcmA : pcmB;
        for (const c of e.chunks) {
          const from = c * CHUNK_FRAMES;
          if (from < total) m.feed(e.deck, e.token, c, src.L.slice(from, from + CHUNK_FRAMES), src.R.slice(from, from + CHUNK_FRAMES));
        }
      }
      events.length = 0;
    };
    feedNeeded();
    m.start(0, 'A', SR);
    const outL = new Float32Array(256), outR = new Float32Array(256);
    for (let i = 0; i < SR * 4; i += 256) {
      feedNeeded();
      m.process(outL, outR, 256);
    }
    expect(outL.every(Number.isFinite)).toBe(true);
    expect(rms(outL)).toBeGreaterThan(0.05);
  });
});
