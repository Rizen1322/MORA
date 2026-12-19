import { afterEach, expect, it, vi } from 'vitest';
import { CHUNK_FRAMES, DEFAULT_AUTOMIX_SETTINGS, planTransition } from '@automix/core';
import { DesktopPlayback } from '../../desktop-tauri/lib/desktop-playback.ts';

const entry = (id: string) => ({ entryId: 'entry-' + id, trackId: id });
const track = (id: string) => ({ id, duration: 12, mixingAllowed: true, analysis: null });
const config = { sampleRate: 48000, position: 0 };
const frames = 12 * config.sampleRate;
const hosts: DesktopPlayback[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map(host => host.stop())); });

function fixture({ bEntry = 0, progressive = false, mixOnNext = true } = {}) {
  let host: DesktopPlayback;
  const titles = new Map<string, string>();
  const commands: any[] = [];
  const files: any[] = [];
  const tick = (deck: number, token: string, planId?: string) => host.onEvent({
    type: 'tick', main: deck, clock: 0, paused: false, peak: 0, limiterDb: 0,
    decks: [0, 1].map(i => ({ token: i === deck ? token : null, position: 0, playing: i === deck,
      totalFrames: frames, starved: false, ratio: 1, bufferedAhead: frames })),
    transition: planId ? { planId, active: true, t: 1, late: false } : null,
  });
  const audio = {
    process: {}, start: async () => ({ sampleRate: config.sampleRate, queueFrames: 2048 }),
    stop: async () => {},
    feedFile: async (value: object) => { files.push(value); },
    command: async (value: any) => {
      commands.push(value);
      if (value.cmd === 'start') queueMicrotask(() => tick(value.deck, value.token));
    },
  };
  // Only delay the selected request. Observe whether it is actually cancelled rather
  // than returning a stale response or letting a real 60-second timeout elapse.
  const gates = new Map<string, (signal: AbortSignal) => Promise<void>>();
  const hold = (key: string) => {
    let seen!: (signal: AbortSignal) => void, release!: () => void;
    const started = new Promise<AbortSignal>(resolve => { seen = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    gates.set(key, async signal => {
      seen(signal);
      await new Promise<void>((resolve, reject) => {
        const cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        void resume.then(() => { signal.removeEventListener('abort', cancel); resolve(); });
      });
    });
    return { started, release };
  };
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), body = JSON.parse(String(init?.body ?? '{}'));
    const key = url.pathname === '/internal/desktop/pcm-source' ? 'pcm-' + body.trackId :
      url.pathname === '/api/automix/plan' ? 'plan-' + url.searchParams.get('to') : url.pathname;
    const gate = gates.get(key);
    if (gate) { gates.delete(key); await gate(init!.signal!); }
    if (url.pathname === '/internal/desktop/pcm-source') {
      const id = body.trackId;
      return Response.json({ sourceId: id, path: id + '.pcm', finalPath: id + '.pcm', partPath: '', format: 'f32le',
        totalFrames: frames, availableFrames: frames, complete: !(progressive && id === 'b'), gainDb: -3,
        track: { trackId: id, title: titles.get(id) ?? id, artist: '', duration: 12, mixingAllowed: true, coverUrl: '' } });
    }
    if (url.pathname === '/api/settings') return Response.json({ automix: { ...DEFAULT_AUTOMIX_SETTINGS, mixOnNext } });
    if (url.pathname === '/api/automix/plan' || url.pathname === '/api/automix/mix-now') {
      const from = url.searchParams.get('from') ?? body.from, to = url.searchParams.get('to') ?? body.to;
      return Response.json({ plan: { ...planTransition(track(from), track(to), DEFAULT_AUTOMIX_SETTINGS), bEntry }, pending: [] });
    }
    return Response.json({ id: 1 });
  };
  host = new DesktopPlayback(audio, { backend: () => ({ origin: 'http://127.0.0.1', accessToken: '', pcmToken: '' }),
    ready() {}, track() {}, fetch: fetcher as typeof fetch });
  hosts.push(host);
  const ready = async (id: string) => vi.waitFor(() => {
    expect(host.state().nextTrack?.entryId).toBe(entry(id).entryId);
    expect(host.state().preparing).toBe(false);
  }, { interval: 5, timeout: 2500 });
  return { host, commands, files, titles, tick, hold, ready };
}

it('accepts Next after transitionEnd even before the next 20 Hz meter tick', async () => {
  const { host, tick, commands, ready } = fixture();
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b'), entry('c')], 'a');
  await ready('b');
  const { planId, toToken: token } = commands.find(c => c.cmd === 'arm').transition;
  tick(1, token, planId);
  host.onEvent({ type: 'transitionEnd', planId, token, forced: false });
  await host.command('nexttrack', 'immediate');
  expect(commands.filter(c => c.cmd === 'finish')).toHaveLength(0);
  expect(host.state().entryId).toBe('entry-c');
});

it.each(['nexttrack', 'mixnow'])('never starts the old target on %s cancellation while a new source loads', async action => {
  const { host, commands, ready, hold } = fixture();
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b'), entry('c')], 'a');
  await ready('b');
  const mix = hold('/api/automix/mix-now'), next = hold('pcm-x');
  const old = host.command(action);
  const signal = await mix.started;
  const repeated = host.command('nexttrack', 'immediate');
  const replacement = host.startSource(entry('x'), config);
  try {
    await next.started;
    expect(signal.aborted).toBe(true);
    await Promise.all([old, repeated]);
    expect(commands.filter(c => c.cmd === 'start').map(c => c.token.split('#')[0])).toEqual(['entry-a']);
  } finally { mix.release(); next.release(); await replacement; }
  expect(host.state().currentTrack?.trackId).toBe('x');
});

it('withdraws both plan and PCM work for a replaced future before loading it', async () => {
  const { host, hold, commands, ready } = fixture();
  await host.startSource(entry('a'), config);
  const pcm = hold('pcm-b'), plan = hold('plan-b');
  await host.prepareQueue(1, [entry('b')], 'a');
  const signals = await Promise.all([pcm.started, plan.started]);
  try {
    await host.prepareQueue(1, [entry('c')], 'a', [], true);
    expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
    await ready('c');
    expect(commands.filter(c => c.cmd === 'load').map(c => c.token.split('#')[0])).toEqual(['entry-a', 'entry-c']);
  } finally { pcm.release(); plan.release(); }
});

it('reloads fresh metadata on Previous instead of spreading the retired deck into the new one', async () => {
  const { host, ready, titles } = fixture();
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b')], 'a');
  await ready('b');
  await host.command('nexttrack', 'immediate');
  titles.set('a', 'Refreshed title');
  await host.command('previoustrack');
  expect(host.state().currentTrack).toMatchObject({ title: 'Refreshed title', trackId: 'a' });
  expect(host.state().queue?.map(e => e.trackId)).toEqual(['a', 'b']);
});

it('uses the primed PCM window for an unchanged first cue and still honors later need events', async () => {
  const { host, files, commands, ready } = fixture();
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b')], 'a');
  await ready('b');
  const { deck, token } = commands.find(c => c.cmd === 'load' && c.deck === 1);
  const chunks = () => files.filter(f => f.token === token).map(f => f.chunk);
  expect(chunks()).toEqual(Array.from({ length: Math.ceil(3 * config.sampleRate / CHUNK_FRAMES) }, (_, i) => i));
  host.onEvent({ type: 'need', deck, token, chunks: [1] });
  await vi.waitFor(() => expect(chunks().filter(n => n === 1)).toHaveLength(2));
});

it('preserves a pending load when only the queue tail changed', async () => {
  const { host, commands, ready, hold } = fixture();
  await host.startSource(entry('a'), config);
  const pcm = hold('pcm-b');
  await host.prepareQueue(1, [entry('b'), entry('c')], 'a');
  const signal = await pcm.started;
  await host.prepareQueue(1, [entry('b'), entry('d')], 'a', [], true);
  pcm.release();
  await ready('b');
  expect(signal.aborted).toBe(false);
  expect(commands.filter(c => c.cmd === 'load' && c.deck === 1)).toHaveLength(1);
  expect(host.state().queue?.map(e => e.trackId)).toEqual(['a', 'b', 'd']);
});

it('cancels a manual plan for a removed track without consuming another skip', async () => {
  const { host, commands, ready, hold } = fixture();
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b')], 'a');
  await ready('b');
  const mix = hold('/api/automix/mix-now');
  const manual = host.command('mixnow');
  const signal = await mix.started;
  try {
    await host.prepareQueue(1, [entry('c')], 'a', [], true);
    expect(signal.aborted).toBe(true);
    await ready('c');
    await manual;
    expect(commands.filter(c => c.cmd === 'start')).toHaveLength(1);
  } finally { mix.release(); await manual; }
});

it('ignores EOF from the outgoing source while its replacement is buffering', async () => {
  const { host, commands, ready, hold } = fixture();
  const first = await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b')], 'a');
  await ready('b');
  const pcm = hold('pcm-x');
  const next = host.startSource(entry('x'), config);
  await pcm.started;
  host.onEvent({ type: 'ended', deck: 0, token: first.queueToken! });
  pcm.release();
  await next;
  expect(host.state()).toMatchObject({ entryId: 'entry-x', playing: true, ended: false });
  expect(commands.filter(c => c.cmd === 'start').map(c => c.token.split('#')[0])).toEqual(['entry-a', 'entry-x']);
});

it.each(['nexttrack', 'mixnow'])('lets a second Next interrupt %s planning without skipping past its target', async action => {
  const { host, commands, ready, hold } = fixture();
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b'), entry('c')], 'a');
  await ready('b');
  const mix = hold('/api/automix/mix-now');
  const first = host.command(action);
  const signal = await mix.started;
  const second = host.command('nexttrack');
  try {
    expect(signal.aborted).toBe(true);
    await Promise.all([first, second]);
    expect(host.state().entryId).toBe('entry-b');
    expect(commands.filter(c => c.cmd === 'start').map(c => c.token.split('#')[0])).toEqual(['entry-a', 'entry-b']);
  } finally { mix.release(); await Promise.all([first, second]); }
});

it('lets an explicit immediate skip interrupt the settings read for a normal Next', async () => {
  const { host, commands, ready, hold } = fixture();
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b'), entry('c')], 'a');
  await ready('b');
  const settings = hold('/api/settings');
  const first = host.command('nexttrack');
  const signal = await settings.started;
  const second = host.command('nexttrack', 'immediate');
  try {
    expect(signal.aborted).toBe(true);
    await Promise.all([first, second]);
    expect(host.state().entryId).toBe('entry-b');
    expect(commands.filter(c => c.cmd === 'start').map(c => c.token.split('#')[0])).toEqual(['entry-a', 'entry-b']);
  } finally { settings.release(); await Promise.all([first, second]); }
});

it('preserves both ordinary Next presses when Mix on Next is off', async () => {
  const { host, commands, ready, hold } = fixture({ mixOnNext: false });
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b'), entry('c')], 'a');
  await ready('b');
  const settings = hold('/api/settings');
  const first = host.command('nexttrack');
  const signal = await settings.started;
  const second = host.command('nexttrack');
  settings.release();
  await Promise.all([first, second]);
  expect(signal.aborted).toBe(false);
  expect(host.state().entryId).toBe('entry-c');
  expect(commands.filter(c => c.cmd === 'start').map(c => c.token.split('#')[0])).toEqual(['entry-a', 'entry-b', 'entry-c']);
});

it('primes the actual cue when the plan enters B later than its initial PCM window', async () => {
  const { host, files, commands, ready } = fixture({ bEntry: 6 });
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b')], 'a');
  await ready('b');
  const { token } = commands.find(c => c.cmd === 'load' && c.deck === 1);
  const first = Math.floor((6 * config.sampleRate - 4096) / CHUNK_FRAMES);
  const chunks = files.filter(f => f.token === token).map(f => f.chunk);
  expect(chunks).toContain(0);
  expect(chunks).toContain(first);
  expect(chunks).toContain(first + Math.ceil(3 * config.sampleRate / CHUNK_FRAMES) - 1);
});

it('does not reuse a progressive source as a complete PCM window', async () => {
  const { host, files, commands, ready } = fixture({ progressive: true });
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b')], 'a');
  await ready('b');
  const { token } = commands.find(c => c.cmd === 'load' && c.deck === 1);
  const chunks = files.filter(f => f.token === token).map(f => f.chunk);
  expect(chunks).toHaveLength(2 * Math.ceil(3 * config.sampleRate / CHUNK_FRAMES));
});

it('keeps rapid Previous commands in the same queue session', async () => {
  const { host, ready } = fixture();
  await host.startSource(entry('a'), config);
  await host.prepareQueue(1, [entry('b'), entry('c')], 'a');
  await ready('b');
  await Promise.all([host.command('nexttrack', 'immediate'), host.command('nexttrack', 'immediate')]);
  expect(host.state().entryId).toBe('entry-c');
  await Promise.all([host.command('previoustrack'), host.command('previoustrack')]);
  expect(host.state().entryId).toBe('entry-a');
  expect(host.state().queue?.map(e => e.trackId)).toEqual(['a', 'b', 'c']);
});
