import { useEffect, useMemo } from 'react';
import { PuzzlePiece } from '@phosphor-icons/react';
import { fmtTime } from '../lib/format.ts';
import { isLocalCssValue, isSafeCssVar, sanitizeScopedCss } from '../lib/player-custom.ts';
import {
  clearPluginRuntimeState,
  renderPluginTemplate,
  setPluginRuntimeState,
  setPluginUnsafeScripts,
  usePluginRuntime,
  usePlugins,
  usePluginUnsafeScripts,
  type MoraPlugin,
  type PluginWidgetSlot,
} from '../lib/plugins.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { useRoomStore } from '../store/room.ts';

const PLUGIN_STYLE_ID = 'mora-plugin-css';
const PLUGIN_VAR_STYLE_ID = 'mora-plugin-vars';

interface SandboxTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  bpm: number | null;
  key: string | null;
  duration: number;
  reaction: number;
}

function snapTrack(): SandboxTrack | null {
  const st = useApp.getState();
  const id = st.player.queue[st.player.index]?.trackId;
  const t = id ? trackOf(id) : undefined;
  if (!t) return null;
  return {
    id: t.id,
    title: t.title,
    artist: t.artist,
    album: t.album,
    bpm: t.analysis?.bpm ?? null,
    key: t.analysis?.keyName ?? t.analysis?.camelot ?? null,
    duration: t.duration,
    reaction: t.reaction,
  };
}

function snapPlayer() {
  const p = useApp.getState().player;
  return {
    status: p.status,
    position: p.position,
    duration: p.duration,
    volume: p.volume,
    queueLength: p.queue.length,
  };
}

function snapRoom() {
  const r = useRoomStore.getState();
  if (!r.room) return null;
  return {
    code: r.room.code,
    membersCount: r.room.members.length,
    queueCount: r.room.queue.length,
    isHost: !!r.membership?.hostToken,
  };
}

function runPluginScript(plugin: MoraPlugin, applyVar: (k: string, v: string) => void): () => void {
  const cleanups: Array<() => void> = [];
  let disposed = false;

  const trackListeners = new Set<(track: SandboxTrack | null) => void>();
  const tickListeners = new Set<(player: ReturnType<typeof snapPlayer>) => void>();

  let lastTrackId = snapTrack()?.id ?? null;
  let lastPosBucket = -1;
  let lastStatus = useApp.getState().player.status;

  const unsubApp = useApp.subscribe((state) => {
    if (disposed) return;
    const tid = state.player.queue[state.player.index]?.trackId ?? null;
    if (tid !== lastTrackId) {
      lastTrackId = tid;
      const track = snapTrack();
      for (const fn of trackListeners) {
        try { fn(track); } catch (err) {
          setPluginRuntimeState(plugin.id, { error: (err as Error)?.message ?? String(err) });
        }
      }
    }
    const bucket = Math.floor(state.player.position);
    if (bucket !== lastPosBucket || state.player.status !== lastStatus) {
      lastPosBucket = bucket;
      lastStatus = state.player.status;
      const snap = snapPlayer();
      for (const fn of tickListeners) {
        try { fn(snap); } catch (err) {
          setPluginRuntimeState(plugin.id, { error: (err as Error)?.message ?? String(err) });
        }
      }
    }
  });
  cleanups.push(unsubApp);

  const api = {
    getTrack: snapTrack,
    getPlayer: snapPlayer,
    getRoom: snapRoom,
    onTrackChange: (fn: (track: SandboxTrack | null) => void) => {
      if (typeof fn !== 'function') return () => {};
      trackListeners.add(fn);
      return () => { trackListeners.delete(fn); };
    },
    onPlaybackTick: (fn: (player: ReturnType<typeof snapPlayer>) => void) => {
      if (typeof fn !== 'function') return () => {};
      tickListeners.add(fn);
      return () => { tickListeners.delete(fn); };
    },
    toast: (text: string, kind: 'info' | 'success' | 'error' = 'info') => {
      useApp.getState().toast(String(text).slice(0, 180), kind === 'info' ? undefined : kind);
    },
    play: () => { void controller.resume(); },
    pause: () => { controller.pause(); },
    toggle: () => { controller.toggle(); },
    next: () => { void controller.nextTrack(); },
    prev: () => { void controller.prevTrack(); },
    seek: (sec: number) => {
      if (typeof sec === 'number' && Number.isFinite(sec)) controller.seek(sec);
    },
    setVolume: (v: number) => {
      if (typeof v === 'number' && Number.isFinite(v)) controller.setVolume(Math.max(0, Math.min(1, v)));
    },
    setWidgetText: (text: string) => {
      if (disposed) return;
      setPluginRuntimeState(plugin.id, { widgetText: String(text).slice(0, 400) });
    },
    setCssVar: (name: string, value: string) => {
      if (disposed) return;
      if (typeof name !== 'string' || !/^--[a-zA-Z0-9_-]+$/.test(name) || !isSafeCssVar(name)) return;
      const v = typeof value === 'string' ? value.trim() : '';
      if (v && (v.length >= 240 || !isLocalCssValue(v) || /[;{}<>]/.test(v))) return;
      applyVar(name, v);
    },
    storage: {
      get: (key: string): string | null => {
        if (typeof localStorage === 'undefined') return null;
        try { return localStorage.getItem(`mora.plugin.${plugin.id}.${String(key).slice(0, 64)}`); } catch { return null; }
      },
      set: (key: string, val: string): void => {
        if (typeof localStorage === 'undefined') return;
        try { localStorage.setItem(`mora.plugin.${plugin.id}.${String(key).slice(0, 64)}`, String(val).slice(0, 4000)); } catch { /* ignore quota */ }
      },
    },
    setInterval: (fn: () => void, ms: number) => {
      if (typeof fn !== 'function') return 0;
      const safeMs = Math.max(250, Number.isFinite(ms) ? ms : 1000);
      const id = window.setInterval(() => {
        if (disposed) return;
        try { fn(); } catch (err) {
          setPluginRuntimeState(plugin.id, { error: (err as Error)?.message ?? String(err) });
        }
      }, safeMs);
      cleanups.push(() => window.clearInterval(id));
      return id;
    },
    setTimeout: (fn: () => void, ms: number) => {
      if (typeof fn !== 'function') return 0;
      const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0);
      const id = window.setTimeout(() => {
        if (disposed) return;
        try { fn(); } catch (err) {
          setPluginRuntimeState(plugin.id, { error: (err as Error)?.message ?? String(err) });
        }
      }, safeMs);
      cleanups.push(() => window.clearTimeout(id));
      return id;
    },
  };

  try {
    // Shadow browser/network globals so plugin scripts run inside the `api` sandbox only.
    const runner = new Function(
      'api',
      'window',
      'document',
      'globalThis',
      'self',
      'fetch',
      'XMLHttpRequest',
      'WebSocket',
      'localStorage',
      'sessionStorage',
      'eval',
      'Function',
      `"use strict";\n${plugin.script}`,
    );
    runner(
      api,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    setPluginRuntimeState(plugin.id, { error: null });
  } catch (err) {
    const rawMsg = (err as Error)?.message ?? String(err);
    const friendly = /unsafe-eval|Content Security Policy/i.test(rawMsg)
      ? 'CSP блокирует запуск JS — перезагрузите окно MORA, чтобы применить небезопасный режим.'
      : rawMsg;
    setPluginRuntimeState(plugin.id, { error: friendly });
  }

  return () => {
    disposed = true;
    for (const cleanup of cleanups) {
      try { cleanup(); } catch { /* ignore */ }
    }
    clearPluginRuntimeState(plugin.id);
  };
}

/** Hosts CSS injection and sandboxed JS execution for all enabled MORA plugins. */
export function PluginRuntimeHost() {
  const plugins = usePlugins();
  const unsafeScripts = usePluginUnsafeScripts();
  const enabledKey = useMemo(
    () => plugins.filter((p) => p.enabled).map((p) => `${p.id}:${p.version}:${p.css ?? ''}:${p.script ?? ''}`).join('\n---\n'),
    [plugins],
  );

  useEffect(() => {
    if (typeof fetch !== 'function') return;
    let alive = true;
    fetch('/api/desktop/plugin-unsafe-mode')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { enabled?: unknown } | null) => {
        if (alive && typeof data?.enabled === 'boolean') {
          setPluginUnsafeScripts(data.enabled);
        }
      })
      .catch(() => { /* ignore when desktop route unavailable */ });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const enabled = plugins.filter((p) => p.enabled);

    let cssEl = document.getElementById(PLUGIN_STYLE_ID) as HTMLStyleElement | null;
    if (!cssEl) {
      cssEl = document.createElement('style');
      cssEl.id = PLUGIN_STYLE_ID;
      document.head.appendChild(cssEl);
    }

    const cssParts: string[] = [];
    const rootParts: string[] = [];
    for (const p of enabled) {
      if (!p.css) continue;
      const { scoped, rootTokens } = sanitizeScopedCss(p.css);
      if (rootTokens) rootParts.push(rootTokens);
      if (scoped) cssParts.push(scoped);
    }
    cssEl.textContent = [
      rootParts.join('\n'),
      cssParts.length ? `@scope (#root, [data-mora-app-overlay]) {\n${cssParts.join('\n')}\n}` : '',
    ].filter(Boolean).join('\n');

    let varEl = document.getElementById(PLUGIN_VAR_STYLE_ID) as HTMLStyleElement | null;
    if (!varEl) {
      varEl = document.createElement('style');
      varEl.id = PLUGIN_VAR_STYLE_ID;
      document.head.appendChild(varEl);
    }
    const dynamicVars = new Map<string, string>();
    const syncVarSheet = () => {
      if (!varEl) return;
      if (dynamicVars.size === 0) {
        varEl.textContent = '';
        return;
      }
      const body = [...dynamicVars.entries()].map(([k, v]) => `${k}: ${v};`).join('\n');
      varEl.textContent = `:root[data-mora-personalized] {\n${body}\n}\n:root {\n${body}\n}`;
    };

    const disposers: Array<() => void> = [];
    for (const p of enabled) {
      if (!p.script) continue;
      if (!unsafeScripts) {
        setPluginRuntimeState(p.id, {
          error: 'Выполнение JS-скриптов отключено. Включите «Небезопасный режим» во вкладке «Плагины».',
        });
        continue;
      }
      const dispose = runPluginScript(p, (name, value) => {
        if (!value) dynamicVars.delete(name);
        else dynamicVars.set(name, value);
        syncVarSheet();
      });
      disposers.push(dispose);
    }

    return () => {
      for (const dispose of disposers) dispose();
      dynamicVars.clear();
      syncVarSheet();
    };
  }, [enabledKey, unsafeScripts]); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}

/** Renders live plugin widgets for a given mount slot (`player`, `home`, `player-bar`). */
export function PluginWidgets({ slot, onNavigate }: { slot: PluginWidgetSlot; onNavigate?: () => void }) {
  const plugins = usePlugins();
  const runtime = usePluginRuntime();
  const widgets = plugins.filter((p) => p.enabled && p.widget?.slot === slot);

  const trackId = useApp((s) => s.player.queue[s.player.index]?.trackId ?? null);
  const track = trackId ? trackOf(trackId) : undefined;
  const status = useApp((s) => s.player.status);
  const position = useApp((s) => s.player.position);
  const duration = useApp((s) => s.player.duration);
  const room = useRoomStore((s) => s.room);

  if (widgets.length === 0) return null;

  const pct = duration > 0 ? `${Math.min(100, Math.max(0, Math.round((position / duration) * 100)))}%` : '0%';
  const vars: Record<string, string> = {
    title: track?.title || '—',
    artist: track?.artist || '—',
    album: track?.album || '—',
    bpm: track?.analysis?.bpm ? String(Math.round(track.analysis.bpm)) : '—',
    key: track?.analysis?.keyName || track?.analysis?.camelot || '—',
    status,
    time: fmtTime(position),
    duration: fmtTime(duration),
    progress: pct,
    roomCode: room?.code || '—',
    roomMembers: room ? String(room.members.length) : '0',
    queueCount: room ? String(room.queue.length) : '0',
    liked: track && track.reaction > 0 ? 'да' : 'нет',
  };

  return (
    <div className={`mora-plugin-slot is-${slot}`}>
      {widgets.map((plugin) => {
        const w = plugin.widget!;
        const liveText = runtime[plugin.id]?.widgetText;
        const body = liveText !== undefined ? liveText : renderPluginTemplate(w.template, vars);
        const content = (
          <>
            <span className="mora-plugin-title">
              <PuzzlePiece size={13} weight="duotone" aria-hidden="true" />
              {w.title || plugin.name}
            </span>
            {body && <span className="mora-plugin-body">{body}</span>}
          </>
        );
        return w.href ? (
          <a
            key={plugin.id}
            href={w.href}
            className="mora-plugin-widget is-link"
            data-plugin-id={plugin.id}
            onClick={onNavigate}
          >
            {content}
          </a>
        ) : (
          <div key={plugin.id} className="mora-plugin-widget" data-plugin-id={plugin.id}>
            {content}
          </div>
        );
      })}
    </div>
  );
}
