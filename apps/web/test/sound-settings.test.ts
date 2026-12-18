import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTOMIX_SETTINGS, sanitizeSound } from '@automix/core';
import { api, type AppSettings } from '../src/lib/api.ts';
import { useApp, controller } from '../src/store/app.ts';
import { listeningModes, listeningTone, readListeningMode, sameMode } from '../src/lib/listening-modes.ts';

vi.mock('../src/audio/engine.worklet.ts?worker&url', () => ({ default: '/engine.js' }));
vi.mock('../src/lib/api.ts', async (original) => ({ ...await original<typeof import('../src/lib/api.ts')>(), api: { saveSettings: vi.fn(), settings: vi.fn() } }));
vi.mock('../src/lib/desktop.ts', () => ({ desktop: { getSettings: async () => ({ audio: {
  tone: { enabled: false, gains: Array(10).fill(0), preampDb: 0, autoHeadroom: false, balance: 0, mono: false, reverbMix: 0 },
  playback: { speed: 1, semitones: 0 }, outputDevice: 'desktop-device',
} }) } }));
const settings = (): AppSettings => ({ automix: { ...DEFAULT_AUTOMIX_SETTINGS }, wave: { mood: 'any', diversity: 'balanced' }, ui: { showDiagnostics: false }, sound: sanitizeSound(undefined) });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('sound settings persistence', () => {
  it('partially compensates room attenuation before limiting and respects the preamp ceiling', () => {
    const tone = { ...settings().sound.tone, enabled: true, preampDb: -3 };
    const room = listeningModes[4];
    expect(listeningTone(tone, room).preampDb).toBeCloseTo(-.68, 2);
    expect(listeningTone({ ...tone, preampDb: 5 }, room).preampDb).toBe(6);
    expect(listeningTone(tone, listeningModes[0]).preampDb).toBe(-3);
    expect(listeningTone(tone, null)).toBe(tone);
  });
  it('switches modes without overwriting the personal sound profile or reviving disabled EQ', async () => {
    const saved = settings();
    saved.sound.playback = { speed: .96, semitones: 1 };
    saved.sound.tone = { ...saved.sound.tone, enabled: false, mono: true, gains: Array(10).fill(5), reverbMix: .1 };
    useApp.setState({ settings: saved, listeningMode: null });
    const tone = vi.spyOn(controller, 'setTone');
    const playback = vi.spyOn(controller, 'setPlayback');
    const choose = useApp.getState().setListeningMode;
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k), removeItem: (k: string) => storage.delete(k),
      setItem: (k: string, value: string) => storage.set(k, value),
    });
    try {
      for (const preset of listeningModes) {
        expect(Math.abs(preset.speed - 2 ** (preset.semitones / 12))).toBeLessThan(.005);
        choose(preset);
        expect(sameMode(readListeningMode(), preset)).toBe(true);
      }
      const custom = { ...listeningModes[1], reverbMix: .2 };
      choose(custom);
      vi.mocked(api.settings).mockResolvedValueOnce(saved);
      await useApp.getState().loadSettings();
      expect(tone).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, mono: false, gains: Array(10).fill(0), reverbMix: .2 }));
      expect(playback).toHaveBeenLastCalledWith(custom);
      expect(useApp.getState().settings?.sound.playback.speed).toBe(.96);
      choose(null);
      expect(readListeningMode()).toBeNull();
      expect(tone).toHaveBeenLastCalledWith(saved.sound.tone);
      expect(playback).toHaveBeenLastCalledWith(saved.sound.playback);
    } finally { vi.unstubAllGlobals(); useApp.setState({ listeningMode: null }); }
  });
  it('keeps the saved equalizer instead of the stale desktop audio mirror', async () => {
    const saved = settings();
    saved.sound.tone = { ...saved.sound.tone, enabled: true, gains: [6, 4, 0, 0, 0, 0, 0, 0, 0, 0], preampDb: -3 };
    useApp.setState({ settings: null });
    vi.mocked(api.settings).mockResolvedValueOnce(saved);
    const tone = vi.spyOn(controller, 'setTone');
    await useApp.getState().loadSettings();
    expect(useApp.getState().settings?.sound.tone).toEqual(saved.sound.tone);
    expect(tone).toHaveBeenLastCalledWith(saved.sound.tone);
    expect(controller.outputDevice).toBe('desktop-device');
  });
  it('applies native settings changes to playback without writing them back', async () => {
    const initial = settings(); useApp.setState({ settings: initial });
    const updated = { ...initial, automix: { ...initial.automix, enabled: false, mixOnNext: false } };
    vi.mocked(api.settings).mockResolvedValueOnce(updated);
    const changed = vi.spyOn(controller, 'onSettingsChanged');
    const saves = vi.mocked(api.saveSettings).mock.calls.length;
    await useApp.getState().loadSettings();
    expect(useApp.getState().settings?.automix.enabled).toBe(false);
    expect(controller.instantNext).toBe(true);
    expect(changed).toHaveBeenCalledWith(updated.automix.loudnessTarget);
    expect(api.saveSettings).toHaveBeenCalledTimes(saves);
  });
  it('does not let a settings refresh undo a live sound edit', async () => {
    vi.useFakeTimers(); const initial = settings(); useApp.setState({ settings: initial });
    let resolve!: (value: AppSettings) => void;
    vi.mocked(api.settings).mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const refresh = useApp.getState().loadSettings();
    await Promise.resolve(); await Promise.resolve();
    useApp.getState().setPlayback({ speed: 1.2, semitones: 3 });
    resolve(initial); await refresh;
    expect(useApp.getState().settings?.sound.playback).toEqual({ speed: 1.2, semitones: 3 });
  });
  it('does not let an earlier settings reply revert live speed and tone changes', async () => {
    vi.useFakeTimers(); const initial = settings(); useApp.setState({ settings: initial });
    const playback = vi.spyOn(controller, 'setPlayback');
    let resolve!: (value: AppSettings) => void;
    vi.mocked(api.saveSettings).mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const save = useApp.getState().saveSettings({ ui: { showDiagnostics: true } });
    await Promise.resolve(); await Promise.resolve();
    useApp.getState().setPlayback({ speed: 1.2, semitones: 3 });
    useApp.getState().setTone({ ...initial.sound.tone, enabled: true, reverbMix: .2 });
    resolve({ ...initial, ui: { showDiagnostics: true } }); await save;
    expect(useApp.getState().settings?.sound.playback).toEqual({ speed: 1.2, semitones: 3 });
    expect(useApp.getState().settings?.sound.tone.reverbMix).toBe(.2);
    expect(playback).toHaveBeenLastCalledWith({ speed: 1.2, semitones: 3 });
  });
  it('serializes writes so the server finishes with the newest sound settings', async () => {
    useApp.setState({ settings: settings() });
    let resolve!: (value: AppSettings) => void;
    vi.mocked(api.saveSettings).mockReturnValueOnce(new Promise(r => { resolve = r; })).mockImplementationOnce(async value => value as AppSettings);
    const first = useApp.getState().saveSettings({ ui: { showDiagnostics: true } });
    await Promise.resolve(); await Promise.resolve();
    const latest = { ...useApp.getState().settings!.sound, playback: { speed: .8, semitones: -3 } };
    const second = useApp.getState().saveSettings({ sound: latest });
    expect(api.saveSettings).toHaveBeenCalledTimes(1);
    resolve({ ...settings(), ui: { showDiagnostics: true } }); await first; await second;
    expect(api.saveSettings).toHaveBeenCalledTimes(2);
    expect(useApp.getState().settings?.sound.playback).toEqual(latest.playback);
  });
});
