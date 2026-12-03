import { getFFT, nextPow2 } from '../packages/core/src/dsp/fft.ts';
import type { StereoPcm } from '../packages/core/src/index.ts';

function signal(pcm: StereoPcm) {
  let previous = 0;
  return pcm.L.map((l, i) => {
    const current = (l + pcm.R[i]) * .5;
    const sample = current - .86 * previous;
    previous = current;
    return sample;
  });
}

function correlation(a: Float32Array, b: Float32Array, i: number, j: number, frames: number) {
  if (i < 0 || j < 0 || i + frames > a.length || j + frames > b.length) return 0;
  let aa = 0, bb = 0, ab = 0;
  for (let k = 0; k < frames; k++) {
    const x = a[i + k], y = b[j + k];
    aa += x * x;
    bb += y * y;
    ab += x * y;
  }
  return aa / frames > 1e-7 && bb / frames > 1e-7 ? ab / Math.sqrt(aa * bb) : 0;
}

/** Search short reference passages across the target and confirm the following shared music. */
export function matchVersions(source: StereoPcm, target: StereoPcm, anchors: number[]) {
  const sr = source.sampleRate;
  if (sr !== target.sampleRate || sr > 8000) throw new Error('Version search needs equal PCM rates up to 8 kHz');
  const a = signal(source), b = signal(target), window = Math.round(1.35 * sr);
  const n = nextPow2(b.length + window);
  const fft = getFFT(n);
  const br = new Float64Array(n), bi = new Float64Array(n);
  br.set(b);
  fft.forward(br, bi);
  const power = new Float64Array(b.length + 1);
  for (let i = 0; i < b.length; i++) power[i + 1] = power[i] + b[i] ** 2;

  return anchors.flatMap(seconds => {
    const anchor = Math.round(seconds * sr);
    if (anchor < 0 || anchor + window > a.length) return [];
    const re = new Float64Array(n), im = new Float64Array(n);
    let energy = 0;
    for (let i = 0; i < window; i++) {
      re[i] = a[anchor + i];
      energy += re[i] ** 2;
    }
    if (energy / window < 1e-7) return [];
    fft.forward(re, im);
    for (let i = 0; i < n; i++) {
      const real = br[i] * re[i] + bi[i] * im[i];
      im[i] = bi[i] * re[i] - br[i] * im[i];
      re[i] = real;
    }
    fft.inverse(re, im);
    let best = -Infinity, at = 0;
    for (let j = 0; j + window <= b.length; j++) {
      const local = power[j + window] - power[j];
      re[j] = local / window > 1e-7 ? re[j] / Math.sqrt(local * energy) : 0;
      if (re[j] > best) { best = re[j]; at = j; }
    }
    if (best < .8 || re.subarray(0, b.length - window + 1).some((value, i) => Math.abs(i - at) > .12 * sr && value >= best - .015)) return [];
    // Transfer near the end of a contiguous match. Compare the same PCM offset both before and after the edit.
    const block = Math.round(.16 * sr);
    const available = Math.min(a.length - anchor, b.length - at);
    let offset = window;
    for (; offset + block < Math.min(available, 12 * sr); offset += block) {
      if (correlation(a, b, anchor + offset, at + offset, block) < .8) break;
    }
    if (offset < 2.4 * sr) return [];
    const edit = offset - Math.round(.07 * sr);
    const match = correlation(a, b, anchor + edit - block, at + edit - block, block);
    if (match < .8) return [];
    const after = correlation(a, b, anchor + offset + block, at + offset + block, Math.round(.6 * sr));
    return [{ a: (anchor + edit) / sr, b: (at + edit) / sr, match, anchor: seconds, sharedSeconds: offset / sr, after }];
  }).sort((a, b) => (a.after + .001 / a.sharedSeconds) - (b.after + .001 / b.sharedSeconds));
}
