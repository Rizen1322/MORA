import { Biquad, peaking } from './biquad.ts';

function silent(L: Float32Array, R: Float32Array, n: number): boolean {
  for (let i = 0; i < n; i++) if (L[i] !== 0 || R[i] !== 0) return false;
  return true;
}

/**
 * 4x4 Hadamard FDN stereo hall reverb for transitions.
 * Zero allocations in `process`; supports atmospheric freeze and tail deadline.
 */
export class TransitionReverb {
  private readonly delL: Float32Array[];
  private readonly delR: Float32Array[];
  private readonly posL = new Int32Array(4);
  private readonly posR = new Int32Array(4);
  private readonly lpL = new Float64Array(4);
  private readonly lpR = new Float64Array(4);
  private readonly maxDelay: number;

  private decay = 0.78;
  private damp = 0.35;
  private inputNorm = 0.4;
  private hpA: number;
  private hpL = 0;
  private hpR = 0;
  private hpXL = 0;
  private hpXR = 0;

  private freezeAt: number | null = null;
  private frozen = false;
  private deadline: number | null = null;
  private deadlineFadeFrames = 1;
  private zeros: number;

  constructor(private readonly sampleRate: number) {
    const lMs = [31.1, 43.3, 59.7, 73.1];
    const rMs = [31.7, 43.9, 60.1, 73.9];
    this.delL = lMs.map((ms) => new Float32Array(Math.max(8, Math.round((sampleRate * ms) / 1000))));
    this.delR = rMs.map((ms) => new Float32Array(Math.max(8, Math.round((sampleRate * ms) / 1000))));
    this.maxDelay = Math.max(...this.delL.map((b) => b.length), ...this.delR.map((b) => b.length));
    this.zeros = this.maxDelay;
    this.hpA = Math.exp((-2 * Math.PI * 300) / sampleRate);
  }

  configure(opts: {
    decay: number;
    highpassHz?: number;
    damp?: number;
    freezeAt?: number | null;
  }): void {
    this.reset();
    this.decay = Number.isFinite(opts.decay) ? Math.max(0.3, Math.min(0.96, opts.decay)) : 0.78;
    // Normalize send by sqrt(1 - decay^2) so steady-state FDN loudness stays consistent across all decays
    this.inputNorm = Math.sqrt(Math.max(0.08, 1 - this.decay * this.decay)) * 0.65;
    const hpHz = opts.highpassHz !== undefined && Number.isFinite(opts.highpassHz)
      ? Math.max(20, Math.min(this.sampleRate * 0.45, opts.highpassHz))
      : 300;
    this.hpA = Math.exp((-2 * Math.PI * hpHz) / this.sampleRate);
    this.damp = opts.damp !== undefined && Number.isFinite(opts.damp)
      ? Math.max(0, Math.min(0.95, opts.damp))
      : 0.35;
    this.freezeAt = opts.freezeAt !== undefined && opts.freezeAt !== null && Number.isFinite(opts.freezeAt)
      ? opts.freezeAt
      : null;
  }

  limitTailAt(frame: number, fadeFrames: number): void {
    this.deadline = frame;
    this.deadlineFadeFrames = Math.max(1, fadeFrames);
  }

  reset(): void {
    for (let k = 0; k < 4; k++) {
      this.delL[k].fill(0);
      this.delR[k].fill(0);
      this.posL[k] = 0;
      this.posR[k] = 0;
      this.lpL[k] = 0;
      this.lpR[k] = 0;
    }
    this.hpL = this.hpR = this.hpXL = this.hpXR = 0;
    this.freezeAt = null;
    this.frozen = false;
    this.deadline = null;
    this.deadlineFadeFrames = 1;
    this.zeros = this.maxDelay;
  }

  process(
    inL: Float32Array,
    inR: Float32Array,
    outL: Float32Array,
    outR: Float32Array,
    n: number,
    clock = 0,
    duckGain: number | Float32Array = 1,
  ): void {
    if (n <= 0) return;
    if (this.zeros >= this.maxDelay && silent(inL, inR, n)) {
      this.hpL = this.hpR = this.hpXL = this.hpXR = 0;
      this.lpL.fill(0);
      this.lpR.fill(0);
      return;
    }
    const hpA = this.hpA;
    const dL = this.delL;
    const dR = this.delR;
    const pL = this.posL;
    const pR = this.posR;
    const lpL = this.lpL;
    const lpR = this.lpR;
    const isScalarDuck = typeof duckGain === 'number';

    for (let i = 0; i < n; i++) {
      const sampleClock = clock + i;
      const tailGain = this.deadline === null
        ? 1
        : Math.max(0, Math.min(1, (this.deadline - sampleClock) / this.deadlineFadeFrames));
      if (tailGain === 0) return;

      if (this.freezeAt !== null && sampleClock >= this.freezeAt) {
        this.frozen = true;
      }

      const drySend = this.frozen ? 0 : 1;
      const fb = this.frozen ? 0.982 : this.decay;
      const effDamp = this.frozen ? this.damp * 0.12 : this.damp;
      const oneMinusDamp = 1 - effDamp;

      const xL = inL[i] * drySend;
      const xR = inR[i] * drySend;
      const hL = hpA * (this.hpL + xL - this.hpXL);
      const hR = hpA * (this.hpR + xR - this.hpXR);
      this.hpXL = xL;
      this.hpXR = xR;
      this.hpL = hL;
      this.hpR = hR;

      // Read 4 delay lines per channel and apply 1-pole LP damping.
      const rL0 = dL[0][pL[0]];
      const rL1 = dL[1][pL[1]];
      const rL2 = dL[2][pL[2]];
      const rL3 = dL[3][pL[3]];
      lpL[0] += oneMinusDamp * (rL0 - lpL[0]);
      lpL[1] += oneMinusDamp * (rL1 - lpL[1]);
      lpL[2] += oneMinusDamp * (rL2 - lpL[2]);
      lpL[3] += oneMinusDamp * (rL3 - lpL[3]);

      const rR0 = dR[0][pR[0]];
      const rR1 = dR[1][pR[1]];
      const rR2 = dR[2][pR[2]];
      const rR3 = dR[3][pR[3]];
      lpR[0] += oneMinusDamp * (rR0 - lpR[0]);
      lpR[1] += oneMinusDamp * (rR1 - lpR[1]);
      lpR[2] += oneMinusDamp * (rR2 - lpR[2]);
      lpR[3] += oneMinusDamp * (rR3 - lpR[3]);

      // 4x4 orthogonal Hadamard mixing (energy-preserving).
      const sL0 = lpL[0] + lpL[1];
      const sL1 = lpL[0] - lpL[1];
      const sL2 = lpL[2] + lpL[3];
      const sL3 = lpL[2] - lpL[3];
      const mL0 = 0.5 * (sL0 + sL2);
      const mL1 = 0.5 * (sL1 + sL3);
      const mL2 = 0.5 * (sL0 - sL2);
      const mL3 = 0.5 * (sL1 - sL3);

      const sR0 = lpR[0] + lpR[1];
      const sR1 = lpR[0] - lpR[1];
      const sR2 = lpR[2] + lpR[3];
      const sR3 = lpR[2] - lpR[3];
      const mR0 = 0.5 * (sR0 + sR2);
      const mR1 = 0.5 * (sR1 + sR3);
      const mR2 = 0.5 * (sR0 - sR2);
      const mR3 = 0.5 * (sR1 - sR3);

      const duck = isScalarDuck ? duckGain : duckGain[i];
      const wetGain = 0.42 * tailGain * duck;
      outL[i] += (rL0 + rL1 + rL2 + rL3) * wetGain;
      outR[i] += (rR0 + rR1 + rR2 + rR3) * wetGain;

      const norm = this.inputNorm;
      const sendL = (0.8 * hL + 0.2 * hR) * norm;
      const sendR = (0.8 * hR + 0.2 * hL) * norm;

      const rawL0 = sendL + mL0 * fb;
      const rawL1 = sendL + mL1 * fb;
      const rawL2 = -sendL + mL2 * fb;
      const rawL3 = sendL + mL3 * fb;
      const wL0 = Math.abs(rawL0) > 0.65 ? 0.95 * Math.tanh(rawL0 / 0.95) : rawL0;
      const wL1 = Math.abs(rawL1) > 0.65 ? 0.95 * Math.tanh(rawL1 / 0.95) : rawL1;
      const wL2 = Math.abs(rawL2) > 0.65 ? 0.95 * Math.tanh(rawL2 / 0.95) : rawL2;
      const wL3 = Math.abs(rawL3) > 0.65 ? 0.95 * Math.tanh(rawL3 / 0.95) : rawL3;
      dL[0][pL[0]] = wL0;
      dL[1][pL[1]] = wL1;
      dL[2][pL[2]] = wL2;
      dL[3][pL[3]] = wL3;

      const rawR0 = sendR + mR0 * fb;
      const rawR1 = -sendR + mR1 * fb;
      const rawR2 = sendR + mR2 * fb;
      const rawR3 = sendR + mR3 * fb;
      const wR0 = Math.abs(rawR0) > 0.65 ? 0.95 * Math.tanh(rawR0 / 0.95) : rawR0;
      const wR1 = Math.abs(rawR1) > 0.65 ? 0.95 * Math.tanh(rawR1 / 0.95) : rawR1;
      const wR2 = Math.abs(rawR2) > 0.65 ? 0.95 * Math.tanh(rawR2 / 0.95) : rawR2;
      const wR3 = Math.abs(rawR3) > 0.65 ? 0.95 * Math.tanh(rawR3 / 0.95) : rawR3;
      dR[0][pR[0]] = wR0;
      dR[1][pR[1]] = wR1;
      dR[2][pR[2]] = wR2;
      dR[3][pR[3]] = wR3;

      const allZero =
        wL0 === 0 && wL1 === 0 && wL2 === 0 && wL3 === 0 &&
        wR0 === 0 && wR1 === 0 && wR2 === 0 && wR3 === 0;
      this.zeros = allZero ? this.zeros + 1 : 0;

      for (let k = 0; k < 4; k++) {
        pL[k] = pL[k] + 1 === dL[k].length ? 0 : pL[k] + 1;
        pR[k] = pR[k] + 1 === dR[k].length ? 0 : pR[k] + 1;
      }
    }
  }
}

/**
 * Mid/Side vocal pocket & sub-bass monoizer.
 * Carves up to -10 dB around 1200 Hz (Q=0.65) in the Mid channel only,
 * and optionally high-passes the Side channel below `monoBassBelowHz`.
 */
export class MidSideVocalPocket {
  private readonly midEq: Biquad;
  private lpS = 0;
  private lpSA = 0;
  private monoBassHz = 0;
  private monoMix = 0;

  constructor(private readonly sampleRate: number) {
    this.midEq = new Biquad(peaking(sampleRate, 1200, -10, 0.65));
  }

  get monoBassBelowHz(): number {
    return this.monoBassHz;
  }

  setMonoBassBelowHz(hz: number): void {
    if (Number.isFinite(hz) && hz > 0) {
      this.monoBassHz = Math.min(hz, this.sampleRate * 0.4);
      this.lpSA = 1 - Math.exp((-2 * Math.PI * this.monoBassHz) / this.sampleRate);
    } else {
      this.monoBassHz = 0;
    }
  }

  reset(): void {
    this.midEq.reset();
    this.lpS = 0;
    this.lpSA = 0;
    this.monoBassHz = 0;
    this.monoMix = 0;
  }

  processBlock(
    L: Float32Array,
    R: Float32Array,
    n: number,
    fromPocket: number,
    toPocket: number,
  ): void {
    if (n <= 0) return;
    const f = Math.max(0, Math.min(1, Number.isFinite(fromPocket) ? fromPocket : 0));
    const t = Math.max(0, Math.min(1, Number.isFinite(toPocket) ? toPocket : 0));
    const usePocket = f > 0 || t > 0;
    const lpSA = this.lpSA;
    if (!usePocket && lpSA === 0) return;

    const step = (t - f) / n;
    let depth = f;
    let lpS = this.lpS;
    const midEq = this.midEq;
    // Keep filtering Side during the 15 ms release. B is already at full gain.
    const monoStep = (this.monoBassHz > 0 ? 1 : -1) / Math.max(1, Math.round(this.sampleRate * 0.015));
    let monoMix = this.monoMix;

    for (let i = 0; i < n; i++) {
      let m = 0.5 * (L[i] + R[i]);
      let s = 0.5 * (L[i] - R[i]);
      if (usePocket) {
        const mCut = midEq.process(m);
        m = m + (mCut - m) * depth;
        depth += step;
      }
      if (lpSA > 0) {
        lpS += lpSA * (s - lpS);
        monoMix = Math.min(1, Math.max(0, monoMix + monoStep));
        s -= monoMix * lpS;
      }
      L[i] = m + s;
      R[i] = m - s;
    }
    this.monoMix = monoMix;
    this.lpS = monoMix > 0 ? lpS : 0;
    if (monoMix === 0) this.lpSA = 0;
  }
}

/**
 * Low-pass kick detector on Deck B producing a normalized 0..1 ducking envelope
 * for Deck A and/or Echo/Reverb FX buses.
 */
export class SidechainKickDuck {
  private readonly lpA: number;
  private readonly atkCoef: number;
  private relCoef: number;
  private lp = 0;
  private env = 0;

  constructor(private readonly sampleRate: number, releaseMs = 90) {
    this.lpA = 1 - Math.exp((-2 * Math.PI * 150) / sampleRate);
    this.atkCoef = 1 - Math.exp(-1 / (sampleRate * 0.003));
    this.relCoef = 1 - Math.exp(-1 / (sampleRate * (Math.max(10, releaseMs) / 1000)));
  }

  configure(releaseMs = 90): void {
    const ms = Number.isFinite(releaseMs) ? Math.max(10, Math.min(1000, releaseMs)) : 90;
    this.relCoef = 1 - Math.exp(-1 / (this.sampleRate * (ms / 1000)));
  }

  reset(): void {
    this.lp = 0;
    this.env = 0;
  }

  /** Writes normalized ducking amount `clamp(env * 2.5, 0, 1)` into `outEnv[0..n)`. */
  processEnvelope(bL: Float32Array, bR: Float32Array, outEnv: Float32Array, n: number): void {
    const lpA = this.lpA;
    const atk = this.atkCoef;
    const rel = this.relCoef;
    let lp = this.lp;
    let env = this.env;
    for (let i = 0; i < n; i++) {
      const mono = 0.5 * (bL[i] + bR[i]);
      lp += lpA * (mono - lp);
      const rect = Math.abs(lp);
      env += (rect - env) * (rect > env ? atk : rel);
      const scaled = env * 2.5;
      outEnv[i] = scaled > 1 ? 1 : scaled;
    }
    this.lp = lp;
    this.env = env;
  }

  /** Writes smoothed gain multiplier `1 - depth * clamp(env * 2.5, 0, 1)` into `outGain[0..n)`. */
  processGain(bL: Float32Array, bR: Float32Array, outGain: Float32Array, n: number, depth: number): void {
    const d = Math.max(0, Math.min(1, Number.isFinite(depth) ? depth : 0));
    this.processEnvelope(bL, bR, outGain, n);
    for (let i = 0; i < n; i++) {
      outGain[i] = 1 - d * outGain[i];
    }
  }
}

/**
 * Tempo-synced beat gater with 6 ms raised-cosine edges, bass preservation,
 * and optional odd/even cycle auto-panning.
 */
export class BeatGater {
  private rateHz = 4;
  private duty = 0.5;
  private autoPan = 0;
  private phase = 0;
  private parity = 0;
  private gateRamp = 1;
  private panRampL = 1;
  private panRampR = 1;
  private lpL1 = 0;
  private lpL2 = 0;
  private lpR1 = 0;
  private lpR2 = 0;
  private readonly rampStep: number;
  private readonly lpAlpha: number;

  constructor(private readonly sampleRate: number) {
    this.rampStep = 1 / Math.max(1, Math.round(sampleRate * 0.006));
    this.lpAlpha = 1 - Math.exp((-2 * Math.PI * 120) / sampleRate);
  }

  configure(rateHz: number, duty = 0.5, autoPan = 0): void {
    this.reset();
    this.rateHz = Number.isFinite(rateHz) && rateHz > 0 ? Math.min(32, rateHz) : 4;
    this.duty = Number.isFinite(duty) ? Math.max(0.05, Math.min(0.95, duty)) : 0.5;
    this.autoPan = Number.isFinite(autoPan) ? Math.max(0, Math.min(1, autoPan)) : 0;
  }

  reset(): void {
    this.phase = 0;
    this.parity = 0;
    this.gateRamp = 1;
    this.panRampL = 1;
    this.panRampR = 1;
    this.lpL1 = 0;
    this.lpL2 = 0;
    this.lpR1 = 0;
    this.lpR2 = 0;
  }

  processBlock(L: Float32Array, R: Float32Array, n: number, fromWet: number, toWet: number): void {
    if (n <= 0) return;
    const f = Math.max(0, Math.min(1, Number.isFinite(fromWet) ? fromWet : 0));
    const t = Math.max(0, Math.min(1, Number.isFinite(toWet) ? toWet : 0));
    const inc = this.rateHz / this.sampleRate;
    const step = (t - f) / n;
    const rStep = this.rampStep;
    const lpAlpha = this.lpAlpha;
    const duty = this.duty;
    const pan = this.autoPan;
    let wet = f;
    let phase = this.phase;
    let parity = this.parity;
    let gRamp = this.gateRamp;
    let pRampL = this.panRampL;
    let pRampR = this.panRampR;
    let lpL1 = this.lpL1;
    let lpL2 = this.lpL2;
    let lpR1 = this.lpR1;
    let lpR2 = this.lpR2;

    for (let i = 0; i < n; i++) {
      const targetOpen = phase < duty ? 1 : 0;
      if (gRamp !== targetOpen) {
        gRamp = gRamp < targetOpen ? Math.min(targetOpen, gRamp + rStep) : Math.max(targetOpen, gRamp - rStep);
      }
      const targetL = parity === 0 ? 1 : 1 - pan;
      const targetR = parity === 0 ? 1 - pan : 1;
      if (pRampL !== targetL) {
        pRampL = pRampL < targetL ? Math.min(targetL, pRampL + rStep) : Math.max(targetL, pRampL - rStep);
      }
      if (pRampR !== targetR) {
        pRampR = pRampR < targetR ? Math.min(targetR, pRampR + rStep) : Math.max(targetR, pRampR - rStep);
      }

      const xL = L[i];
      const xR = R[i];
      lpL1 += lpAlpha * (xL - lpL1);
      lpL2 += lpAlpha * (lpL1 - lpL2);
      lpR1 += lpAlpha * (xR - lpR1);
      lpR2 += lpAlpha * (lpR1 - lpR2);
      if (wet > 0) {
        const open = 0.5 - 0.5 * Math.cos(Math.PI * gRamp);
        const gainL = 1 - wet * (1 - open * pRampL);
        const gainR = 1 - wet * (1 - open * pRampR);
        L[i] = lpL2 + (xL - lpL2) * gainL;
        R[i] = lpR2 + (xR - lpR2) * gainR;
      }

      phase += inc;
      if (phase >= 1) {
        phase -= Math.floor(phase);
        parity ^= 1;
      }
      wet += step;
    }

    this.phase = phase;
    this.parity = parity;
    this.gateRamp = gRamp;
    this.panRampL = pRampL;
    this.panRampR = pRampR;
    this.lpL1 = lpL1;
    this.lpL2 = lpL2;
    this.lpR1 = lpR1;
    this.lpR2 = lpR2;
  }
}

/**
 * Deterministic xorshift32 pink-noise sweep through a TPT resonant bandpass filter.
 */
export class NoiseRiser {
  private fromHz = 300;
  private toHz = 8000;
  private q = 2.5;
  private seedL = 0x12345678;
  private seedR = 0x9e3779b9;
  private b0L = 0; private b1L = 0; private b2L = 0;
  private b0R = 0; private b1R = 0; private b2R = 0;
  private s1L = 0; private s2L = 0;
  private s1R = 0; private s2R = 0;
  private control = 0;
  private a1 = 1; private a2 = 0; private a3 = 0;

  constructor(private readonly sampleRate: number) {}

  configure(fromHz = 300, toHz = 8000, q = 2.5): void {
    this.reset();
    const upper = this.sampleRate * 0.45;
    this.fromHz = Number.isFinite(fromHz) ? Math.max(40, Math.min(upper, fromHz)) : 300;
    this.toHz = Number.isFinite(toHz) ? Math.max(40, Math.min(upper, toHz)) : 8000;
    this.q = Number.isFinite(q) ? Math.max(0.5, Math.min(12, q)) : 2.5;
  }

  reset(): void {
    this.seedL = 0x12345678;
    this.seedR = 0x9e3779b9;
    this.b0L = this.b1L = this.b2L = 0;
    this.b0R = this.b1R = this.b2R = 0;
    this.s1L = this.s2L = this.s1R = this.s2R = 0;
    this.control = 0;
  }

  processBlock(outL: Float32Array, outR: Float32Array, n: number, fromRiser: number, toRiser: number): void {
    if (n <= 0) return;
    const f = Math.max(0, Math.min(1, Number.isFinite(fromRiser) ? fromRiser : 0));
    const t = Math.max(0, Math.min(1, Number.isFinite(toRiser) ? toRiser : 0));
    if (f <= 0 && t <= 0) return;

    const step = (t - f) / n;
    const k = 1 / this.q;
    const normScale = 1 / Math.sqrt(this.q);
    const ratio = this.toHz / this.fromHz;
    let level = f;

    for (let i = 0; i < n; i++) {
      if (this.control-- <= 0) {
        const cutoff = Math.min(this.sampleRate * 0.45, this.fromHz * Math.pow(ratio, level));
        const g = Math.tan((Math.PI * cutoff) / this.sampleRate);
        this.a1 = 1 / (1 + g * (g + k));
        this.a2 = g * this.a1;
        this.a3 = g * this.a2;
        this.control = 15;
      }

      // Deterministic xorshift32 white -> 3-pole pink filter per channel.
      let sl = this.seedL;
      sl ^= sl << 13;
      sl ^= sl >>> 17;
      sl ^= sl << 5;
      this.seedL = sl >>> 0;
      const wl = (this.seedL & 0xffffff) / 0x800000 - 1;
      this.b0L = 0.99765 * this.b0L + wl * 0.0990460;
      this.b1L = 0.96300 * this.b1L + wl * 0.2965164;
      this.b2L = 0.57000 * this.b2L + wl * 1.0526913;
      const pL = (this.b0L + this.b1L + this.b2L + wl * 0.1848) * 0.15;

      let sr = this.seedR;
      sr ^= sr << 13;
      sr ^= sr >>> 17;
      sr ^= sr << 5;
      this.seedR = sr >>> 0;
      const wr = (this.seedR & 0xffffff) / 0x800000 - 1;
      this.b0R = 0.99765 * this.b0R + wr * 0.0990460;
      this.b1R = 0.96300 * this.b1R + wr * 0.2965164;
      this.b2R = 0.57000 * this.b2R + wr * 1.0526913;
      const pR = (this.b0R + this.b1R + this.b2R + wr * 0.1848) * 0.15;

      const vL = pL - this.s2L;
      const bpL = this.a1 * this.s1L + this.a2 * vL;
      const lowL = this.s2L + this.a2 * this.s1L + this.a3 * vL;
      this.s1L = 2 * bpL - this.s1L;
      this.s2L = 2 * lowL - this.s2L;

      const vR = pR - this.s2R;
      const bpR = this.a1 * this.s1R + this.a2 * vR;
      const lowR = this.s2R + this.a2 * this.s1R + this.a3 * vR;
      this.s1R = 2 * bpR - this.s1R;
      this.s2R = 2 * lowR - this.s2R;

      const outGain = 0.18 * level;
      outL[i] += Math.tanh(bpL * normScale) * outGain;
      outR[i] += Math.tanh(bpR * normScale) * outGain;
      level += step;
    }
  }
}
