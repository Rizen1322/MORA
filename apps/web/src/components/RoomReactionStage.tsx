import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRoomStore } from '../store/room.ts';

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

type LocalListener = (emoji: string, from: string) => void;
const localListeners = new Set<LocalListener>();
const pendingOptimistic: { key: string; expiresAt: number }[] = [];
const MAX_PARTICLES = 45;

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

export function RoomReactionStage() {
  const room = useRoomStore((s) => s.room);
  const [particles, setParticles] = useState<FlyingParticle[]>([]);
  const seenIds = useRef(new Set<string>());
  const initializedCode = useRef<string | null>(null);
  const lastSpawnAt = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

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
  }, []);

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

  if (!particles.length || typeof document === 'undefined') return null;

  return createPortal(
    <div className="room-reaction-stage" aria-hidden="true">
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
          <span className="room-flying-emoji">{p.emoji}</span>
          {p.showLabel && <span className="room-flying-from">{p.from}</span>}
        </div>
      ))}
    </div>,
    document.body,
  );
}
