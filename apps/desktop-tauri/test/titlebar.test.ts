import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

it('routes window controls and drags only empty title-bar areas', async () => {
  const listeners = new Map<string, (e: any) => void>();
  const invoke = vi.fn().mockResolvedValue(null);
  class Element {
    constructor(private bar: boolean, private interactive = false) {}
    closest(selector: string) {
      if (selector === '.titlebar, .fp-top') return this.bar;
      return this.interactive;
    }
  }
  const window: any = { __TAURI_INTERNALS__: { invoke }, addEventListener() {} };
  let compact = false;
  const document = { cookie: '', documentElement: { classList: { contains: () => compact } }, addEventListener: (type: string, callback: (e: any) => void) => listeners.set(type, callback) };
  const script = readFileSync(new URL('../bridge.js', import.meta.url), 'utf8');
  vm.runInNewContext(script, { window, document, location: { origin: 'http://127.0.0.1:__MORA_PORT__' }, Element, EventSource: class {}, setTimeout: () => 0, clearTimeout: () => {} });
  const down = (target: unknown, button = 0, detail = 1) => listeners.get('mousedown')!({ target, button, detail, preventDefault() {} });
  down(new Element(true));
  down(new Element(true), 0, 2);
  compact = true;
  down(new Element(true), 0, 2);
  compact = false;
  down(new Element(true, true));
  down(new Element(false));
  down(new Element(true), 2);
  down(null);
  expect(invoke.mock.calls.map(call => call[1].action)).toEqual(['window-drag', 'window-maximize', 'window-drag']);
  for (const action of ['minimize', 'maximize', 'close']) await window.automixDesktop.windowCommand(action);
  expect(invoke.mock.calls.slice(3).map(call => call[1].action)).toEqual(['window-minimize', 'window-maximize', 'window-close']);
});

it('exports playlist JSON through the save dialog and propagates backend failures', async () => {
  const invoke = vi.fn().mockResolvedValue(true);
  const backup = { format: 'mora-playlists', tracks: [], playlists: [{ name: 'Test', tracks: [] }] };
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(backup)));
  const window: any = { __TAURI_INTERNALS__: { invoke }, addEventListener() {} };
  vm.runInNewContext(readFileSync(new URL('../bridge.js', import.meta.url), 'utf8'), {
    window, document: { cookie: '', addEventListener() {} }, location: { origin: 'http://127.0.0.1:__MORA_PORT__' },
    fetch: fetcher, EventSource: class {}, setTimeout: () => 0, clearTimeout() {},
  });
  expect(await window.automixDesktop.exportPlaylists('a&b')).toBe(true);
  expect(fetcher.mock.calls[0][0]).toBe('/api/backup/playlists?playlist=a%26b');
  expect(invoke).toHaveBeenCalledWith('desktop_action', { action: 'save-export', value: { name: 'MORA-playlist.json', contents: JSON.stringify(backup) } });
  fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Export failed' }), { status: 500 }));
  await expect(window.automixDesktop.exportPlaylists()).rejects.toThrow('Export failed');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('passes postcards to the native save dialog and preserves cancellation and write errors', async () => {
  const invoke = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('Write failed'));
  const window: any = { __TAURI_INTERNALS__: { invoke }, addEventListener() {} };
  vm.runInNewContext(readFileSync(new URL('../bridge.js', import.meta.url), 'utf8'), {
    window, document: { cookie: '', addEventListener() {} }, location: { origin: 'http://127.0.0.1:__MORA_PORT__' },
    fetch: vi.fn(), EventSource: class {}, setTimeout: () => 0, clearTimeout() {},
  });
  const save = () => window.automixDesktop.savePostcard('Track', '<html>Test</html>');
  expect(await save()).toBe(false);
  expect(invoke).toHaveBeenCalledWith('desktop_action', { action: 'save-postcard', value: { title: 'Track', contents: '<html>Test</html>' } });
  expect(await save()).toBe(true);
  await expect(save()).rejects.toThrow('Write failed');
  invoke.mockResolvedValueOnce(true);
  expect(await window.automixDesktop.savePostcardVideo('Track', 'rgba', 'wav')).toBe(true);
  expect(invoke).toHaveBeenLastCalledWith('desktop_action', { action: 'save-postcard', value: { title: 'Track', frame: 'rgba', contents: 'wav' } });
});

it('keeps control events connected while the hidden window drops waveform traffic', () => {
  const streams: EventSource[] = [];
  class EventSource {
    onmessage?: (message: { data: string }) => void;
    close = vi.fn();
    constructor(readonly url: string) { streams.push(this); }
  }
  const window: any = { addEventListener() {} };
  const visibilityListeners: (() => void)[] = [];
  const document = { hidden: true, addEventListener: (type: string, callback: () => void) => {
    if (type === 'visibilitychange') visibilityListeners.push(callback);
  } };
  vm.runInNewContext(readFileSync(new URL('../bridge.js', import.meta.url), 'utf8'), {
    window, document, location: { origin: 'http://127.0.0.1:__MORA_PORT__' },
    EventSource, setTimeout: () => 0, clearTimeout() {},
  });
  const listen = vi.fn();
  const unsubscribe = window.automixDesktop.onAudio(listen);
  expect(streams.map(stream => stream.url)).toEqual(['/api/desktop/audio-events?stream=control']);
  document.hidden = false;
  visibilityListeners.forEach(listener => listener());
  expect(streams).toHaveLength(1);
  window.automixDesktop.setWaveformEnabled(true);
  expect(streams[1].url).toBe('/api/desktop/audio-events?stream=waveform');
  streams[1].onmessage?.({ data: '{"type":"waveform","samples":[0]}' });
  expect(listen).toHaveBeenLastCalledWith({ type: 'waveform', samples: [0] });
  document.hidden = true;
  visibilityListeners.forEach(listener => listener());
  expect(streams[1].close).toHaveBeenCalledOnce();
  expect(streams[0].close).not.toHaveBeenCalled();
  streams[0].onmessage?.({ data: '{"type":"ended"}' });
  expect(listen).toHaveBeenLastCalledWith({ type: 'ended' });
  unsubscribe();
});
