import type { PcmSource } from '../dsp/wsola.ts';

export interface SourceLoop {
  start: number;
  end: number;
  until: number;
  fade: number;
  roll?: { at: number; length: number }[];
  equalPower?: boolean;
  release?: boolean;
  minRollFrames?: number;
}
export interface SourceTapeStop {
  start: number;
  end: number;
  fade: number;
  curve?: 'linear' | 'exp';
}
export interface SourceBackspin {
  start: number;
  end: number;
  maxSpeed: number;
  fade: number;
}

function hermite(y0: number, y1: number, y2: number, y3: number, t: number): number {
  const c0 = y1;
  const c1 = 0.5 * (y2 - y0);
  const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
  const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
  return ((c3 * t + c2) * t + c1) * t + c0;
}

/** Finite source loop, before WSOLA. Keeps the beat period exact and consumes
 * existing PCM chunks, not a second decoded file or an unbounded recording.
 * The seam blends into the preroll immediately preceding the loop start; the
 * first transient of the next bar is neither skipped nor played twice. */
export class LoopPcmSource implements PcmSource {
  private loop: SourceLoop | null = null;
  private tape: SourceTapeStop | null = null;
  private backspin: SourceBackspin | null = null;
  private tapeLpL = 0;
  private tapeLpR = 0;
  private readonly scratchL: Float32Array;
  private readonly scratchR: Float32Array;
  constructor(private readonly source: PcmSource, private readonly sampleRate: number) {
    this.scratchL = new Float32Array(Math.ceil(sampleRate * .02));
    this.scratchR = new Float32Array(this.scratchL.length);
  }
  get totalFrames(): number {
    if (!this.loop) return this.source.totalFrames;
    if (this.loop.release) return Math.max(this.source.totalFrames, this.source.totalFrames + (this.loop.until - this.loop.end));
    return Math.max(this.source.totalFrames, this.loop.until);
  }
  setLoop(loop: SourceLoop | null): boolean {
    this.loop = null;
    this.tape = null;
    this.backspin = null;
    if (!loop) return true;
    const { start, end, until, fade } = loop, length = end - start;
    if (![start, end, until, fade].every(Number.isSafeInteger) || fade < 1 || fade > this.scratchL.length
      || start < fade || end > this.source.totalFrames || length < this.sampleRate * .25 || length > this.sampleRate * 8
      || fade > length / 8 || until <= end || until - start > length * 4) return false;
    const hasCustomMinRoll = loop.minRollFrames !== undefined;
    if (hasCustomMinRoll && (!Number.isSafeInteger(loop.minRollFrames) || loop.minRollFrames! < Math.round(this.sampleRate * .035))) {
      return false;
    }
    const minRoll = hasCustomMinRoll ? loop.minRollFrames! : this.sampleRate * .1;
    const maxSteps = hasCustomMinRoll ? 5 : 3;
    const minFadeRatio = hasCustomMinRoll ? 2 : 8;
    let at = start, previousLength = length;
    if (loop.roll && (loop.roll.length > maxSteps || loop.roll.some(step => {
      const cycles=(step.at-at)/previousLength;
      const valid = Number.isSafeInteger(step.at) && Number.isSafeInteger(step.length) && step.at >= at + previousLength-1
        && step.at < until && step.length >= minRoll && Math.abs(step.length-previousLength/2)<=1
        && step.length >= fade * minFadeRatio && Math.abs(cycles-Math.round(cycles))*previousLength<=1;
      at = step.at; previousLength = step.length; return !valid;
    }))) return false;
    this.loop = { ...loop, roll: loop.roll?.map(x => ({ ...x })) };
    return true;
  }
  getLoop(): Readonly<SourceLoop> | null { return this.loop; }
  setTapeStop(tape:SourceTapeStop|null):boolean {
    this.tape=null;
    this.tapeLpL = 0;
    this.tapeLpR = 0;
    if(!tape)return true;
    if(this.loop||this.backspin||![tape.start,tape.end,tape.fade].every(Number.isSafeInteger)||tape.start<0||tape.end>this.source.totalFrames
      ||tape.end-tape.start<this.sampleRate*.15||tape.end-tape.start>this.sampleRate*1.5
      ||tape.fade<1||tape.fade>(tape.end-tape.start)/2
      ||(tape.curve!==undefined&&tape.curve!=='linear'&&tape.curve!=='exp'))return false;
    this.tape={...tape};return true;
  }
  getTapeStop():Readonly<SourceTapeStop>|null{return this.tape;}
  setBackspin(bs: SourceBackspin | null): boolean {
    this.backspin = null;
    if (!bs) return true;
    if (
      this.loop || this.tape ||
      ![bs.start, bs.end, bs.fade].every(Number.isSafeInteger) ||
      !Number.isFinite(bs.maxSpeed) ||
      bs.start < 0 || bs.start > this.source.totalFrames ||
      bs.end - bs.start < this.sampleRate * .1 || bs.end - bs.start > this.sampleRate * 3 ||
      bs.maxSpeed < 1 || bs.maxSpeed > 32 ||
      bs.fade < 1 || bs.fade > bs.end - bs.start
    ) return false;
    this.backspin = { ...bs };
    return true;
  }
  getBackspin(): Readonly<SourceBackspin> | null { return this.backspin; }

  private readTape(start:number,len:number,L:Float32Array,R:Float32Array,offset:number):boolean {
    const tape=this.tape!,duration=tape.end-tape.start;
    if (tape.curve === 'exp') {
      let i = 0;
      while (i < len) {
        const p = start + i;
        if (p < tape.start) {
          const n = Math.min(len - i, tape.start - p);
          if (!this.source.read(p, n, L, R, offset + i)) return false;
          i += n; continue;
        }
        if (p >= tape.end) { L.fill(0, offset + i, offset + len); R.fill(0, offset + i, offset + len); return true; }
        const n = Math.min(len - i, tape.end - p, this.scratchL.length - 6);
        const u = p - tape.start;
        const pos = (t: number) => {
          const uNorm = Math.min(1, Math.max(0, t / duration));
          return tape.start + (duration / 2.5) * (1 - Math.pow(1 - uNorm, 2.5));
        };
        const from = Math.floor(pos(u)) - 1;
        const to = Math.ceil(pos(u + n - 1)) + 2;
        if (!this.source.read(from, to - from + 1, this.scratchL, this.scratchR, 0)) return false;
        for (let j = 0; j < n; j++) {
          const input = u + j;
          const x = pos(input) - from;
          const k = Math.max(1, Math.min(this.scratchL.length - 3, Math.floor(x)));
          const f = x - k;
          const sL = hermite(this.scratchL[k - 1], this.scratchL[k], this.scratchL[k + 1], this.scratchL[k + 2], f);
          const sR = hermite(this.scratchR[k - 1], this.scratchR[k], this.scratchR[k + 1], this.scratchR[k + 2], f);
          const vel = Math.pow(1 - Math.min(1, input / duration), 1.5);
          const cutoff = 550 + (this.sampleRate * 0.42 - 550) * vel;
          const lpA = 1 - Math.exp((-2 * Math.PI * cutoff) / this.sampleRate);
          this.tapeLpL += lpA * (sL - this.tapeLpL);
          this.tapeLpR += lpA * (sR - this.tapeLpR);
          const gain = Math.min(1, (tape.end - p - j) / tape.fade);
          L[offset + i + j] = this.tapeLpL * gain;
          R[offset + i + j] = this.tapeLpR * gain;
        }
        i += n;
      }
      return true;
    }
    let i=0;
    while(i<len){
      const p=start+i;
      if(p<tape.start){const n=Math.min(len-i,tape.start-p);if(!this.source.read(p,n,L,R,offset+i))return false;i+=n;continue;}
      if(p>=tape.end){L.fill(0,offset+i,offset+len);R.fill(0,offset+i,offset+len);return true;}
      const n=Math.min(len-i,tape.end-p,this.scratchL.length-3),u=p-tape.start;
      const from=Math.floor(tape.start+u-u*u/(2*duration)),last=u+n-1;
      const to=Math.ceil(tape.start+last-last*last/(2*duration))+1;
      if(!this.source.read(from,to-from+1,this.scratchL,this.scratchR,0))return false;
      for(let j=0;j<n;j++){
        const input=u+j,x=tape.start+input-input*input/(2*duration)-from,k=Math.floor(x),f=x-k;
        const gain=Math.min(1,(tape.end-p-j)/tape.fade);
        L[offset+i+j]=(this.scratchL[k]*(1-f)+this.scratchL[k+1]*f)*gain;
        R[offset+i+j]=(this.scratchR[k]*(1-f)+this.scratchR[k+1]*f)*gain;
      }
      i+=n;
    }
    return true;
  }

  private readBackspin(start: number, len: number, L: Float32Array, R: Float32Array, offset: number): boolean {
    const bs = this.backspin!, duration = bs.end - bs.start;
    const pos = (u: number) => bs.start - (u + ((bs.maxSpeed - 1) * u * u * u) / (3 * duration * duration));
    const maxStep = Math.max(1, Math.ceil(bs.maxSpeed));
    const maxN = Math.max(1, Math.floor((this.scratchL.length - 8) / maxStep));
    let i = 0;
    while (i < len) {
      const p = start + i;
      if (p < bs.start) {
        const n = Math.min(len - i, bs.start - p);
        if (!this.source.read(p, n, L, R, offset + i)) return false;
        i += n; continue;
      }
      if (p >= bs.end) { L.fill(0, offset + i, offset + len); R.fill(0, offset + i, offset + len); return true; }
      const u0 = p - bs.start;
      let n = Math.min(len - i, bs.end - p, maxN);
      let from = Math.floor(pos(u0 + n - 1)) - 1;
      const to = Math.ceil(pos(u0)) + 2;
      while (n > 1 && to - from + 1 > this.scratchL.length) {
        n = Math.max(1, n >> 1);
        from = Math.floor(pos(u0 + n - 1)) - 1;
      }
      if (!this.source.read(from, to - from + 1, this.scratchL, this.scratchR, 0)) return false;
      for (let j = 0; j < n; j++) {
        const u = u0 + j;
        const x = pos(u) - from;
        const k = Math.max(1, Math.min(this.scratchL.length - 3, Math.floor(x)));
        const f = x - k;
        const gain = Math.min(1, (bs.end - p - j) / bs.fade);
        L[offset + i + j] = hermite(this.scratchL[k - 1], this.scratchL[k], this.scratchL[k + 1], this.scratchL[k + 2], f) * gain;
        R[offset + i + j] = hermite(this.scratchR[k - 1], this.scratchR[k], this.scratchR[k + 1], this.scratchR[k + 2], f) * gain;
      }
      i += n;
    }
    return true;
  }

  read(start: number, len: number, L: Float32Array, R: Float32Array, offset: number): boolean {
    if (this.backspin) return this.readBackspin(start, len, L, R, offset);
    if(this.tape)return this.readTape(start,len,L,R,offset);
    const loop = this.loop;
    if (!loop) return this.source.read(start, len, L, R, offset);
    let i = 0;
    while (i < len) {
      const p = start + i;
      if (p < loop.start) {
        const n = Math.min(len - i, loop.start - p);
        if (!this.source.read(p, n, L, R, offset + i)) return false;
        i += n; continue;
      }
      if (p >= loop.until) {
        if (loop.release) {
          return this.source.read(loop.end + (p - loop.until), len - i, L, R, offset + i);
        }
        L.fill(0, offset + i, offset + len); R.fill(0, offset + i, offset + len); return true;
      }
      let length = loop.end - loop.start, origin = loop.start, next = loop.until;
      if(loop.roll)for (const step of loop.roll) {
        if (step.at > p) { next = Math.min(next, step.at); break; }
        origin = step.at; length = step.length;
      }
      const effFade = loop.minRollFrames !== undefined ? Math.min(loop.fade, Math.floor(length / 2)) : loop.fade;
      const phase = (p - origin) % length;
      const seam = phase >= length - effFade;
      const n = Math.min(len - i, next - p, (seam ? length : length - effFade) - phase);
      if (!this.source.read(loop.start + phase, n, L, R, offset + i)) return false;
      if (seam) {
        const at = phase - (length - effFade);
        if (!this.source.read(loop.start - effFade + at, n, this.scratchL, this.scratchR, 0)) return false;
        for (let j = 0; j < n; j++) {
          const x = (at + j + 1) / effFade, out = offset + i + j;
          if (loop.equalPower) {
            const gOut = Math.cos(x * Math.PI * 0.5), gIn = Math.sin(x * Math.PI * 0.5);
            L[out] = L[out] * gOut + this.scratchL[j] * gIn;
            R[out] = R[out] * gOut + this.scratchR[j] * gIn;
          } else {
            const wet = x * x * (3 - 2 * x);
            L[out] += (this.scratchL[j] - L[out]) * wet;
            R[out] += (this.scratchR[j] - R[out]) * wet;
          }
        }
      }
      i += n;
    }
    return true;
  }
}
