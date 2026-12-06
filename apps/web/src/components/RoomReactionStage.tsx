import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRoomStore } from '../store/room.ts';
import { RoomReactionIcon } from './RoomReactionIcon.tsx';

interface FlyingParticle {
  id: string;
  emoji: string;
  from: string;
  xPct: number;
  swayPx: number;
  rotDeg: number;
  durationMs: number;
  scale: number;
  showLabel: boolean;
}

interface MegaEffect {
  id: string;
  emoji: string;
  durationMs: number;
}

type LocalListener = (emoji: string, from: string) => void;
const localListeners = new Set<LocalListener>();
const pendingOptimistic: { key: string; expiresAt: number }[] = [];
const MAX_PARTICLES = 45;
const COMBO_WINDOW_MS = 3200;
const COMBO_THRESHOLD = 5;
const MEGA_DURATION_MS = 5200;
const MEGA_COOLDOWN_MS = 5200;

/** Fires an instant local reaction burst while queuing an echo-dedup token. */
export function emitLocalReactionBurst(emoji: string, from: string): void {
  const now = Date.now();
  pendingOptimistic.push({ key: `${from}|${emoji}`, expiresAt: now + 2600 });
  if (pendingOptimistic.length > 48) {
    pendingOptimistic.splice(0, pendingOptimistic.length - 48);
  }
  for (const fn of localListeners) fn(emoji, from);
}

function consumeOptimistic(emoji: string, from: string): boolean {
  const now = Date.now();
  while (pendingOptimistic.length && pendingOptimistic[0].expiresAt < now) {
    pendingOptimistic.shift();
  }
  const exactKey = `${from}|${emoji}`;
  const idx = pendingOptimistic.findIndex((p) => p.key === exactKey && p.expiresAt >= now);
  if (idx >= 0) {
    pendingOptimistic.splice(idx, 1);
    return true;
  }
  return false;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (document.documentElement.dataset.motion === 'reduced') return true;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function renderMegaVisual(m: MegaEffect) {
  switch (m.emoji) {
    case '🔥':
      return (
        <div className="room-mega-fire" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-fire-bed" />
          {Array.from({ length: 14 }, (_, i) => (
            <span
              key={i}
              className="room-mega-flame"
              style={{
                left: `${i * 7.2 + (i % 2) * 1.5}%`,
                animationDelay: `${(i % 5) * -180}ms`,
                ['--fl-scale' as string]: `${0.78 + (i % 4) * 0.22}`,
              }}
            />
          ))}
          {Array.from({ length: 18 }, (_, i) => (
            <span
              key={`e-${i}`}
              className="room-mega-ember"
              style={{
                left: `${4 + i * 5.3}%`,
                animationDelay: `${(i % 7) * 260}ms`,
              }}
            />
          ))}
        </div>
      );

    case '❤️':
      return (
        <div className="room-mega-heart" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-heart-vignette" />
          <div className="room-mega-heart-ring is-1" />
          <div className="room-mega-heart-ring is-2" />
          {Array.from({ length: 14 }, (_, i) => (
            <span
              key={i}
              className="room-mega-spark is-rose"
              style={{
                left: `${6 + i * 6.8}%`,
                animationDelay: `${(i % 5) * 220}ms`,
              }}
            />
          ))}
        </div>
      );

    case '👏':
      return (
        <div className="room-mega-clap" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-beam is-left" />
          <div className="room-mega-beam is-right" />
          {Array.from({ length: 20 }, (_, i) => (
            <span
              key={i}
              className="room-mega-confetti is-gold"
              style={{
                left: `${3 + i * 4.8}%`,
                animationDelay: `${(i % 6) * 210}ms`,
              }}
            />
          ))}
        </div>
      );

    case '🤯':
      return (
        <div className="room-mega-mind" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-shock is-1" />
          <div className="room-mega-shock is-2" />
          <div className="room-mega-shock is-3" />
        </div>
      );

    case '🎧':
      return (
        <div className="room-mega-vibe" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-eq-bed" />
          <div className="room-mega-eq">
            {Array.from({ length: 28 }, (_, i) => (
              <span
                key={i}
                className="room-mega-eq-bar"
                style={{
                  animationDelay: `${(i % 7) * -140}ms`,
                  animationDuration: `${480 + (i % 5) * 110}ms`,
                }}
              />
            ))}
          </div>
        </div>
      );

    case '😭':
      return (
        <div className="room-mega-rain" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-rain-mist" />
          {Array.from({ length: 26 }, (_, i) => (
            <span
              key={i}
              className="room-mega-drop"
              style={{
                left: `${2 + i * 3.8}%`,
                animationDelay: `${(i % 8) * -220}ms`,
              }}
            />
          ))}
        </div>
      );

    case '💃':
      return (
        <div className="room-mega-dance" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-laser is-a" />
          <div className="room-mega-laser is-b" />
          <div className="room-mega-laser is-c" />
          {Array.from({ length: 22 }, (_, i) => (
            <span
              key={i}
              className={`room-mega-confetti is-disco-${i % 3}`}
              style={{
                left: `${3 + i * 4.4}%`,
                animationDelay: `${(i % 7) * 190}ms`,
              }}
            />
          ))}
        </div>
      );

    case '⚡':
      return (
        <div className="room-mega-bolt" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-bolt-flash" />
          <svg className="room-mega-bolt-svg is-left" viewBox="0 0 120 260" fill="none" aria-hidden="true">
            <path d="M74 6L28 112H62L38 252L96 126H61L74 6Z" stroke="#FFE97D" strokeWidth="4" strokeLinejoin="round" fill="rgba(255,222,89,0.22)" />
          </svg>
          <svg className="room-mega-bolt-svg is-right" viewBox="0 0 120 260" fill="none" aria-hidden="true">
            <path d="M48 8L92 108H58L80 250L24 128H59L48 8Z" stroke="#FFE97D" strokeWidth="4" strokeLinejoin="round" fill="rgba(255,222,89,0.22)" />
          </svg>
        </div>
      );

    default:
      return (
        <div className="room-mega-mind" style={{ ['--mega-dur' as string]: `${m.durationMs}ms` }}>
          <div className="room-mega-shock is-1" />
        </div>
      );
  }
}

export function RoomReactionStage() {
  const room = useRoomStore((s) => s.room);
  const [particles, setParticles] = useState<FlyingParticle[]>([]);
  const [megaEffects, setMegaEffects] = useState<MegaEffect[]>([]);
  const seenIds = useRef(new Set<string>());
  const initializedCode = useRef<string | null>(null);
  const lastSpawnAt = useRef(0);
  const comboHits = useRef(new Map<string, number[]>());
  const megaCooldown = useRef(new Map<string, number>());
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const triggerMegaIfReady = useCallback((emoji: string) => {
    const now = Date.now();
    const list = (comboHits.current.get(emoji) ?? []).filter((t) => now - t <= COMBO_WINDOW_MS);
    list.push(now);
    comboHits.current.set(emoji, list);

    if (list.length < COMBO_THRESHOLD) return;
    const lastMega = megaCooldown.current.get(emoji) ?? 0;
    if (now - lastMega < MEGA_COOLDOWN_MS) return;

    megaCooldown.current.set(emoji, now);
    comboHits.current.set(emoji, []);
    const id = `mega-${emoji}-${now}-${Math.random().toString(36).slice(2, 6)}`;
    setMegaEffects((prev) => [...prev.filter((m) => m.emoji !== emoji), { id, emoji, durationMs: MEGA_DURATION_MS }]);
    const timer = setTimeout(() => {
      setMegaEffects((prev) => prev.filter((m) => m.id !== id));
    }, MEGA_DURATION_MS + 160);
    timers.current.push(timer);
  }, []);

  const spawnBurst = useCallback((emoji: string, from: string) => {
    if (prefersReducedMotion()) return;
    const now = Date.now();
    const rapid = now - lastSpawnAt.current < 450;
    lastSpawnAt.current = now;
    const count = rapid ? 2 : 1;
    const baseX = 10 + Math.random() * 78;
    const created: FlyingParticle[] = [];

    for (let i = 0; i < count; i++) {
      const durationMs = 2400 + Math.round(Math.random() * 900);
      const id = `${now}-${Math.random().toString(36).slice(2, 8)}-${i}`;
      created.push({
        id,
        emoji,
        from,
        xPct: Math.max(6, Math.min(92, baseX + (i === 0 ? 0 : (Math.random() - 0.5) * 14))),
        swayPx: Math.round((Math.random() - 0.5) * 86),
        rotDeg: Math.round((Math.random() - 0.5) * 32),
        durationMs,
        scale: i === 0 ? 0.95 + Math.random() * 0.35 : 0.72 + Math.random() * 0.25,
        showLabel: i === 0 && !!from,
      });
      const timer = setTimeout(() => {
        setParticles((prev) => prev.filter((p) => p.id !== id));
      }, durationMs + 120);
      timers.current.push(timer);
    }

    setParticles((prev) => [...prev, ...created].slice(-MAX_PARTICLES));
    triggerMegaIfReady(emoji);
  }, [triggerMegaIfReady]);

  useEffect(() => {
    localListeners.add(spawnBurst);
    return () => {
      localListeners.delete(spawnBurst);
    };
  }, [spawnBurst]);

  useEffect(() => () => {
    for (const t of timers.current) clearTimeout(t);
    timers.current = [];
  }, []);

  useEffect(() => {
    if (!room) {
      initializedCode.current = null;
      seenIds.current.clear();
      return;
    }
    const reactions = room.reactions ?? [];
    if (initializedCode.current !== room.code) {
      initializedCode.current = room.code;
      seenIds.current = new Set(reactions.map((r) => r.id));
      return;
    }
    for (const r of reactions) {
      if (seenIds.current.has(r.id)) continue;
      seenIds.current.add(r.id);
      if (seenIds.current.size > 200) {
        const first = seenIds.current.values().next().value;
        if (first) seenIds.current.delete(first);
      }
      if (consumeOptimistic(r.emoji, r.from)) continue;
      spawnBurst(r.emoji, r.from);
    }
  }, [room, spawnBurst]);

  if ((!particles.length && !megaEffects.length) || typeof document === 'undefined') return null;

  return createPortal(
    <div className="room-reaction-stage" aria-hidden="true">
      {megaEffects.length > 0 && (
        <div className="room-mega-layer">
          {megaEffects.map((m) => (
            <div key={m.id} className="room-mega-wrap">
              {renderMegaVisual(m)}
            </div>
          ))}
        </div>
      )}
      {particles.map((p) => (
        <div
          key={p.id}
          className="room-flying-reaction"
          style={{
            left: `${p.xPct}%`,
            ['--rx-sway' as string]: `${p.swayPx}px`,
            ['--rx-rot' as string]: `${p.rotDeg}deg`,
            ['--rx-scale' as string]: String(p.scale),
            ['--rx-dur' as string]: `${p.durationMs}ms`,
          }}
        >
          <span className="room-flying-emoji"><RoomReactionIcon emoji={p.emoji} size={38} /></span>
          {p.showLabel && <span className="room-flying-from">{p.from}</span>}
        </div>
      ))}
    </div>,
    document.body,
  );
}
