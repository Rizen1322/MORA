import { Biquad, BUTTERWORTH_Q, highpass, lowpass } from '../dsp/biquad.ts';
import { getFFT, hann } from '../dsp/fft.ts';
import { CURVE_RATE, type TrackAnalysis } from '../types.ts';

export interface StereoPcm {
  L: Float32Array;
  R: Float32Array;
  sampleRate: number;
}

export interface DjDropEvent {
  time: number;
  impactDb: number;
  subRiseDb: number;
  confidence: number;
}

export interface DjBuildupEvent {
  start: number;
  end: number;
  peakTension: number;
  dropTime?: number;
}

export interface DjDrumSection {
  start: number;
  end: number;
  meanVocal: number;
}

export interface DjFillEvent {
  barStart: number;
  barEnd: number;
  intensity: number;
}

export interface DjSafeLoop {
  start: number;
  end: number;
  bars: 1 | 2 | 4;
  score: number;
  meanVocal: number;
  chromaDrift: number;
}

export interface DjTrackFeatures {
  rate: number;
  centerMidRatio: number[];
  syllableMod: number[];
  vocalLikelihood: number[];
  subDb: number[];
  kickDb: number[];
  centroidHz: number[];
  tension: number[];
  drops: DjDropEvent[];
  buildups: DjBuildupEvent[];
  drumIntros: DjDrumSection[];
  drumOutros: DjDrumSection[];
  fills: DjFillEvent[];
  swingRatio: number;
  barChroma: number[][];
  safeLoops: DjSafeLoop[];
}

const clamp = (x: number, lo = 0, hi = 1): number => Math.max(lo, Math.min(hi, x));
const toDb = (p: number): number => Math.max(-90, 10 * Math.log10(Math.max(0, p) + 1e-12));
const round3 = (x: number): number => Math.round(x * 1000) / 1000;
const round1 = (x: number): number => Math.round(x * 10) / 10;

function median(values: ArrayLike<number>): number {
  const n = values.length;
  if (n === 0) return 0;
  const sorted = new Float64Array(n);
  for (let i = 0; i < n; i++) sorted[i] = values[i];
  sorted.sort();
  const mid = n >> 1;
  return (n & 1) === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function curveSliceMean(curve: number[], startSec: number, endSec: number): number {
  if (!curve.length) return 0;
  const i0 = Math.max(0, Math.min(curve.length - 1, Math.round(startSec * CURVE_RATE)));
  const i1 = Math.max(i0 + 1, Math.min(curve.length, Math.round(endSec * CURVE_RATE)));
  let s = 0;
  for (let i = i0; i < i1; i++) s += curve[i];
  return s / (i1 - i0);
}

function curvePowerMeanDb(curve: number[], startSec: number, endSec: number): number {
  if (!curve.length) return -90;
  const i0 = Math.max(0, Math.min(curve.length - 1, Math.round(startSec * CURVE_RATE)));
  const i1 = Math.max(i0 + 1, Math.min(curve.length, Math.round(endSec * CURVE_RATE)));
  let s = 0;
  for (let i = i0; i < i1; i++) {
    const db = curve[i];
    if (Number.isFinite(db)) s += Math.pow(10, db / 10);
  }
  return toDb(s / (i1 - i0));
}

function smoothMovingAvg(arr: Float64Array | number[], radius: number): number[] {
  const n = arr.length;
  const out = new Array<number>(n);
  if (n === 0) return out;
  let s = 0;
  let lo = 0;
  let hi = -1;
  for (let i = 0; i < n; i++) {
    const targetHi = Math.min(n - 1, i + radius);
    const targetLo = Math.max(0, i - radius);
    while (hi < targetHi) s += arr[++hi];
    while (lo < targetLo) s -= arr[lo++];
    out[i] = s / (hi - lo + 1);
  }
  return out;
}

function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na * nb);
  return denom > 1e-12 ? dot / denom : 1;
}

/**
 * 7-tap Hann-windowed sinc half-band 2:1 decimator on stereo L/R -> Mid/Side.
 * Symmetric taps at offsets -3, -1, 0, +1, +3 (even nonzero offsets are 0).
 */
function decimate2MidSide(
  L: Float32Array,
  R: Float32Array,
  len: number,
): { M: Float32Array; S: Float32Array } {
  const outLen = len >> 1;
  const M = new Float32Array(outLen);
  const S = new Float32Array(outLen);
  // Normalized 7-tap Hann-windowed sinc halfband coefficients:
  // h[-3]=h[3]=-0.01538, h[-1]=h[1]=0.26842, h[0]=0.49392 (sum = 1.0)
  const h0 = 0.49392;
  const h1 = 0.26842;
  const h3 = -0.01538;

  for (let i = 0; i < outLen; i++) {
    const c = i << 1;
    const m0 = (L[c] + R[c]) * 0.5;
    const s0 = (L[c] - R[c]) * 0.5;
    if (c >= 3 && c + 3 < len) {
      const m1 = ((L[c - 1] + R[c - 1]) + (L[c + 1] + R[c + 1])) * 0.5;
      const m3 = ((L[c - 3] + R[c - 3]) + (L[c + 3] + R[c + 3])) * 0.5;
      const s1 = ((L[c - 1] - R[c - 1]) + (L[c + 1] - R[c + 1])) * 0.5;
      const s3 = ((L[c - 3] - R[c - 3]) + (L[c + 3] - R[c + 3])) * 0.5;
      M[i] = h0 * m0 + h1 * m1 + h3 * m3;
      S[i] = h0 * s0 + h1 * s1 + h3 * s3;
    } else {
      M[i] = m0;
      S[i] = s0;
    }
  }
  return { M, S };
}

function decimate2Single(x: Float32Array): Float32Array {
  const len = x.length;
  const outLen = len >> 1;
  const out = new Float32Array(outLen);
  const h0 = 0.49392;
  const h1 = 0.26842;
  const h3 = -0.01538;
  for (let i = 0; i < outLen; i++) {
    const c = i << 1;
    if (c >= 3 && c + 3 < len) {
      out[i] = h0 * x[c] + h1 * (x[c - 1] + x[c + 1]) + h3 * (x[c - 3] + x[c + 3]);
    } else {
      out[i] = x[c];
    }
  }
  return out;
}

function prepareMidSide(
  L: Float32Array,
  R: Float32Array,
  sampleRate: number,
): { M: Float32Array; S: Float32Array; sr: number; hasSide: boolean } {
  const len = Math.min(L.length, R.length);
  // Decoded mono tracks need only one set of filters. Check the entire recording.
  let hasSide = false;
  if (L !== R) {
    for (let i = 0; i < len; i++) {
      if (L[i] !== R[i]) {
        hasSide = true;
        break;
      }
    }
  }
  if (!hasSide) {
    let M = L.subarray(0, len);
    let sr = sampleRate;
    while (sr > 28000 && M.length >= 8) {
      M = decimate2Single(M);
      sr /= 2;
    }
    if (sr === sampleRate) M = M.slice();
    return { M, S: new Float32Array(M.length), sr, hasSide };
  }
  if (sampleRate > 28000 && len >= 8) {
    let { M, S } = decimate2MidSide(L, R, len);
    let sr = sampleRate / 2;
    while (sr > 28000 && M.length >= 8) {
      M = decimate2Single(M);
      S = decimate2Single(S);
      sr /= 2;
    }
    return { M, S, sr, hasSide };
  }
  const M = new Float32Array(len);
  const S = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    M[i] = (L[i] + R[i]) * 0.5;
    S[i] = (L[i] - R[i]) * 0.5;
  }
  return { M, S, sr: sampleRate, hasSide };
}

function downsampleBox(x: Float32Array, factor: number): Float32Array {
  const n = Math.floor(x.length / factor);
  const out = new Float32Array(n);
  const inv = 1 / factor;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    const base = i * factor;
    for (let k = 0; k < factor; k++) sum += x[base + k];
    out[i] = sum * inv;
  }
  return out;
}

function emptyFeatures(nCurve: number): DjTrackFeatures {
  return {
    rate: CURVE_RATE,
    centerMidRatio: new Array<number>(nCurve).fill(0),
    syllableMod: new Array<number>(nCurve).fill(0),
    vocalLikelihood: new Array<number>(nCurve).fill(0),
    subDb: new Array<number>(nCurve).fill(-90),
    kickDb: new Array<number>(nCurve).fill(-90),
    centroidHz: new Array<number>(nCurve).fill(0),
    tension: new Array<number>(nCurve).fill(0),
    drops: [],
    buildups: [],
    drumIntros: [],
    drumOutros: [],
    fills: [],
    swingRatio: 0.5,
    barChroma: [],
    safeLoops: [],
  };
}

// Keep filter state across windows, without allocating a second copy of both channels.
function vocalBand(samples: Float32Array, sr: number) {
  const hp = new Biquad(highpass(sr, Math.min(300, sr * 0.4), BUTTERWORTH_Q));
  const lp = new Biquad(lowpass(sr, Math.min(3500, sr * 0.45), BUTTERWORTH_Q));
  const out = new Float32Array(Math.ceil(sr / (2 * CURVE_RATE)));
  return (a: number, b: number) => {
    const n = b - a;
    for (let i = 0; i < n; i++) out[i] = samples[a + i];
    hp.processBuffer(out, 0, n);
    lp.processBuffer(out, 0, n);
    return out;
  };
}

/**
 * Extracts deterministic, ML-free stemless MIR 2.0 DJ features from stereo PCM and TrackAnalysis.
 */
export function extractDjFeatures(pcm: StereoPcm, analysis: TrackAnalysis): DjTrackFeatures {
  const nCurve = analysis.curves.rmsDb.length;
  const rawLen = Math.min(pcm.L.length, pcm.R.length);
  if (nCurve === 0 || rawLen === 0 || pcm.sampleRate <= 0) {
    return emptyFeatures(nCurve);
  }

  const { M, S, sr, hasSide } = prepareMidSide(pcm.L, pcm.R, pcm.sampleRate);
  const nSamples = M.length;
  if (nSamples === 0) return emptyFeatures(nCurve);

  // ---- 1. Sub (30-75 Hz) and Kick (75-160 Hz) at decimated low rate (~2756 Hz)
  const lowFactor = Math.max(1, Math.floor(sr / 2756));
  const srLow = sr / lowFactor;
  const lowBands = (samples: Float32Array) => {
    const sub = lowFactor > 1 ? downsampleBox(samples, lowFactor) : Float32Array.from(samples);
    const kick = Float32Array.from(sub);
    new Biquad(highpass(srLow, Math.min(30, srLow * 0.4), BUTTERWORTH_Q)).processBuffer(sub);
    new Biquad(lowpass(srLow, Math.min(75, srLow * 0.45), BUTTERWORTH_Q)).processBuffer(sub);
    new Biquad(highpass(srLow, Math.min(75, srLow * 0.4), BUTTERWORTH_Q)).processBuffer(kick);
    new Biquad(lowpass(srLow, Math.min(160, srLow * 0.45), BUTTERWORTH_Q)).processBuffer(kick);
    return { sub, kick };
  };
  const { sub: mLow, kick: mLowKick } = lowBands(M);
  const { sub: sLow, kick: sLowKick } = hasSide ? lowBands(S) : { sub: S, kick: S };

  const subDb = new Array<number>(nCurve);
  const kickDb = new Array<number>(nCurve);
  const lowLen = mLow.length;
  for (let c = 0; c < nCurve; c++) {
    const a = Math.min(lowLen, Math.floor((c * srLow) / CURVE_RATE));
    const b = Math.min(lowLen, Math.floor(((c + 1) * srLow) / CURVE_RATE));
    if (b <= a) {
      subDb[c] = c > 0 ? subDb[c - 1] : -90;
      kickDb[c] = c > 0 ? kickDb[c - 1] : -90;
      continue;
    }
    let subSum = 0;
    let kickSum = 0;
    for (let i = a; i < b; i++) {
      subSum += mLow[i] * mLow[i] + sLow[i] * sLow[i];
      kickSum += mLowKick[i] * mLowKick[i] + sLowKick[i] * sLowKick[i];
    }
    const cnt = b - a;
    subDb[c] = round1(toDb(subSum / cnt));
    kickDb[c] = round1(toDb(kickSum / cnt));
  }

  // ---- 2. Center Mid Ratio (300-3500 Hz) & Syllable Modulation (4-8 Hz)
  const vocalM = vocalBand(M, sr);
  const vocalS = hasSide ? vocalBand(S, sr) : () => S;
  const centerMidRatio = new Array<number>(nCurve);
  const envRate = 2 * CURVE_RATE;
  const nEnv = nCurve * 2;
  const env40 = new Float64Array(nEnv);
  for (let c = 0; c < nCurve; c++) {
    let m2 = 0;
    let s2 = 0;
    for (let k = c * 2; k < c * 2 + 2; k++) {
      const a = Math.min(nSamples, Math.floor((k * sr) / envRate));
      const b = Math.min(nSamples, Math.floor(((k + 1) * sr) / envRate));
      let power = 0;
      const m = vocalM(a, b), side = vocalS(a, b);
      for (let i = 0; i < b - a; i++) {
        const mv = m[i];
        const sv = side[i];
        power += mv * mv;
        m2 += mv * mv;
        s2 += sv * sv;
      }
      if (b > a) env40[k] = Math.sqrt(power / (b - a));
    }
    const denom = m2 + s2;
    centerMidRatio[c] = denom > 1e-18 ? round3(clamp(m2 / denom)) : 0;
  }

  // 4-8 Hz modulation energy of the 40 Hz Mid envelope over 1.5 s windows
  const mod40 = Float64Array.from(env40);
  const modHp1 = new Biquad(highpass(envRate, 4, BUTTERWORTH_Q));
  const modHp2 = new Biquad(highpass(envRate, 4, BUTTERWORTH_Q));
  const modLp = new Biquad(lowpass(envRate, 8, BUTTERWORTH_Q));
  // Pre-charge HP filters with initial envelope level to avoid t=0 step artifact on steady pads
  const initEnv = env40[0] ?? 0;
  for (let i = 0; i < 40; i++) {
    modLp.process(modHp2.process(modHp1.process(initEnv)));
  }
  for (let k = 0; k < nEnv; k++) {
    mod40[k] = modLp.process(modHp2.process(modHp1.process(mod40[k])));
  }

  // Prefix sums for O(1) 1.5 s window energy ratio
  const envSqPref = new Float64Array(nEnv + 1);
  const modSqPref = new Float64Array(nEnv + 1);
  for (let k = 0; k < nEnv; k++) {
    envSqPref[k + 1] = envSqPref[k] + env40[k] * env40[k];
    modSqPref[k + 1] = modSqPref[k] + mod40[k] * mod40[k];
  }
  const winHalf = Math.round(0.75 * envRate); // +/- 0.75 s = 1.5 s window
  const syllableMod = new Array<number>(nCurve);
  for (let c = 0; c < nCurve; c++) {
    const center = c * 2;
    const lo = Math.max(0, center - winHalf);
    const hi = Math.min(nEnv, center + winHalf + 1);
    const cnt = Math.max(1, hi - lo);
    const envPow = (envSqPref[hi] - envSqPref[lo]) / cnt;
    const modPow = (modSqPref[hi] - modSqPref[lo]) / cnt;
    if (envPow < 1e-10) {
      syllableMod[c] = 0;
    } else {
      const ratio = modPow / envPow;
      syllableMod[c] = round3(clamp(ratio / 0.18));
    }
  }

  // ---- 3. 1024-pt Stereo FFT at 20 Hz -> centroidHz, formantRatio, highFlux
  const N = 1024;
  const fft = getFFT(N);
  const win = hann(N);
  const winNorm = (N * 0.5) * (N * 0.5);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const nBins = N / 2; // 512
  const binHz = sr / N;
  const prevMag = new Float64Array(nBins);

  const b30 = Math.max(1, Math.round(30 / binHz));
  const b250 = Math.max(b30 + 1, Math.round(250 / binHz));
  const b300 = Math.max(1, Math.round(300 / binHz));
  const b800 = Math.min(nBins - 1, Math.round(800 / binHz));
  const b1000 = Math.min(nBins - 1, Math.round(1000 / binHz));
  const b3200 = Math.min(nBins - 1, Math.round(3200 / binHz));
  const b2500 = Math.min(nBins - 1, Math.round(2500 / binHz));
  const b4500 = Math.min(nBins - 1, Math.round(4500 / binHz));
  const b10000 = Math.min(nBins - 1, Math.round(10000 / binHz));

  const centroidRaw = new Float64Array(nCurve);
  const formantRatio = new Float64Array(nCurve);
  const fluxHighRaw = new Float64Array(nCurve);
  const fluxMidRaw = new Float64Array(nCurve);

  for (let c = 0; c < nCurve; c++) {
    const midIdx = Math.floor(((c + 0.5) * sr) / CURVE_RATE);
    const startIdx = midIdx - (N >> 1);
    let nonzero = false;
    for (let i = 0; i < N; i++) {
      const idx = startIdx + i;
      if (idx >= 0 && idx < nSamples) {
        const w = win[i];
        re[i] = M[idx] * w;
        im[i] = S[idx] * w;
        if (!nonzero && (re[i] || im[i])) nonzero = true;
      } else {
        re[i] = 0;
        im[i] = 0;
      }
    }
    if (!nonzero) {
      prevMag.fill(0);
      continue;
    }
    fft.forward(re, im);

    let totalPow = 0;
    let freqPow = 0;
    let subP = 0;
    let formP = 0;
    let highP = 0;
    let fMid = 0;
    let fHigh = 0;

    for (let k = 1; k < nBins; k++) {
      const p = 0.5 * (re[k] * re[k] + im[k] * im[k] + re[N - k] * re[N - k] + im[N - k] * im[N - k]);
      const mag = Math.sqrt(p);
      const d = mag - prevMag[k];
      prevMag[k] = mag;

      if (k >= b30) {
        totalPow += p;
        freqPow += k * binHz * p;
      }
      if (k >= b30 && k <= b250) subP += p;
      if ((k >= b300 && k <= b800) || (k >= b1000 && k <= b3200)) formP += p;
      if (k >= b4500 && k <= b10000) highP += p;
      if (d > 0) {
        if (k >= b300 && k < b2500) fMid += d;
        else if (k >= b2500 && k <= b10000) fHigh += d;
      }
    }

    const normPow = totalPow / winNorm;
    centroidRaw[c] = normPow > 1e-10 ? freqPow / totalPow : 0;
    formantRatio[c] = normPow > 1e-10 ? formP / (formP + subP + highP + 1e-18) : 0;
    fluxMidRaw[c] = fMid / Math.sqrt(winNorm);
    fluxHighRaw[c] = fHigh / Math.sqrt(winNorm);
  }
  const centroidHz = Array.from(centroidRaw, (v) => Math.round(v));

  // ---- 4. Vocal Likelihood (0..1)
  const vocalRaw = new Float64Array(nCurve);
  const rmsArr = analysis.curves.rmsDb;
  const midDensArr = analysis.curves.midDensity;
  for (let c = 0; c < nCurve; c++) {
    const rms = rmsArr[c] ?? -90;
    if (rms < -55) {
      vocalRaw[c] = 0;
      continue;
    }
    const centerScore = clamp((centerMidRatio[c] - 0.45) / 0.45);
    const sylScore = syllableMod[c];
    const tonalScore = clamp((midDensArr[c] ?? 0) / 0.35);
    const formScore = clamp((formantRatio[c] - 0.12) / 0.45);
    const spectralSupport = 0.55 * tonalScore + 0.45 * formScore;
    vocalRaw[c] = Math.pow(centerScore * sylScore, 0.45) * (0.15 + 0.85 * spectralSupport);
  }
  const vocalLikelihood = smoothMovingAvg(vocalRaw, 1).map((v) => round3(clamp(v)));

  // ---- 5. Tension Curve (0..1)
  const audibleIdx0 = Math.max(0, Math.floor(analysis.audibleStart * CURVE_RATE));
  const audibleIdx1 = Math.min(nCurve, Math.ceil(analysis.audibleEnd * CURVE_RATE));
  const audibleSubs: number[] = [];
  for (let c = audibleIdx0; c < audibleIdx1; c++) {
    if ((rmsArr[c] ?? -90) > -55) audibleSubs.push(subDb[c]);
  }
  const bodySubDb = audibleSubs.length ? median(audibleSubs) : -90;
  const highArr = analysis.curves.highDb;

  // Combine flux into a 20 Hz onset activity proxy
  const onsetAct = new Float64Array(nCurve);
  for (let c = 0; c < nCurve; c++) onsetAct[c] = fluxHighRaw[c] + 0.5 * fluxMidRaw[c];
  const medOnset = Math.max(1e-4, median(onsetAct.subarray(audibleIdx0, Math.max(audibleIdx0 + 1, audibleIdx1))));

  const tensionRaw = new Float64Array(nCurve);
  for (let c = 0; c < nCurve; c++) {
    const rmsNow = rmsArr[c] ?? -90;
    if (rmsNow < -55 || rmsNow < analysis.bodyRmsDb - 26) {
      tensionRaw[c] = 0;
      continue;
    }
    // Recent window [c-8..c] (0.45 s) vs earlier baseline [c-60..c-16] (2.2 s ending 0.8 s ago)
    let centNowSum = 0;
    let centNowCnt = 0;
    let highNowSum = 0;
    let onsetNowSum = 0;
    for (let j = Math.max(0, c - 8); j <= c; j++) {
      if ((rmsArr[j] ?? -90) > -55 && centroidRaw[j] > 0) {
        centNowSum += centroidRaw[j];
        centNowCnt++;
      }
      highNowSum += highArr[j] ?? -90;
      onsetNowSum += onsetAct[j];
    }
    const nowSpan = c - Math.max(0, c - 8) + 1;
    const centNow = centNowCnt > 0 ? centNowSum / centNowCnt : 0;
    const highNow = highNowSum / nowSpan;
    const onsetNow = onsetNowSum / nowSpan;

    let centPrevSum = 0;
    let centPrevCnt = 0;
    let highPrevSum = 0;
    let highPrevCnt = 0;
    let onsetPrevSum = 0;
    const p0 = Math.max(0, c - 60);
    const p1 = Math.max(0, c - 16);
    for (let j = p0; j <= p1; j++) {
      if ((rmsArr[j] ?? -90) > -55 && centroidRaw[j] > 0) {
        centPrevSum += centroidRaw[j];
        centPrevCnt++;
        highPrevSum += highArr[j] ?? -90;
        highPrevCnt++;
      }
      onsetPrevSum += onsetAct[j];
    }

    let centRise = 0;
    if (centNowCnt > 0 && centPrevCnt >= 4) {
      const centPrev = centPrevSum / centPrevCnt;
      const octRise = Math.log2((centNow + 50) / (centPrev + 50));
      centRise = clamp(octRise / 1.3);
    }

    let highRise = 0;
    if (highPrevCnt >= 4) {
      const highPrev = highPrevSum / highPrevCnt;
      highRise = clamp((highNow - highPrev) / 10);
    }

    let onsetRise = 0;
    if (p1 > p0 + 4) {
      const onsetPrev = onsetPrevSum / (p1 - p0 + 1);
      const ratio = (onsetNow - onsetPrev) / Math.max(medOnset, onsetPrev, 1e-4);
      onsetRise = clamp(ratio / 1.5);
    }

    // Sub falling / absent relative to body
    const subDeficit = bodySubDb > -70 ? clamp((bodySubDb - 3 - subDb[c]) / 12) : 0;
    // Only count subDeficit strongly if there is active upper energy rising or bright energy
    const activeUpper = clamp((highNow - (analysis.bodyRmsDb - 28)) / 15);
    const subComponent = subDeficit * (0.4 + 0.6 * activeUpper);

    const riseDriver = Math.max(centRise, highRise);
    tensionRaw[c] = clamp(
      0.35 * centRise + 0.25 * highRise + 0.15 * onsetRise + 0.25 * subComponent + 0.1 * riseDriver * subComponent,
    );
  }
  const tension = smoothMovingAvg(tensionRaw, 4).map((v) => round3(clamp(v)));

  // ---- 6. Bar chroma. Read mid/side before reusing both buffers for percussion.
  const barChroma = computeBarChroma(M, S, sr, analysis);

  // ---- 7. 1-6 kHz high-rate envelope (200 Hz) for Fills & Swing Ratio
  if (analysis.beat) {
    const fillHp = highpass(sr, Math.min(1000, sr * 0.4), BUTTERWORTH_Q);
    const fillLp = lowpass(sr, Math.min(6000, sr * 0.45), BUTTERWORTH_Q);
    new Biquad(fillHp).processBuffer(M);
    new Biquad(fillLp).processBuffer(M);
    if (hasSide) {
      new Biquad(fillHp).processBuffer(S);
      new Biquad(fillLp).processBuffer(S);
    }
  }
  const env200Rate = 200;
  const n200 = analysis.beat ? Math.ceil((nSamples * env200Rate) / sr) : 0;
  const e200 = new Float32Array(n200);
  for (let k = 0; k < n200; k++) {
    const a = Math.min(nSamples, Math.floor((k * sr) / env200Rate));
    const b = Math.min(nSamples, Math.floor(((k + 1) * sr) / env200Rate));
    if (b > a) {
      let s = 0;
      for (let i = a; i < b; i++) {
        const mv = M[i];
        const sv = S[i];
        s += mv * mv + sv * sv;
      }
      e200[k] = Math.sqrt(s / (b - a));
    }
  }

  // ---- 8. Drops
  const drops = detectDrops(subDb, analysis);

  // ---- 9. Buildups
  const buildups = detectBuildups(tension, drops, analysis.audibleStart, analysis.audibleEnd);

  // ---- 10. Fills
  const fills = detectFills(e200, env200Rate, analysis);

  // ---- 11. Swing Ratio
  const swingRatio = computeSwingRatio(e200, env200Rate, analysis);

  // ---- 12. Drum Intros & Drum Outros
  const { drumIntros, drumOutros } = detectDrumSections(
    kickDb,
    vocalLikelihood,
    barChroma,
    analysis,
  );

  // ---- 13. Safe Loops
  const safeLoops = detectSafeLoops(
    vocalLikelihood,
    kickDb,
    barChroma,
    fills,
    analysis,
  );

  return {
    rate: CURVE_RATE,
    centerMidRatio,
    syllableMod,
    vocalLikelihood,
    subDb,
    kickDb,
    centroidHz,
    tension,
    drops,
    buildups,
    drumIntros,
    drumOutros,
    fills,
    swingRatio,
    barChroma,
    safeLoops,
  };
}

function detectDrops(subDb: number[], analysis: TrackAnalysis): DjDropEvent[] {
  const rmsDb = analysis.curves.rmsDb;
  const startMin = analysis.audibleStart + 1.5;
  const endMax = analysis.audibleEnd - 0.8;
  if (endMax <= startMin) return [];

  const candidates: number[] = [];
  if (analysis.beat?.beats?.length) {
    for (const t of analysis.beat.beats) {
      if (t >= startMin && t <= endMax) candidates.push(t);
    }
  } else {
    for (let t = startMin; t <= endMax; t += 0.25) candidates.push(Math.round(t * 100) / 100);
  }

  const raw: (DjDropEvent & { strength: number })[] = [];
  for (const t of candidates) {
    const preSub = curvePowerMeanDb(subDb, t - 2.0, t - 0.1);
    const postSub = curvePowerMeanDb(subDb, t, t + 1.5);
    const subRiseDb = postSub - preSub;
    if (subRiseDb < 5) continue;

    const preRms = curvePowerMeanDb(rmsDb, t - 2.0, t - 0.1);
    const postRms = curvePowerMeanDb(rmsDb, t, t + 1.0);
    const impactDb = postRms - preRms;
    if (impactDb < 4 || postRms < analysis.bodyRmsDb - 4) continue;

    const conf = clamp(
      0.4 * clamp((subRiseDb - 5) / 10 + 0.5) +
      0.4 * clamp((impactDb - 4) / 8 + 0.5) +
      0.2 * clamp((postRms - (analysis.bodyRmsDb - 4)) / 6 + 0.5),
    );
    raw.push({
      time: round3(t),
      impactDb: round1(impactDb),
      subRiseDb: round1(subRiseDb),
      confidence: round3(conf),
      strength: subRiseDb + impactDb,
    });
  }

  // Deduplicate within 4 s keeping the strongest
  raw.sort((a, b) => b.strength - a.strength);
  const kept: (DjDropEvent & { strength: number })[] = [];
  for (const d of raw) {
    if (!kept.some((k) => Math.abs(k.time - d.time) < 4.0)) kept.push(d);
  }
  kept.sort((a, b) => a.time - b.time);
  return kept.map(({ time, impactDb, subRiseDb, confidence }) => ({
    time,
    impactDb,
    subRiseDb,
    confidence,
  }));
}

function detectBuildups(
  tension: number[],
  drops: DjDropEvent[],
  audibleStart: number,
  audibleEnd: number,
): DjBuildupEvent[] {
  const iStart = Math.max(0, Math.floor(audibleStart * CURVE_RATE));
  const iEnd = Math.min(tension.length, Math.ceil(audibleEnd * CURVE_RATE));
  const out: DjBuildupEvent[] = [];

  const maxGap = Math.round(0.4 * CURVE_RATE);
  let i = iStart;
  while (i < iEnd) {
    if (tension[i] < 0.25) {
      i++;
      continue;
    }
    let j = i;
    let gap = 0;
    while (j < iEnd) {
      if (tension[j] >= 0.25) {
        gap = 0;
      } else {
        gap++;
        if (gap > maxGap) break;
      }
      j++;
    }
    // Trim trailing gap frames
    let endIdx = j - gap;
    while (endIdx > i && tension[endIdx - 1] < 0.25) endIdx--;

    let peakTension = 0;
    let peakIdx = i;
    for (let k = i; k < endIdx; k++) {
      if (tension[k] > peakTension) {
        peakTension = tension[k];
        peakIdx = k;
      }
    }

    // Clamp to at most 16 s ending near peak / endIdx
    let startIdx = i;
    if ((endIdx - startIdx) / CURVE_RATE > 16) {
      startIdx = endIdx - 16 * CURVE_RATE;
    }

    const dur = (endIdx - startIdx) / CURVE_RATE;
    const startSec = startIdx / CURVE_RATE;
    const endSec = endIdx / CURVE_RATE;
    const peakPos = (peakIdx - startIdx) / Math.max(1, endIdx - startIdx);
    const tailSliceStart = Math.max(startIdx, endIdx - Math.round(2.5 * CURVE_RATE));
    let tailPeak = 0;
    for (let k = tailSliceStart; k < endIdx; k++) {
      if (tension[k] > tailPeak) tailPeak = tension[k];
    }

    if (dur >= 2.0 && peakTension >= 0.45 && (peakPos >= 0.25 || tailPeak >= 0.40)) {
      const linkedDrop = drops.find((d) => d.time >= endSec - 0.5 && d.time <= endSec + 1.5 && d.time >= startSec + 1.5);
      out.push({
        start: round3(startSec),
        end: round3(endSec),
        peakTension: round3(peakTension),
        ...(linkedDrop ? { dropTime: linkedDrop.time } : {}),
      });
    }
    i = Math.max(j, i + 1);
  }
  return out;
}

function computeBarChroma(
  M: Float32Array,
  S: Float32Array,
  sr: number,
  analysis: TrackAnalysis,
): number[][] {
  const downbeats = analysis.beat?.downbeats;
  if (!downbeats?.length) return [];

  const CFFT = 4096;
  const fft = getFFT(CFFT);
  const win = hann(CFFT);
  const re = new Float64Array(CFFT);
  const im = new Float64Array(CFFT);
  const mag = new Float64Array(CFFT / 2 + 1);
  const binHz = sr / CFFT;
  const cMin = Math.max(1, Math.ceil(110 / binHz));
  const cMax = Math.min(CFFT / 2 - 1, Math.floor(3520 / binHz));
  const pcOf = new Int8Array(cMax + 1);
  const pcW = new Float32Array(cMax + 1);
  for (let k = cMin; k <= cMax; k++) {
    const midi = 69 + 12 * Math.log2((k * binHz) / 440);
    const r = Math.round(midi);
    pcOf[k] = ((r % 12) + 12) % 12;
    pcW[k] = Math.max(0, 1 - 2 * Math.abs(midi - r));
  }

  const defaultBarLen = analysis.beat ? analysis.beat.period * 4 : 2.0;
  const nSamples = M.length;
  const barChroma: number[][] = [];

  for (let b = 0; b < downbeats.length; b++) {
    const t0 = downbeats[b];
    const t1 = b + 1 < downbeats.length ? downbeats[b + 1] : Math.min(analysis.duration, t0 + defaultBarLen);
    const vec = new Array<number>(12).fill(0);
    const framesPerBar = 4;
    for (let f = 0; f < framesPerBar; f++) {
      const tc = t0 + ((f + 0.5) / framesPerBar) * Math.max(0.1, t1 - t0);
      const startIdx = Math.floor(tc * sr) - (CFFT >> 1);
      for (let i = 0; i < CFFT; i++) {
        const idx = startIdx + i;
        if (idx >= 0 && idx < nSamples) {
          const w = win[i];
          re[i] = M[idx] * w;
          im[i] = S[idx] * w;
        } else {
          re[i] = 0;
          im[i] = 0;
        }
      }
      fft.forward(re, im);
      for (let k = 1; k <= cMax; k++) {
        const p = 0.5 * (re[k] * re[k] + im[k] * im[k] + re[CFFT - k] * re[CFFT - k] + im[CFFT - k] * im[CFFT - k]);
        mag[k] = Math.sqrt(p);
      }
      for (let k = cMin; k <= cMax; k++) {
        const m = mag[k];
        const h3 = Math.max(mag[Math.round(k / 3)] ?? 0, mag[Math.round(k / 3) + 1] ?? 0, mag[Math.round(k / 3) - 1] ?? 0);
        const h5 = Math.max(mag[Math.round(k / 5)] ?? 0, mag[Math.round(k / 5) + 1] ?? 0);
        let w = 1;
        if (h3 > m * 0.6) w *= 0.25;
        if (h5 > m * 0.6) w *= 0.5;
        vec[pcOf[k]] += Math.log1p(10 * m) * pcW[k] * w;
      }
    }
    let norm2 = 0;
    for (let p = 0; p < 12; p++) norm2 += vec[p] * vec[p];
    const norm = Math.sqrt(norm2);
    if (norm > 1e-9) {
      for (let p = 0; p < 12; p++) vec[p] = round3(vec[p] / norm);
    }
    barChroma.push(vec);
  }
  return barChroma;
}

function envelopeActivity(e200: Float32Array, rate: number, t0: number, t1: number): number {
  const i0 = Math.max(0, Math.floor(t0 * rate));
  const i1 = Math.min(e200.length, Math.ceil(t1 * rate));
  const n = i1 - i0;
  if (n < 4) return 0;
  let mean = 0;
  for (let i = i0; i < i1; i++) mean += e200[i];
  mean /= n;
  let varSum = 0;
  let fluxSum = 0;
  for (let i = i0; i < i1; i++) {
    const d = e200[i] - mean;
    varSum += d * d;
    if (i > i0) {
      const df = e200[i] - e200[i - 1];
      if (df > 0) fluxSum += df * df;
    }
  }
  return (varSum / n) * 0.25 + (fluxSum / Math.max(1, n - 1)) * 4.0;
}

function detectFills(e200: Float32Array, rate: number, analysis: TrackAnalysis): DjFillEvent[] {
  const downbeats = analysis.beat?.downbeats;
  if (!downbeats || downbeats.length < 2) return [];

  const bars: { barStart: number; barEnd: number; head: number; tail: number; whole: number }[] = [];
  for (let b = 0; b < downbeats.length - 1; b++) {
    const barStart = downbeats[b];
    const barEnd = downbeats[b + 1];
    const len = barEnd - barStart;
    if (len < 0.5 || len > 6.0) continue;
    const mid = barStart + len * 0.5;
    const q3 = barStart + len * 0.75;
    const head = envelopeActivity(e200, rate, barStart, mid);
    const tail2 = envelopeActivity(e200, rate, mid, barEnd);
    const tail1 = envelopeActivity(e200, rate, q3, barEnd);
    const tail = Math.max(tail2, tail1);
    const whole = envelopeActivity(e200, rate, barStart, barEnd);
    bars.push({ barStart, barEnd, head, tail, whole });
  }
  if (bars.length < 3) return [];

  const out: DjFillEvent[] = [];
  const floor = Math.max(1e-7, median(bars.map((x) => x.head)) * 0.25);

  for (let i = 0; i < bars.length; i++) {
    const cur = bars[i];
    const neigh: number[] = [];
    for (let k = Math.max(0, i - 2); k <= Math.min(bars.length - 1, i + 2); k++) {
      if (k !== i) neigh.push(bars[k].whole);
    }
    const neighBaseline = Math.max(floor, median(neigh));
    const headBaseline = Math.max(floor, cur.head);
    const ratioHead = cur.tail / headBaseline;
    const ratioNeigh = cur.tail / neighBaseline;
    const ratioWhole = cur.whole / neighBaseline;
    if (((ratioHead >= 1.7 && ratioNeigh >= 1.7) || (ratioWhole >= 2.0 && cur.whole > floor * 2)) && cur.tail > floor * 1.5) {
      const minRatio = Math.max(Math.min(ratioHead, ratioNeigh), ratioWhole);
      out.push({
        barStart: round3(cur.barStart),
        barEnd: round3(cur.barEnd),
        intensity: round3(clamp((minRatio - 1.7) / 3.3 + 0.3)),
      });
    }
  }
  return out;
}

function computeSwingRatio(e200: Float32Array, rate: number, analysis: TrackAnalysis): number {
  const beat = analysis.beat;
  if (!beat || !beat.stable || beat.beats.length < 8) return 0.5;

  // Positive onset strength from 200 Hz 1-6 kHz envelope
  const onset = new Float32Array(e200.length);
  for (let i = 1; i < e200.length; i++) {
    onset[i] = Math.max(0, e200[i] - e200[i - 1]);
  }
  const medOnset = median(onset);
  const globalThr = Math.max(1e-5, medOnset * 2.5);

  const ratios: number[] = [];
  const beats = beat.beats;
  for (let i = 0; i < beats.length - 1; i++) {
    const t0 = beats[i];
    const t1 = beats[i + 1];
    const dt = t1 - t0;
    if (dt < 0.25 || dt > 1.5) continue;

    const k0 = Math.max(1, Math.floor((t0 + 0.38 * dt) * rate));
    const k1 = Math.min(onset.length - 1, Math.ceil((t0 + 0.75 * dt) * rate));
    if (k1 <= k0 + 2) continue;

    let bestK = -1;
    let bestVal = 0;
    const regionVals: number[] = [];
    for (let k = k0; k <= k1; k++) {
      const v = onset[k];
      regionVals.push(v);
      if (v > bestVal && v >= onset[k - 1] && v >= onset[k + 1]) {
        bestVal = v;
        bestK = k;
      }
    }
    const regionMed = median(regionVals);
    if (bestK >= 0 && bestVal > globalThr && bestVal > regionMed * 1.5) {
      const peakT = bestK / rate;
      ratios.push((peakT - t0) / dt);
    }
  }

  if (ratios.length < 6) return 0.5;
  return round3(clamp(median(ratios), 0.45, 0.75));
}

function detectDrumSections(
  kickDb: number[],
  vocalLikelihood: number[],
  barChroma: number[][],
  analysis: TrackAnalysis,
): { drumIntros: DjDrumSection[]; drumOutros: DjDrumSection[] } {
  const rmsDb = analysis.curves.rmsDb;
  const midDensity = analysis.curves.midDensity;
  const aStart = analysis.audibleStart;
  const aEnd = analysis.audibleEnd;
  const totalLen = aEnd - aStart;
  if (totalLen < 4) return { drumIntros: [], drumOutros: [] };

  const i0 = Math.max(0, Math.floor(aStart * CURVE_RATE));
  const i1 = Math.min(kickDb.length, Math.ceil(aEnd * CURVE_RATE));
  const audibleKicks: number[] = [];
  for (let i = i0; i < i1; i++) {
    if ((rmsDb[i] ?? -90) > -55) audibleKicks.push(kickDb[i]);
  }
  const bodyKickDb = audibleKicks.length ? median(audibleKicks) : -90;
  const bodyRmsDb = analysis.bodyRmsDb;

  const isDrumUnit = (start: number, end: number, barIdx?: number): boolean => {
    const meanKick = curvePowerMeanDb(kickDb, start, end);
    const meanRms = curvePowerMeanDb(rmsDb, start, end);
    const meanVoc = curveSliceMean(vocalLikelihood, start, end);
    const meanDens = curveSliceMean(midDensity, start, end);
    if (meanRms < -50) return false;
    if (meanKick < bodyKickDb - 8 && meanRms < bodyRmsDb - 10) return false;
    if (meanVoc > 0.30) return false;
    if (meanDens > 0.35) return false;
    if (barIdx !== undefined && barIdx + 1 < barChroma.length) {
      const cDrift = (1 - cosineSim(barChroma[barIdx], barChroma[barIdx + 1])) * clamp(meanDens / 0.25);
      if (cDrift > 0.18) return false;
    }
    return true;
  };

  const scanRange = (rangeStart: number, rangeEnd: number): DjDrumSection[] => {
    const downbeats = analysis.beat?.downbeats;
    const spans: { start: number; end: number }[] = [];

    if (downbeats && downbeats.length >= 2) {
      let curStart: number | null = null;
      let curEnd = 0;
      for (let b = 0; b < downbeats.length - 1; b++) {
        const bs = downbeats[b];
        const be = downbeats[b + 1];
        if (be <= rangeStart || bs >= rangeEnd) continue;
        if (isDrumUnit(bs, be, b)) {
          if (curStart === null) curStart = bs;
          curEnd = be;
        } else if (curStart !== null) {
          spans.push({ start: curStart, end: curEnd });
          curStart = null;
        }
      }
      if (curStart !== null) spans.push({ start: curStart, end: curEnd });
    } else {
      const step = 0.5;
      let curStart: number | null = null;
      let curEnd = 0;
      for (let t = rangeStart; t + step <= rangeEnd + 1e-6; t += step) {
        if (isDrumUnit(t, t + step)) {
          if (curStart === null) curStart = t;
          curEnd = t + step;
        } else if (curStart !== null) {
          spans.push({ start: curStart, end: curEnd });
          curStart = null;
        }
      }
      if (curStart !== null) spans.push({ start: curStart, end: curEnd });
    }

    return spans
      .filter((s) => s.end - s.start >= 4.0)
      .map((s) => ({
        start: round3(s.start),
        end: round3(s.end),
        meanVocal: round3(curveSliceMean(vocalLikelihood, s.start, s.end)),
      }))
      .filter((s) => s.meanVocal <= 0.30);
  };

  const introLimit = aStart + totalLen * 0.35;
  const outroStartLimit = aStart + totalLen * 0.60;
  return {
    drumIntros: scanRange(aStart, introLimit),
    drumOutros: scanRange(outroStartLimit, aEnd),
  };
}

function detectSafeLoops(
  vocalLikelihood: number[],
  kickDb: number[],
  barChroma: number[][],
  fills: DjFillEvent[],
  analysis: TrackAnalysis,
): DjSafeLoop[] {
  const downbeats = analysis.beat?.downbeats;
  if (!downbeats || downbeats.length < 2) return [];

  const rmsDb = analysis.curves.rmsDb;
  const midDensity = analysis.curves.midDensity;
  const aStart = analysis.audibleStart;
  const aEnd = analysis.audibleEnd;
  const span = aEnd - aStart;
  if (span < 4) return [];

  const introEndLimit = aStart + span * 0.45;
  const outroStartLimit = aStart + span * 0.55;

  const isFillBar = (bStart: number, bEnd: number): boolean =>
    fills.some((f) => Math.min(bEnd, f.barEnd) - Math.max(bStart, f.barStart) > 0.25);

  const barHasFill = new Array<boolean>(downbeats.length - 1);
  for (let b = 0; b < downbeats.length - 1; b++) {
    barHasFill[b] = isFillBar(downbeats[b], downbeats[b + 1]);
  }

  const barRms = new Array<number>(downbeats.length - 1);
  const barKick = new Array<number>(downbeats.length - 1);
  for (let b = 0; b < downbeats.length - 1; b++) {
    barRms[b] = curvePowerMeanDb(rmsDb, downbeats[b], downbeats[b + 1]);
    barKick[b] = curvePowerMeanDb(kickDb, downbeats[b], downbeats[b + 1]);
  }

  const candidates: DjSafeLoop[] = [];
  const barLengths: (1 | 2 | 4)[] = [1, 2, 4];

  for (const bars of barLengths) {
    for (let b = 0; b <= downbeats.length - 1 - bars; b++) {
      const start = downbeats[b];
      const end = downbeats[b + bars];
      const dur = end - start;
      if (dur < 0.8 || dur > bars * 5) continue;

      const inIntro = start >= aStart - 0.05 && end <= introEndLimit + 0.05;
      const inOutro = start >= outroStartLimit - 0.05 && end <= aEnd + 0.05;
      if (!inIntro && !inOutro) continue;

      let hasFill = false;
      for (let k = b; k < b + bars; k++) {
        if (barHasFill[k]) {
          hasFill = true;
          break;
        }
      }
      if (hasFill) continue;

      const meanRms = curvePowerMeanDb(rmsDb, start, end);
      if (meanRms < analysis.bodyRmsDb - 18 || meanRms < -52) continue;

      const meanVocal = curveSliceMean(vocalLikelihood, start, end);
      const meanDens = curveSliceMean(midDensity, start, end);
      const tonalWeight = clamp(meanDens / 0.25);

      // Chroma drift: loop seam (last bar -> first bar) + seam into next bar + internal bar changes
      let driftSum = 0;
      let driftCnt = 0;
      if (b + bars - 1 < barChroma.length) {
        const seamDrift = 1 - cosineSim(barChroma[b + bars - 1], barChroma[b]);
        driftSum += seamDrift;
        driftCnt++;
        if (b + bars < barChroma.length) {
          driftSum += 1 - cosineSim(barChroma[b + bars - 1], barChroma[b + bars]);
          driftCnt++;
        }
        for (let k = b; k < b + bars - 1; k++) {
          driftSum += 1 - cosineSim(barChroma[k], barChroma[k + 1]);
          driftCnt++;
        }
      }
      const chromaDrift = driftCnt > 0 ? clamp((driftSum / driftCnt) * tonalWeight) : 0;

      // Steadiness of rmsDb & kickDb (bar-level variance for multi-bar, 0.25s-window variance for 1-bar)
      let rmsStd = 0;
      let kickStd = 0;
      if (bars > 1) {
        let rm = 0;
        let km = 0;
        for (let k = b; k < b + bars; k++) {
          rm += barRms[k];
          km += barKick[k];
        }
        rm /= bars;
        km /= bars;
        for (let k = b; k < b + bars; k++) {
          rmsStd += (barRms[k] - rm) ** 2;
          kickStd += (barKick[k] - km) ** 2;
        }
        rmsStd = Math.sqrt(rmsStd / bars);
        kickStd = Math.sqrt(kickStd / bars);
      } else {
        const qStep = Math.max(0.15, dur / 4);
        const qRms: number[] = [];
        const qKick: number[] = [];
        for (let q = 0; q < 4; q++) {
          qRms.push(curvePowerMeanDb(rmsDb, start + q * qStep, start + (q + 1) * qStep));
          qKick.push(curvePowerMeanDb(kickDb, start + q * qStep, start + (q + 1) * qStep));
        }
        const rm = qRms.reduce((a, v) => a + v, 0) / 4;
        const km = qKick.reduce((a, v) => a + v, 0) / 4;
        rmsStd = Math.sqrt(qRms.reduce((a, v) => a + (v - rm) ** 2, 0) / 4);
        kickStd = Math.sqrt(qKick.reduce((a, v) => a + (v - km) ** 2, 0) / 4);
      }

      const energyPenalty = clamp((analysis.bodyRmsDb - 6 - meanRms) / 12);
      const steadyScore = clamp(1 - (rmsStd / 6) * 0.5 - (kickStd / 8) * 0.5 - 0.3 * energyPenalty);
      const vocalScore = clamp(1 - meanVocal / 0.5);
      const chromaScore = clamp(1 - chromaDrift / 0.5);
      const barBonus = bars === 4 ? 0.04 : bars === 2 ? 0.02 : 0;
      const score = clamp(0.42 * vocalScore + 0.33 * chromaScore + 0.25 * steadyScore + barBonus);

      candidates.push({
        start: round3(start),
        end: round3(end),
        bars,
        score: round3(score),
        meanVocal: round3(meanVocal),
        chromaDrift: round3(chromaDrift),
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, 32);
}
