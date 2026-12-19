/** Synthetic transport parity and block-time benchmark. No live device, library or network required. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHUNK_FRAMES, DEFAULT_AUTOMIX_SETTINGS, MixerCore, planToArmed, planTransition,
  type ArmedTransition, type MixerEvent } from '../packages/core/src/index.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = path.join(root, 'data-bench-results/rust-audio');
const argument = (name: string) => process.argv.find(v => v.startsWith(`--${name}=`))?.slice(name.length + 3);
const filename = process.platform === 'win32' ? 'mora-audio.exe' : 'mora-audio';
const executable = argument('exe') ?? path.join(root, 'packages/audio-rust/target/release', filename);
const runs = Number(argument('runs') ?? 3);
const only = argument('only');
const scenarios = ['playback', 'transition', 'gapless', 'late', 'starved', 'seek', 'finish', 'source', 'limiter'] as const;
type Scenario = typeof scenarios[number];
type Feed = { cmd: 'feed'; deck: number; token: string; chunk: number; L: string; R: string };
type Op = Feed
  | { cmd: 'load'; deck: number; token: string; totalFrames: number; gainDb: number }
  | { cmd: 'start'; deck: number; token: string; frame: number }
  | { cmd: 'seek'; token: string; frame: number }
  | { cmd: 'pause'; paused: boolean }
  | { cmd: 'arm'; transition: ArmedTransition }
  | { cmd: 'finish'; fade: number }
  | { cmd: 'render'; frames: number };
type Fixture = { sampleRate: number; ops: Op[] };

function fixture(sampleRate: number, name: Scenario): Fixture {
  const ops: Op[] = [], seconds = 8, totalFrames = seconds * sampleRate;
  const render = (seconds: number) => ops.push({ cmd: 'render', frames: Math.round(seconds * sampleRate) });
  const load = (deck: number, token: string, frequency: number, omit = -1) => {
    ops.push({ cmd: 'load', deck, token, totalFrames, gainDb: 0 });
    let missing: Feed | undefined;
    for (let chunk = 0, from = 0; from < totalFrames; chunk++, from += CHUNK_FRAMES) {
      const count = Math.min(CHUNK_FRAMES, totalFrames - from);
      const volume = name === 'limiter' ? 1.24 : .24;
      const channel = (offset: number) => {
        const samples = Float32Array.from({ length: count }, (_, i) =>
          volume * Math.sin(2 * Math.PI * frequency * (from + i) / sampleRate + offset));
        return Buffer.from(samples.buffer).toString('base64');
      };
      const feed: Feed = { cmd: 'feed', deck, token, chunk, L: channel(.13), R: channel(.57) };
      if (chunk === omit) missing = feed;
      else ops.push(feed);
    }
    return missing;
  };
  const missingA = load(0, 'A', 220, name === 'starved' ? 1 : -1);
  ops.push({ cmd: 'start', deck: 0, token: 'A', frame: 0 });
  if (name === 'playback') {
    render(.7);
    ops.push({ cmd: 'pause', paused: true });
    render(.25);
    ops.push({ cmd: 'pause', paused: false });
    render(.5);
    ops.push({ cmd: 'seek', token: 'A', frame: totalFrames - sampleRate });
    render(1.5);
  } else if (missingA) {
    render(1.2);
    ops.push(missingA);
    render(1.2);
  } else if (name === 'source') {
    render(.3);
    load(1, 'B', 330);
    ops.push({ cmd: 'start', deck: 1, token: 'B', frame: 0 });
    render(.4);
    load(0, 'C', 440);
    // Delayed data for A must not overwrite the replacement deck.
    const stale = ops.find(op => op.cmd === 'feed' && op.token === 'A' && op.chunk === 0);
    assert.ok(stale);
    ops.push(stale, { cmd: 'start', deck: 0, token: 'C', frame: 0 });
    render(.6);
  } else {
    const missingB = load(1, 'B', 330, name === 'late' ? 0 : -1);
    const track = (id: string) => ({ id, duration: seconds, mixingAllowed: true, analysis: null });
    const plan = planTransition(track('A'), track('B'), {
      ...DEFAULT_AUTOMIX_SETTINGS, enabled: name !== 'gapless', crossfadeEnabled: name !== 'gapless',
    });
    ops.push({ cmd: 'arm', transition: planToArmed(plan, sampleRate, 'A', 'B') });
    if (missingB || name === 'finish') {
      render(plan.aExit + .12);
      ops.push(missingB ?? { cmd: 'finish', fade: .15 });
      render(missingB ? 2.5 : plan.duration + .5);
    } else if (name === 'seek') {
      render(.35);
      ops.push({ cmd: 'seek', token: 'A', frame: Math.round((plan.aExit - .2) * sampleRate) });
      render(plan.duration + 1);
    } else render(seconds + .75);
  }
  return { sampleRate, ops };
}

function typescript({ sampleRate, ops }: Fixture) {
  const events: MixerEvent[] = [], times: number[] = [];
  const mixer = new MixerCore(sampleRate, event => events.push(event));
  const frames = ops.reduce((n, op) => n + (op.cmd === 'render' ? op.frames : 0), 0);
  const pcm = new Float32Array(frames * 2);
  const channel = (raw: string) => {
    const bytes = Buffer.from(raw, 'base64');
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  };
  let written = 0;
  for (const op of ops) {
    switch (op.cmd) {
      case 'load': mixer.load(op.deck, op.token, op.totalFrames, op.gainDb); break;
      case 'feed': mixer.feed(op.deck, op.token, op.chunk, channel(op.L), channel(op.R)); break;
      case 'start': mixer.start(op.deck, op.token, op.frame); break;
      case 'seek': mixer.seek(op.token, op.frame); break;
      case 'arm': mixer.arm(op.transition); break;
      case 'finish': mixer.finishTransitionNow(op.fade); break;
      case 'pause': mixer.setPaused(op.paused); break;
      case 'render':
        for (let at = 0; at < op.frames; at += 128) {
          const n = Math.min(128, op.frames - at), l = new Float32Array(n), r = new Float32Array(n);
          const start = performance.now();
          mixer.process(l, r, n);
          times.push(performance.now() - start);
          for (let i = 0; i < n; i++) { pcm[written++] = l[i]; pcm[written++] = r[i]; }
        }
        break;
    }
  }
  times.sort((a, b) => a - b);
  return { events, pcm, renderMs: times.reduce((a, b) => a + b, 0), p95Ms: times[Math.round((times.length - 1) * .95)] };
}

function transport(events: MixerEvent[]) {
  return events.filter(e => e.type !== 'tick' && e.type !== 'need');
}

// Matching engines can still be wrong in the same way, e.g. both dropping a
// gapless join when A ends exactly at a block boundary.
function checkTransport(events: MixerEvent[], name: Scenario, sampleRate: number) {
  const sequence = transport(events).map(e => e.type);
  if (name === 'playback') {
    assert.deepEqual(sequence, ['ended']);
  } else if (name === 'starved' || name === 'source') {
    assert.deepEqual(sequence, name === 'source' ? [] : ['underrun']);
    const tick = events.findLast(e => e.type === 'tick');
    assert.ok(tick);
    const deck = tick.decks[tick.main];
    assert.equal(deck.token, name === 'source' ? 'C' : 'A');
    assert.ok(deck.playing && !deck.starved);
  } else {
    const join = ['transitionStart', 'swap', 'transitionEnd'];
    assert.deepEqual(sequence, name === 'late' ? ['fallback', ...join] : join);
    if (name === 'late') assert.equal(events.find(e => e.type === 'fallback')?.reason, 'buffer_not_ready');
    const start = events.find(e => e.type === 'transitionStart');
    const end = events.find(e => e.type === 'transitionEnd');
    assert.equal(start?.late, name === 'late');
    if (name === 'gapless') assert.equal(start?.clock, sampleRate * 8);
    assert.equal(end?.forced, name === 'finish');
    assert.equal(end?.token, 'B');
  }
}

function check(sampleRate: number, name: Scenario) {
  const id = `${sampleRate}-${name}`;
  const input = path.join(dir, id + '.json'), output = path.join(dir, id + '.f32'), report = path.join(dir, id + '-rust.json');
  const source = fixture(sampleRate, name);
  fs.writeFileSync(input, JSON.stringify(source));
  typescript(source); // Warm up V8 before collecting render times.
  const timings = [];
  let peak = 0, maxError = 0, last500msRMS = 0, sha256 = '';
  let observed: MixerEvent[] = [];
  for (let run = 0; run < runs; run++) {
    const reference = typescript(source);
    execFileSync(executable, ['--offline', input, output, report], { windowsHide: true, timeout: 60000 });
    const result = JSON.parse(fs.readFileSync(report, 'utf8'));
    const bytes = fs.readFileSync(output);
    assert.equal(bytes.length, reference.pcm.byteLength, id + ' PCM length');
    const actual = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (run > 0) assert.equal(digest, sha256, id + ' repeatability');
    sha256 = digest;
    let tailEnergy = 0;
    for (let i = 0; i < actual.length; i++) {
      if (i >= actual.length - sampleRate) tailEnergy += actual[i] ** 2; // stereo, 0.5 s
      maxError = Math.max(maxError, Math.abs(reference.pcm[i] - actual[i]));
      peak = Math.max(peak, Math.abs(actual[i]));
    }
    last500msRMS = Math.sqrt(tailEnergy / sampleRate);
    observed = transport(result.events);
    assert.deepEqual(observed, transport(reference.events), id + ' transport events');
    checkTransport(result.events, name, sampleRate);
    checkTransport(reference.events, name, sampleRate);
    if (name !== 'playback') assert.ok(last500msRMS > .01, id + ' silent tail');
    assert.ok(peak > .01 && peak <= 1, `${id} invalid peak ${peak}`);
    assert.ok(maxError < 2e-5, `${id} non-finite or different samples: max error ${maxError}`);
    const { renderMs, p95Ms } = result.metrics;
    timings.push({ rustMs: renderMs, rustP95Ms: p95Ms, tsMs: reference.renderMs, tsP95Ms: reference.p95Ms });
  }
  console.log(id, { peak, maxError, events: observed.map(e => e.type) });
  return { sampleRate, name, peak, last500msRMS, maxError, sha256, events: observed, timings };
}

assert.ok(Number.isInteger(runs) && runs >= 1 && runs <= 100, 'Use --runs=1..100');
const selected = scenarios.filter(name => only === undefined || only === name);
assert.ok(selected.length, `Select an existing scenario with --only=${scenarios.join('|')}`);
fs.mkdirSync(dir, { recursive: true });
const results = [44100, 48000].flatMap(sr => selected.map(name => check(sr, name)));
const report = { runs, tolerance: 2e-5, timing: '128-frame mixer blocks only, excluding process startup, parsing and file I/O', results };
fs.writeFileSync(path.join(dir, only ? `report-${only}.json` : 'report.json'), JSON.stringify(report, null, 2));
