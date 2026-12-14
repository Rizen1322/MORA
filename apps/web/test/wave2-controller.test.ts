import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHUNK_FRAMES, DEFAULT_AUTOMIX_SETTINGS, planRequestedTransition, planTransition } from '@automix/core';
import { PlayerController, type QueueEntry } from '../src/audio/controller.ts';
import { api, type Track } from '../src/lib/api.ts';

const bridge = vi.hoisted(() => ({ nativeMix: undefined as Record<string, unknown> | undefined }));
vi.mock('../src/lib/desktop.ts', () => ({ desktop: bridge }));
vi.mock('../src/audio/engine.worklet.ts?worker&url', () => ({ default: '/engine.js' }));
vi.mock('../src/lib/api.ts', async (original) => {
  const actual = await original<typeof import('../src/lib/api.ts')>();
  return {
    ...actual,
    api: {
      plan: vi.fn(),
      mixNow: vi.fn(),
      prepare: vi.fn(),
      focus: vi.fn(),
      saveQueue: vi.fn(),
      startPlay: vi.fn(),
      endPlay: vi.fn(),
      logTransition: vi.fn(),
      rateTransition: vi.fn(),
      queue: vi.fn(),
      yandexWave: vi.fn(),
      waveNext: vi.fn(),
      yandexFeedback: vi.fn(),
    },
  };
});

function setupWeb() {
  const tracks = new Map(['a', 'b', 'c'].map((id) => [id, { id, title: id, duration: 180, status: 'ok', analysis: {} } as Track]));
  const controller = new PlayerController((id) => tracks.get(id), vi.fn());
  const postMessage = vi.fn();
  const slot = {
    deck: 0,
    token: 'a-token',
    entryId: 'a-entry',
    trackId: 'a',
    totalFrames: 180 * 48000,
    abort: new AbortController(),
    pending: [] as number[],
    inflight: 0,
    fed: new Set([0]),
    fetching: new Set<number>(),
    failed: null,
    vocals: { pending: [] as number[], inflight: 0, fed: new Set<number>(), fetching: new Set<number>(), failed: null as string | null },
  };
  const queue: QueueEntry[] = ['a', 'b', 'c'].map((id) => ({ entryId: `${id}-entry`, trackId: id, origin: 'user' }));
  const h = controller as unknown as {
    current: typeof slot;
    slots: (typeof slot | null)[];
    node: { port: { postMessage: typeof postMessage } };
    next: { slot: typeof slot; entry: QueueEntry; plan: ReturnType<typeof planTransition>; pending: string[]; styleOverride?: string } | null;
    saveTimer: ReturnType<typeof setTimeout> | null;
  };
  h.node = { port: { postMessage } };
  h.current = slot;
  h.slots = [slot, null];
  controller.state = {
    ...controller.state,
    queue,
    index: 0,
    position: 20,
    context: { type: 'queue', label: 'Очередь' },
    status: 'playing',
  };
  return { controller, h, postMessage };
}

const basePlan = (to = 'b', from = 'a') => ({
  plan: planTransition(
    { id: from, duration: 180, mixingAllowed: true, analysis: null },
    { id: to, duration: 180, mixingAllowed: true, analysis: null },
    DEFAULT_AUTOMIX_SETTINGS,
  ),
  cached: false,
  pending: [],
});

const requestedPlan = (to = 'b', position = 20, from = 'a', style?: string) => {
  const plan = planRequestedTransition(
    { id: from, duration: 180, mixingAllowed: true, analysis: null },
    { id: to, duration: 180, mixingAllowed: true, analysis: null },
    position,
    DEFAULT_AUTOMIX_SETTINGS,
  );
  if (style) {
    plan.debug = { ...plan.debug, djLab: { style } };
  }
  return { plan };
};

describe('Wave 2 controller mixNow and overrideNextStyle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridge.nativeMix = undefined;
    vi.mocked(api.plan).mockImplementation(async (from, to, edgeOrStyle, style) => {
      const p = basePlan(to, from);
      const chosen = typeof edgeOrStyle === 'string' ? edgeOrStyle : style;
      if (chosen) p.plan.debug = { ...p.plan.debug, djLab: { style: chosen } };
      return p;
    });
    vi.mocked(api.mixNow).mockImplementation(async (from, to, position, style) => requestedPlan(to, position, from, style));
    vi.mocked(api.prepare).mockResolvedValue({ totalFrames: 180 * 48000, complete: true, analysis: 'done' });
    vi.mocked(api.focus).mockResolvedValue(undefined);
    vi.mocked(api.saveQueue).mockResolvedValue(undefined);
    vi.mocked(api.startPlay).mockResolvedValue({ id: 1 });
    vi.mocked(api.endPlay).mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(CHUNK_FRAMES * 8 * 4) }));
    vi.stubGlobal('navigator', {});
  });

  afterEach(() => {
    bridge.nativeMix = undefined;
    vi.unstubAllGlobals();
  });

  it('mixNow triggers a musical transition even when instantNext (mixOnNext=false) is set and forwards style', async () => {
    const { controller, h, postMessage } = setupWeb();
    try {
      controller.instantNext = true;
      await controller.mixNow('spotify-4bar-s-drop');

      expect(api.mixNow).toHaveBeenCalledWith('a', 'b', 20, 'spotify-4bar-s-drop');
      expect((controller.state.nextPlan?.debug?.djLab as { style?: string } | undefined)?.style).toBe('spotify-4bar-s-drop');
      expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ cmd: 'arm' }), expect.any(Array));
    } finally {
      if (h.saveTimer) clearTimeout(h.saveTimer);
    }
  });

  it('overrideNextStyle replans upcoming transition with selected style and locks styleOverride', async () => {
    const { controller, h, postMessage } = setupWeb();
    try {
      await controller.overrideNextStyle('space-reverb-wash');

      expect(api.plan).toHaveBeenCalledWith('a', 'b', 'space-reverb-wash');
      expect((controller.state.nextPlan?.debug?.djLab as { style?: string } | undefined)?.style).toBe('space-reverb-wash');
      expect(h.next?.styleOverride).toBe('space-reverb-wash');
      expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ cmd: 'arm' }), expect.any(Array));
    } finally {
      if (h.saveTimer) clearTimeout(h.saveTimer);
    }
  });

  it('mixNow forwards command to desktop nativeMix when native engine is active', async () => {
    const cmdSpy = vi.fn(async () => ({ active: true, playing: true, index: 0, position: 10, duration: 180 }));
    bridge.nativeMix = { command: cmdSpy };
    vi.stubGlobal('window', {
      automixDesktop: bridge,
      moraNativePlayback: { mix: bridge.nativeMix },
    });
    const tracks = new Map(['a', 'b'].map((id) => [id, { id, title: id, duration: 180, status: 'ok', analysis: {} } as Track]));
    const controller = new PlayerController((id) => tracks.get(id), vi.fn());
    await controller.mixNow('beat-gate-cut');

    expect(cmdSpy).toHaveBeenCalledWith('mixnow', { style: 'beat-gate-cut' });
  });

  it('overrideNextStyle forwards overridestyle command to desktop nativeMix and applies returned nextPlan', async () => {
    const plan = basePlan('b', 'a').plan;
    plan.debug = { ...plan.debug, djLab: { style: 'spotify-4bar-s-drop', name: 'Spotify: S-кривая (4 такта)' } };
    const transition = {
      planId: plan.id,
      fromToken: 'a-token',
      toToken: 'b-token',
      triggerFrame: Math.round(plan.aExit * 48000),
      entryFrame: Math.round(plan.bEntry * 48000),
      durationFrames: Math.round(plan.duration * 48000),
      gapFrames: 0,
      swapFrame: Math.round(plan.swapAt * 48000),
      bDelayFrames: 0,
      lanes: [],
    };
    const cmdSpy = vi.fn(async () => ({
      active: true,
      playing: true,
      index: 0,
      position: 20,
      duration: 180,
      entryId: 'a-entry',
      currentTrack: { entryId: 'a-entry', trackId: 'a', title: 'a', artist: '', totalFrames: 180 * 48000, gainDb: 0 },
      nextTrack: { entryId: 'b-entry', trackId: 'b', title: 'b', artist: '', totalFrames: 180 * 48000, gainDb: 0, plan, transition },
    }));
    bridge.nativeMix = { command: cmdSpy };
    vi.stubGlobal('window', {
      automixDesktop: bridge,
      moraNativePlayback: { mix: bridge.nativeMix },
    });
    const tracks = new Map(['a', 'b'].map((id) => [id, { id, title: id, duration: 180, status: 'ok', analysis: {} } as Track]));
    const controller = new PlayerController((id) => tracks.get(id), vi.fn());
    const queue: QueueEntry[] = ['a', 'b'].map((id) => ({ entryId: `${id}-entry`, trackId: id, origin: 'user' }));
    const h = controller as unknown as { nativeAt: number; saveTimer: ReturnType<typeof setTimeout> | null };
    h.nativeAt = 0;
    controller.state = { ...controller.state, queue, index: 0, position: 20, duration: 180, status: 'playing' };
    try {
      await controller.overrideNextStyle('spotify-4bar-s-drop');

      expect(cmdSpy).toHaveBeenCalledWith('overridestyle', { style: 'spotify-4bar-s-drop' });
      expect((controller.state.nextPlan?.debug?.djLab as { style?: string } | undefined)?.style).toBe('spotify-4bar-s-drop');
    } finally {
      if (h.saveTimer) clearTimeout(h.saveTimer);
    }
  });

  it('clears waveLoading when online startDesktopStation is superseded by Yandex wave', async () => {
    let releaseOnline!: () => void;
    const startStation = vi.fn(async (station: { kind: string }) => {
      if (station.kind === 'online') {
        await new Promise<void>((resolve) => { releaseOnline = resolve; });
      }
      return {
        active: true,
        playing: true,
        index: 0,
        position: 0,
        duration: 180,
        sampleRate: 48000,
        queueToken: 'yandex-tok',
        entryId: 'y-1',
        queue: [{ entryId: 'y-1', trackId: 'a', origin: 'yandex' }],
        context: { type: 'yandex-wave', label: 'Моя волна Яндекса' },
        station: { kind: 'yandex' },
        currentTrack: { entryId: 'y-1', trackId: 'a', title: 'a', artist: '', totalFrames: 180 * 48000, gainDb: 0 },
      };
    });
    bridge.nativeMix = { startStation, state: vi.fn(async () => ({ active: true, playing: true, index: 0, position: 0, duration: 180, sampleRate: 48000 })) };
    vi.stubGlobal('window', {
      automixDesktop: bridge,
      moraNativePlayback: { mix: bridge.nativeMix },
    });
    const tracks = new Map([['a', { id: 'a', title: 'a', duration: 180, status: 'ok', analysis: {} } as Track]]);
    const controller = new PlayerController((id) => tracks.get(id), vi.fn());
    const h = controller as unknown as { ensureEngine: () => Promise<void>; nativePoll: () => void; saveTimer: ReturnType<typeof setTimeout> | null };
    h.ensureEngine = vi.fn(async () => {});
    h.nativePoll = vi.fn();
    try {
      const online = controller.startDesktopStation({ kind: 'online' });
      await vi.waitFor(() => expect(releaseOnline).toBeDefined());
      expect(controller.state.waveLoading).toBe(true);
      expect(controller.state.waveLoadingSource).toBe('online');

      await controller.startDesktopStation({ kind: 'yandex' });
      expect(controller.state.waveLoading).toBe(false);
      expect(controller.state.waveLoadingSource).toBeNull();
      expect(controller.state.context?.type).toBe('yandex-wave');

      releaseOnline();
      await online;
      expect(controller.state.waveLoading).toBe(false);
    } finally {
      if (h.saveTimer) clearTimeout(h.saveTimer);
    }
  });
});
