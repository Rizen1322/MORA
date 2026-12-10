import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DEFAULT_AUTOMIX_SETTINGS, planTransition, renderMetrics, type TransitionPlan } from '@automix/core';
import { renderTransitionOffline } from '@automix/core/engine/arm.ts';
import { measureRust, renderRust } from '../src/rust-render.ts';
import { creativePair, creativeTrack } from '../../../packages/core/test/creative-fixtures.ts';
import { planCreativeTransition, planDjLabTransition } from '@automix/core';
import { stopRustCompute } from '../src/rust-core.ts';

const filename = process.platform === 'win32' ? 'mora-audio.exe' : 'mora-audio';
const builtBinary = fileURLToPath(new URL(`../../../packages/audio-rust/target/release/${filename}`, import.meta.url));
const binary = process.env.AUTOMIX_RUST_CORE || builtBinary;
const nativeAvailable = fs.existsSync(path.resolve(binary));
beforeAll(() => { if (nativeAvailable) vi.stubEnv('AUTOMIX_RUST_CORE', binary); });
afterAll(() => { stopRustCompute(); vi.unstubAllEnvs(); });

it.skipIf(!nativeAvailable)('measures the brake from cropped source windows instead of skipping its render check', async () => {
  const c = creativePair('short-brake'), plan = planCreativeTransition(c.from, c.to, c.settings, c.style)!;
  const sampleRate = 44100, fromA = plan.aExit - 7;
  const pcm = { L: Float32Array.from({ length: sampleRate * 32 }, (_, i) => .1 * Math.sin(i * .2)), R: new Float32Array(sampleRate * 32), sampleRate };
  pcm.R.set(pcm.L);
  const a = { pcm, start: fromA }, b = { pcm, start: 0 };
  const ts = renderMetrics(plan, a, b), rust = await measureRust(plan, a, b);
  expect(ts).not.toBeNull(); expect(rust).not.toBeNull();
  expect(ts!.underruns).toBe(0); expect(rust!.underruns).toBe(0);
  for (const key of ['dipLU', 'bumpLU', 'limiterDb', 'lowHoleSeconds', 'flams', 'cost'] as const) expect(rust![key]).toBeCloseTo(ts![key], 2);
});

it.skipIf(!nativeAvailable)('renders moving echoes and bounded tails like the native mixer', async () => {
  const sampleRate = 48000, n = sampleRate * 6;
  const a = { L: new Float32Array(n), R: new Float32Array(n), sampleRate };
  for (let i = sampleRate; i < sampleRate * 1.15; i++) a.L[i] = a.R[i] = .2 * Math.sin(i * .37);
  const L = Float32Array.from({ length: n }, (_, i) => .08 * Math.sin(i * .19));
  const b = { L, R: L.map(v => -v * .7), sampleRate };
  const track = { id: 'a', duration: 6, analysis: null, mixingAllowed: true };
  const base: TransitionPlan = { ...planTransition(track, { ...track, id: 'b' }, DEFAULT_AUTOMIX_SETTINGS),
    aExit: 1, bEntry: 0, duration: 3, gap: 0, swapAt: 1, gainA: 0, gainB: 0, tempoB: [[0, 1]],
    echo: { delay: .2, feedback: .3, delayPoints: [[0, .2], [.5, .2], [1.5, .4], [3, .4]], clearAt: 2.5 },
    automation: [{ deck: 'A', lane: 'gain', points: [[0, .5], [.2, 0]] },
      { deck: 'A', lane: 'echo', points: [[0, .5], [.15, .5], [.2, 0]] },
      { deck: 'B', lane: 'gain', points: [[0, 0], [.1, .8], [1, 1]] },
      { deck: 'B', lane: 'filter', points: [[0, -.4], [1.5, 0], [3, 0]] }] };
  const ts = renderTransitionOffline(a, b, base, .25, .25);
  const rust = await renderRust(a, b, base, .25, .25);
  expect(ts.metrics.underruns).toBe(0); expect(rust.metrics.underruns).toBe(0);
  expect(rust.L.length).toBe(ts.L.length);
  let max = 0, power = 0;
  for (let i = 0; i < ts.L.length; i++) for (const channel of ['L', 'R'] as const) {
    const error = rust[channel][i] - ts[channel][i]; max = Math.max(max, Math.abs(error)); power += error * error;
  }
  expect(max).toBeLessThan(2e-5);
  expect(Math.sqrt(power / (ts.L.length * 2))).toBeLessThan(2e-6);
  expect(rust.events.some(e => e.type === 'transitionEnd')).toBe(true);
});

it.skipIf(!nativeAvailable)('renders Beat Gate, Freeze, Slam and Echo in both mixers without underruns', async () => {
  const a = creativeTrack('fx-a'), b = creativeTrack('fx-b');
  for (const [track, key] of [[a, '8A'], [b, '2A']] as const) {
    track.analysis!.local!.keyConfidence.fill(0.9);
    track.analysis!.local!.camelot.fill(key);
  }
  const sampleRate = 44100;
  const L = Float32Array.from({ length: 12 * sampleRate }, (_, i) =>
    0.25 * Math.sin(i * 2 * Math.PI * 80 / sampleRate) + 0.12 * Math.sin(i * 2 * Math.PI * 900 / sampleRate));
  const outgoing = { L, R: L, sampleRate };
  const zero = new Float32Array(L.length);
  const tone = Float32Array.from(L, (_, i) => 0.3 * Math.sin(i * 2 * Math.PI * 230 / sampleRate));
  for (const style of ['beat-gate-cut', 'space-reverb-wash', 'slam-on-the-one', 'cross-filter-x-swap'] as const) {
    const samples = style === 'space-reverb-wash' ? zero : tone;
    const incoming = { L: samples, R: samples, sampleRate };
    const plan = { ...planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, style)!, aExit: 1, bEntry: 0 };
    const ts = renderTransitionOffline(outgoing, incoming, plan, 1, 0.2);
    const rust = await renderRust(outgoing, incoming, plan, 1, 0.2);
    let error = 0;
    for (let i = 0; i < rust.L.length; i++) {
      error = Math.max(error, Math.abs(rust.L[i] - ts.L[i]), Math.abs(rust.R[i] - ts.R[i]));
    }
    expect(error).toBeLessThan(2e-6);
    expect(rust.events.some(event => event.type === 'underrun' || event.type === 'fallback')).toBe(false);
    if (style === 'space-reverb-wash') {
      const clear = rust.transitionStartFrame + Math.round(plan.reverb!.clearAt! * sampleRate);
      // The master limiter adds lookahead. Measure the settled wet-only signal either side of the deadline.
      const peak = (from: number, to: number) => rust.L.subarray(clear + from, clear + to).reduce((p, x) => Math.max(p, Math.abs(x)), 0);
      expect(peak(-10000, -5000)).toBeGreaterThan(1e-4);
      expect(peak(1000, 3000)).toBeLessThan(1e-6);
      expect(peak(-100, 100)).toBeLessThan(peak(-10000, -5000) * 0.15);
    }
  }
});

it.skipIf(!nativeAvailable)('renders both phrase cuts bit-for-bit in Rust and TypeScript', async () => {
  const sampleRate = 44100;
  const seconds = 128;
  const n = seconds * sampleRate;
  const tone = (freq: number) => Float32Array.from({ length: n }, (_, i) =>
    0.18 * Math.sin(i * 2 * Math.PI * freq / sampleRate) + 0.08 * Math.sin(i * 2 * Math.PI * 900 / sampleRate));
  const outgoing = { L: tone(80), R: tone(80), sampleRate };
  const incoming = { L: tone(110), R: tone(110), sampleRate };
  for (const [style, audibleStart] of [['dry-phrase-cut', 0], ['pickup-answer-cut', 1.5]] as const) {
    const a = creativeTrack(`cut-a-${style}`), b = creativeTrack(`cut-b-${style}`);
    b.analysis!.audibleStart = audibleStart;
    const plan = planDjLabTransition(a, b, DEFAULT_AUTOMIX_SETTINGS, style);
    expect(plan, style).not.toBeNull();
    const ts = renderTransitionOffline(outgoing, incoming, plan!, 1, 1);
    const rust = await renderRust(outgoing, incoming, plan!, 1, 1);
    let error = 0;
    for (let i = 0; i < rust.L.length; i++) error = Math.max(error, Math.abs(rust.L[i] - ts.L[i]), Math.abs(rust.R[i] - ts.R[i]));
    expect(error, style).toBeLessThan(2e-6);
  }
});
