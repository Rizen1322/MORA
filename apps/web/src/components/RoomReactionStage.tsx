import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePlayerCustom } from '../lib/player-custom.ts';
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
  startedAt: number;
  durationMs: number;
}

type LocalListener = (emoji: string, from: string) => void;
const localListeners = new Set<LocalListener>();
const pendingOptimistic: { key: string; expiresAt: number }[] = [];
const MAX_PARTICLES = 45;
const COMBO_WINDOW_MS = 3200;
const COMBO_THRESHOLD = 5;
const MEGA_DURATION_MS = 5200;
const MEGA_GLOBAL_COOLDOWN_MS = 10_000;

const MEGA_LABELS: Record<string, string> = {
  '🔥': 'Огонь в зале',
  '❤️': 'Море любви',
  '👏': 'Бурные овации',
  '🤯': 'Взрыв мозга',
  '🎧': 'Полное погружение',
  '😭': 'До мурашек',
  '💃': 'Танцпол открыт',
  '⚡': 'Чистая энергия',
};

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

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function envelopeAlpha(elapsedMs: number, durationMs: number): number {
  const fadeIn = Math.min(1, elapsedMs / 360);
  const remaining = durationMs - elapsedMs;
  const fadeOut = remaining < 950 ? clamp(remaining / 950, 0, 1) : 1;
  return clamp(fadeIn * fadeOut, 0, 1);
}

function traceHeartPath(ctx: CanvasRenderingContext2D, r: number): void {
  ctx.beginPath();
  ctx.moveTo(0, r * 0.86);
  ctx.bezierCurveTo(-r * 1.18, r * 0.14, -r * 1.08, -r * 0.78, 0, -r * 0.28);
  ctx.bezierCurveTo(r * 1.08, -r * 0.78, r * 1.18, r * 0.14, 0, r * 0.86);
  ctx.closePath();
}

function traceDiamondPath(ctx: CanvasRenderingContext2D, rx: number, ry: number): void {
  ctx.beginPath();
  ctx.moveTo(0, -ry);
  ctx.lineTo(rx, 0);
  ctx.lineTo(0, ry);
  ctx.lineTo(-rx, 0);
  ctx.closePath();
}

interface BoltBranch {
  points: { x: number; y: number }[];
  width: number;
}

interface BoltStrike {
  branches: BoltBranch[];
  bornAt: number;
  lifeMs: number;
  hue: 'cyan' | 'violet';
}

function subdivideBolt(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  displace: number,
): { x: number; y: number }[] {
  let pts = [{ x: x1, y: y1 }, { x: x2, y: y2 }];
  let disp = displace;
  for (let step = 0; step < 5; step++) {
    const next: { x: number; y: number }[] = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const mx = (a.x + b.x) * 0.5 + (Math.random() - 0.5) * disp;
      const my = (a.y + b.y) * 0.5 + (Math.random() - 0.5) * disp * 0.55;
      next.push({ x: mx, y: my }, b);
    }
    pts = next;
    disp *= 0.52;
  }
  return pts;
}

function createBoltStrike(W: number, H: number, bornAt: number): BoltStrike {
  const fromLeft = Math.random() < 0.5;
  const startX = fromLeft ? W * (0.08 + Math.random() * 0.34) : W * (0.58 + Math.random() * 0.34);
  const endX = clamp(startX + (Math.random() - 0.5) * W * 0.26, W * 0.05, W * 0.95);
  const endY = H * (0.48 + Math.random() * 0.42);
  const trunk = subdivideBolt(startX, -12, endX, endY, Math.min(W, H) * 0.14);
  const branches: BoltBranch[] = [{ points: trunk, width: 3.4 }];
  const forkCount = 2 + Math.floor(Math.random() * 3);
  for (let f = 0; f < forkCount; f++) {
    const idx = clamp(Math.floor(trunk.length * (0.25 + Math.random() * 0.5)), 2, trunk.length - 3);
    const origin = trunk[idx];
    const dir = fromLeft ? 1 : -1;
    const fx = origin.x + (dir * 0.35 + (Math.random() - 0.5)) * W * 0.18;
    const fy = origin.y + H * (0.12 + Math.random() * 0.22);
    branches.push({
      points: subdivideBolt(origin.x, origin.y, fx, Math.min(H * 0.96, fy), Math.min(W, H) * 0.06),
      width: 1.7,
    });
  }
  return {
    branches,
    bornAt,
    lifeMs: 360 + Math.random() * 140,
    hue: Math.random() < 0.55 ? 'cyan' : 'violet',
  };
}

function MegaEffectCanvas({ mega }: { mega: MegaEffect }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof window === 'undefined') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const syncSize = () => {
      width = Math.max(320, window.innerWidth);
      height = Math.max(240, window.innerHeight);
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    };
    syncSize();
    window.addEventListener('resize', syncSize);

    // Per-effect simulation state
    const fireWisps = Array.from({ length: 135 }, () => ({
      x: Math.random() * width,
      y: height - Math.random() * 110,
      vx: (Math.random() - 0.5) * 32,
      vy: -(90 + Math.random() * 195),
      r: 20 + Math.random() * 44,
      age: Math.random(),
      life: 0.75 + Math.random() * 0.95,
      phase: Math.random() * Math.PI * 2,
      freq: 3.5 + Math.random() * 4.5,
    }));
    const fireEmbers = Array.from({ length: 78 }, () => ({
      x: Math.random() * width,
      y: height - Math.random() * height * 0.35,
      vx: (Math.random() - 0.5) * 60,
      vy: -(130 + Math.random() * 240),
      size: 1.5 + Math.random() * 2.8,
      age: Math.random(),
      life: 1.1 + Math.random() * 1.4,
      phase: Math.random() * Math.PI * 2,
    }));

    const hearts = Array.from({ length: 48 }, () => {
      const z = 0.34 + Math.random() * 0.66;
      return {
        x: width * (0.14 + Math.random() * 0.72),
        y: height + 30 + Math.random() * height * 0.8,
        vx: (Math.random() - 0.5) * 44,
        vy: -(115 + Math.random() * 145) * (0.55 + z * 0.55),
        z,
        size: 16 + Math.random() * 22,
        rotY: Math.random() * Math.PI * 2,
        rotYSpeed: (Math.random() < 0.5 ? -1 : 1) * (1.8 + Math.random() * 2.6),
        tiltZ: (Math.random() - 0.5) * 0.38,
        swayPhase: Math.random() * Math.PI * 2,
        tone: Math.random(),
      };
    });
    const heartSparks = Array.from({ length: 40 }, () => ({
      x: width * (0.15 + Math.random() * 0.7),
      y: height + Math.random() * height * 0.7,
      vy: -(140 + Math.random() * 160),
      phase: Math.random() * Math.PI * 2,
      r: 1.5 + Math.random() * 2.4,
    }));

    const confettiColors = ['#fff5cc', '#facc15', '#fbbf24', '#fb923c', '#ff6b8b'];
    const goldConfetti = Array.from({ length: 110 }, () => ({
      x: Math.random() * width,
      y: -height * Math.random(),
      vx: (Math.random() - 0.5) * 48,
      vy: 130 + Math.random() * 210,
      w: 7 + Math.random() * 9,
      h: 11 + Math.random() * 12,
      rx: Math.random() * Math.PI * 2,
      ry: Math.random() * Math.PI * 2,
      rz: Math.random() * Math.PI * 2,
      vrx: (Math.random() - 0.5) * 7.5,
      vry: (Math.random() - 0.5) * 8.5,
      vrz: (Math.random() - 0.5) * 4.5,
      phase: Math.random() * Math.PI * 2,
      color: confettiColors[Math.floor(Math.random() * confettiColors.length)],
    }));

    const warpColors = ['#7df9ff', '#a78bfa', '#ff6b8b', '#4ade9a', '#ffffff'];
    const warpStars = Array.from({ length: 185 }, () => {
      const angle = Math.random() * Math.PI * 2;
      const dist = 0.08 + Math.random() * 0.85;
      const z = 0.1 + Math.random() * 1.3;
      return {
        x: Math.cos(angle) * dist,
        y: Math.sin(angle) * dist,
        z,
        prevZ: z,
        speed: 0.55 + Math.random() * 0.95,
        color: warpColors[Math.floor(Math.random() * warpColors.length)],
        thickness: 1.1 + Math.random() * 1.9,
      };
    });

    const eqCount = 46;
    const eqVals = new Float32Array(eqCount).fill(0.08);
    const eqPeaks = new Float32Array(eqCount).fill(0.1);
    const eqPeakVel = new Float32Array(eqCount).fill(0);

    const rainDrops = Array.from({ length: 165 }, (_, idx) => {
      const layer = idx % 3; // 0 far, 1 mid, 2 near
      return {
        x: Math.random() * (width + 140),
        y: Math.random() * height,
        layer,
        speed: layer === 0 ? 520 : layer === 1 ? 820 : 1180,
        len: layer === 0 ? 22 : layer === 1 ? 38 : 58,
      };
    });
    const splashDroplets: { x: number; y: number; vx: number; vy: number; life: number }[] = [];
    const splashRipples: { x: number; y: number; rx: number; alpha: number }[] = [];

    const danceColors = ['#ff4f87', '#4ade9a', '#60a5fa', '#facc15', '#ffffff'];
    const discoShards = Array.from({ length: 72 }, () => ({
      x: Math.random() * width,
      y: Math.random() * height * 0.9,
      vx: (Math.random() - 0.5) * 32,
      vy: 65 + Math.random() * 110,
      size: 6 + Math.random() * 8,
      spin: Math.random() * Math.PI * 2,
      vspin: (Math.random() < 0.5 ? -1 : 1) * (2.5 + Math.random() * 4.5),
      color: danceColors[Math.floor(Math.random() * danceColors.length)],
    }));

    const bolts: BoltStrike[] = [createBoltStrike(width, height, 0)];
    let nextBoltMs = 340;
    const plasmaSparks: { x: number; y: number; vx: number; vy: number; age: number; life: number; cyan: boolean }[] = [];

    let lastTs = performance.now();
    let rafId = 0;

    const frame = (nowTs: number) => {
      const dt = clamp((nowTs - lastTs) / 1000, 0.004, 0.05);
      lastTs = nowTs;
      const elapsedMs = Date.now() - mega.startedAt;
      const t = elapsedMs / 1000;
      const env = envelopeAlpha(elapsedMs, mega.durationMs);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      if (env > 0.005) {
        ctx.save();
        ctx.globalAlpha = env;

        switch (mega.emoji) {
          case '🔥': {
            // Heat floor wash
            const bedGrad = ctx.createLinearGradient(0, height - 220, 0, height);
            bedGrad.addColorStop(0, 'rgba(255, 72, 24, 0)');
            bedGrad.addColorStop(0.55, 'rgba(255, 82, 24, 0.24)');
            bedGrad.addColorStop(1, 'rgba(255, 138, 36, 0.48)');
            ctx.fillStyle = bedGrad;
            ctx.fillRect(0, height - 220, width, 220);

            ctx.globalCompositeOperation = 'lighter';
            for (const p of fireWisps) {
              p.age += dt;
              if (p.age >= p.life) {
                p.age = 0;
                p.x = Math.random() * width;
                p.y = height + 16;
                p.vx = (Math.random() - 0.5) * 34;
                p.vy = -(95 + Math.random() * 195);
                p.r = 22 + Math.random() * 44;
              }
              const u = p.age / p.life;
              const curl = Math.sin(t * p.freq + p.phase) * 44;
              p.x += (p.vx + curl) * dt;
              p.y += p.vy * (1 - u * 0.28) * dt;
              const rad = p.r * (1.08 - u * 0.72);
              const alpha = Math.sin(u * Math.PI) * 0.52;
              if (alpha <= 0.01 || rad <= 2) continue;

              const g = ctx.createRadialGradient(p.x, p.y, rad * 0.08, p.x, p.y, rad);
              if (u < 0.28) {
                g.addColorStop(0, `rgba(255, 248, 198, ${alpha})`);
                g.addColorStop(0.45, `rgba(255, 168, 46, ${alpha * 0.78})`);
                g.addColorStop(1, 'rgba(220, 48, 22, 0)');
              } else {
                g.addColorStop(0, `rgba(255, 138, 36, ${alpha * 0.85})`);
                g.addColorStop(0.5, `rgba(224, 46, 26, ${alpha * 0.55})`);
                g.addColorStop(1, 'rgba(120, 18, 12, 0)');
              }
              ctx.fillStyle = g;
              ctx.beginPath();
              ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
              ctx.fill();
            }

            // Glowing sparks
            for (const e of fireEmbers) {
              e.age += dt;
              if (e.age >= e.life) {
                e.age = 0;
                e.x = Math.random() * width;
                e.y = height - Math.random() * 30;
                e.vx = (Math.random() - 0.5) * 70;
                e.vy = -(145 + Math.random() * 240);
              }
              const u = e.age / e.life;
              const swirl = Math.sin(t * 5 + e.phase) * 65;
              const nx = e.x + (e.vx + swirl) * dt;
              const ny = e.y + e.vy * dt;
              const alpha = (1 - u) * (0.6 + 0.4 * Math.sin(t * 14 + e.phase));
              ctx.strokeStyle = `rgba(255, 224, 120, ${alpha})`;
              ctx.lineWidth = e.size * (1 - u * 0.5);
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.moveTo(e.x, e.y);
              ctx.lineTo(nx, ny);
              ctx.stroke();
              e.x = nx;
              e.y = ny;
            }
            break;
          }

          case '❤️': {
            // Soft warm romantic vignette at bottom/edges
            const vig = ctx.createRadialGradient(
              width * 0.5, height * 0.65, height * 0.15,
              width * 0.5, height * 0.55, Math.max(width, height) * 0.72,
            );
            vig.addColorStop(0, 'rgba(248, 43, 94, 0)');
            vig.addColorStop(1, 'rgba(248, 43, 94, 0.22)');
            ctx.fillStyle = vig;
            ctx.fillRect(0, 0, width, height);

            // Sparkle motes
            ctx.globalCompositeOperation = 'lighter';
            for (const s of heartSparks) {
              s.y += s.vy * dt;
              if (s.y < -20) {
                s.y = height + Math.random() * 140;
                s.x = width * (0.12 + Math.random() * 0.76);
              }
              const sx = s.x + Math.sin(t * 2.4 + s.phase) * 28;
              const a = 0.35 + 0.45 * Math.sin(t * 6 + s.phase);
              ctx.fillStyle = `rgba(255, 190, 212, ${Math.max(0, a)})`;
              ctx.save();
              ctx.translate(sx, s.y);
              traceDiamondPath(ctx, s.r * 1.4, s.r * 1.4);
              ctx.fill();
              ctx.restore();
            }

            // 3D depth-sorted rotating glossy hearts
            ctx.globalCompositeOperation = 'source-over';
            const sorted = [...hearts].sort((a, b) => a.z - b.z);
            for (const h of sorted) {
              h.y += h.vy * dt;
              h.x += (h.vx + Math.sin(t * 1.8 + h.swayPhase) * 26) * dt;
              h.rotY += h.rotYSpeed * dt;
              if (h.y < -80) {
                h.y = height + 40 + Math.random() * 120;
                h.x = width * (0.12 + Math.random() * 0.76);
              }
              const scaleX = Math.cos(h.rotY);
              const absSx = Math.abs(scaleX);
              const r = h.size * h.z;
              const depthAlpha = clamp(0.45 + h.z * 0.55, 0.35, 1);

              ctx.save();
              ctx.translate(h.x, h.y);
              ctx.rotate(h.tiltZ + Math.sin(t * 2 + h.swayPhase) * 0.08);
              ctx.globalAlpha = env * depthAlpha;

              // Subtle shadow/extrusion rim for 3D thickness when rotating
              if (absSx < 0.75) {
                ctx.save();
                ctx.translate((scaleX >= 0 ? -1 : 1) * 2.6 * h.z, 1.5 * h.z);
                ctx.scale(Math.max(0.08, absSx), 1);
                traceHeartPath(ctx, r);
                ctx.fillStyle = 'rgba(130, 12, 48, 0.85)';
                ctx.fill();
                ctx.restore();
              }

              ctx.scale(Math.max(0.07, absSx), 1);
              traceHeartPath(ctx, r);
              const grad = ctx.createLinearGradient(-r, -r * 0.7, r, r * 0.85);
              if (h.tone > 0.5) {
                grad.addColorStop(0, '#ff85a9');
                grad.addColorStop(0.5, '#f82b5e');
                grad.addColorStop(1, '#9d113b');
              } else {
                grad.addColorStop(0, '#ffa3c0');
                grad.addColorStop(0.45, '#ff4575');
                grad.addColorStop(1, '#be123c');
              }
              ctx.fillStyle = grad;
              ctx.fill();

              // Crisp glossy highlight on front lobes
              if (absSx > 0.28) {
                ctx.fillStyle = `rgba(255, 255, 255, ${0.34 * absSx})`;
                ctx.beginPath();
                ctx.ellipse(-r * 0.36, -r * 0.22, r * 0.22, r * 0.13, -0.45, 0, Math.PI * 2);
                ctx.fill();
              }
              ctx.restore();
            }
            break;
          }

          case '👏': {
            // Sweeping stage spotlight beams
            ctx.globalCompositeOperation = 'lighter';
            const beams = [
              { ox: width * 0.14, oy: -40, angle: Math.sin(t * 1.35) * 0.26 + 0.14, spread: 0.24, c: '255, 224, 130' },
              { ox: width * 0.86, oy: -40, angle: -Math.sin(t * 1.15) * 0.26 - 0.14, spread: 0.24, c: '255, 198, 92' },
              { ox: width * 0.5, oy: -50, angle: Math.cos(t * 0.95) * 0.18, spread: 0.2, c: '255, 244, 200' },
            ];
            for (const b of beams) {
              const reach = height * 1.25;
              const xL = b.ox + Math.sin(b.angle - b.spread) * reach;
              const xR = b.ox + Math.sin(b.angle + b.spread) * reach;
              const g = ctx.createLinearGradient(b.ox, 0, (xL + xR) * 0.5, height);
              g.addColorStop(0, `rgba(${b.c}, 0.26)`);
              g.addColorStop(0.55, `rgba(${b.c}, 0.08)`);
              g.addColorStop(1, `rgba(${b.c}, 0)`);
              ctx.fillStyle = g;
              ctx.beginPath();
              ctx.moveTo(b.ox - 24, b.oy);
              ctx.lineTo(b.ox + 24, b.oy);
              ctx.lineTo(xR, reach);
              ctx.lineTo(xL, reach);
              ctx.closePath();
              ctx.fill();
            }

            // 3D tumbling metallic gold confetti
            ctx.globalCompositeOperation = 'source-over';
            for (const c of goldConfetti) {
              c.y += c.vy * dt;
              c.x += (c.vx + Math.sin(t * 3.1 + c.phase) * 52) * dt;
              c.rx += c.vrx * dt;
              c.ry += c.vry * dt;
              c.rz += c.vrz * dt;
              if (c.y > height + 30) {
                c.y = -24;
                c.x = Math.random() * width;
              }
              const sx = Math.cos(c.ry);
              const sy = Math.cos(c.rx);
              const glint = Math.abs(sx * sy);
              ctx.save();
              ctx.translate(c.x, c.y);
              ctx.rotate(c.rz);
              ctx.scale(Math.abs(sx) < 0.09 ? 0.09 : sx, Math.abs(sy) < 0.09 ? 0.09 : sy);
              ctx.fillStyle = glint > 0.84 ? '#ffffff' : c.color;
              ctx.fillRect(-c.w * 0.5, -c.h * 0.5, c.w, c.h);
              ctx.restore();
            }
            break;
          }

          case '🤯': {
            const cx = width * 0.5;
            const cy = height * 0.48;
            const fov = Math.min(width, height) * 0.62;

            // Subtle chromatic core glow
            ctx.globalCompositeOperation = 'lighter';
            const pulse = 0.55 + 0.45 * Math.sin(t * 4.5);
            const coreGrad = ctx.createRadialGradient(cx, cy, 4, cx, cy, fov * 0.55);
            coreGrad.addColorStop(0, `rgba(167, 139, 250, ${0.18 * pulse})`);
            coreGrad.addColorStop(0.5, `rgba(255, 79, 135, ${0.09 * pulse})`);
            coreGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
            ctx.fillStyle = coreGrad;
            ctx.fillRect(0, 0, width, height);

            // Perspective 3D warp starfield
            for (const st of warpStars) {
              st.prevZ = st.z;
              st.z -= st.speed * dt;
              if (st.z <= 0.03) {
                st.z = 1.25 + Math.random() * 0.25;
                st.prevZ = st.z;
              }
              const x1 = cx + (st.x / st.prevZ) * fov;
              const y1 = cy + (st.y / st.prevZ) * fov;
              const x2 = cx + (st.x / st.z) * fov;
              const y2 = cy + (st.y / st.z) * fov;
              const alpha = clamp(1.15 - st.z * 0.78, 0.1, 1);

              ctx.strokeStyle = st.color;
              ctx.globalAlpha = env * alpha;
              ctx.lineWidth = st.thickness * clamp(1.5 - st.z * 0.8, 0.4, 2.2);
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.moveTo(x1, y1);
              ctx.lineTo(x2, y2);
              ctx.stroke();
            }

            // Refracting chromatic rings
            for (let i = 0; i < 3; i++) {
              const phase = ((t * 0.62 + i * 0.33) % 1);
              const radius = phase * Math.max(width, height) * 0.68;
              ctx.globalAlpha = env * (1 - phase) * 0.42;
              ctx.strokeStyle = i === 0 ? '#a78bfa' : i === 1 ? '#60efff' : '#ff6b8b';
              ctx.lineWidth = 2.5 * (1 - phase * 0.5);
              ctx.beginPath();
              ctx.arc(cx, cy, radius, 0, Math.PI * 2);
              ctx.stroke();
            }
            break;
          }

          case '🎧': {
            const barZoneW = width * 0.92;
            const startX = width * 0.04;
            const slotW = barZoneW / eqCount;
            const barW = Math.max(4, slotW * 0.64);
            const baseY = height - 42;
            const maxBarH = Math.min(185, height * 0.26);

            // Jade stage floor glow
            const glowGrad = ctx.createLinearGradient(0, baseY - maxBarH, 0, height);
            glowGrad.addColorStop(0, 'rgba(74, 222, 154, 0)');
            glowGrad.addColorStop(0.75, 'rgba(74, 222, 154, 0.16)');
            glowGrad.addColorStop(1, 'rgba(74, 222, 154, 0.04)');
            ctx.fillStyle = glowGrad;
            ctx.fillRect(0, baseY - maxBarH, width, maxBarH + 42);

            const beat = Math.pow(0.5 + 0.5 * Math.sin(t * 13.0), 3);
            for (let i = 0; i < eqCount; i++) {
              const norm = i / (eqCount - 1);
              const centerBias = 1 - Math.abs(norm - 0.5) * 0.45;
              const bass = norm < 0.32 ? beat * (1 - norm * 2.2) * 0.55 : 0;
              const waveA = 0.5 + 0.5 * Math.sin(t * 6.2 + i * 0.38);
              const waveB = 0.5 + 0.5 * Math.cos(t * 9.4 - i * 0.62);
              const target = clamp((waveA * 0.46 + waveB * 0.28 + bass) * centerBias + 0.12, 0.08, 1);

              eqVals[i] += (target - eqVals[i]) * Math.min(1, dt * 15);
              if (eqVals[i] > eqPeaks[i]) {
                eqPeaks[i] = eqVals[i];
                eqPeakVel[i] = 0;
              } else {
                eqPeakVel[i] += dt * 1.15;
                eqPeaks[i] = Math.max(eqVals[i], eqPeaks[i] - eqPeakVel[i] * dt);
              }

              const x = startX + i * slotW + (slotW - barW) * 0.5;
              const h = eqVals[i] * maxBarH;

              const barGrad = ctx.createLinearGradient(0, baseY - h, 0, baseY);
              barGrad.addColorStop(0, '#e8fff3');
              barGrad.addColorStop(0.28, '#6ef0b4');
              barGrad.addColorStop(1, 'rgba(74, 222, 154, 0.25)');
              ctx.fillStyle = barGrad;
              ctx.beginPath();
              ctx.roundRect(x, baseY - h, barW, h, [4, 4, 0, 0]);
              ctx.fill();

              // Mirror floor reflection
              const refH = h * 0.26;
              const refGrad = ctx.createLinearGradient(0, baseY, 0, baseY + refH);
              refGrad.addColorStop(0, 'rgba(74, 222, 154, 0.26)');
              refGrad.addColorStop(1, 'rgba(74, 222, 154, 0)');
              ctx.fillStyle = refGrad;
              ctx.fillRect(x, baseY + 2, barW, refH);

              // Floating peak cap
              const peakY = baseY - eqPeaks[i] * maxBarH - 5;
              ctx.fillStyle = 'rgba(232, 255, 244, 0.92)';
              ctx.fillRect(x, peakY, barW, 2.5);
            }
            break;
          }

          case '😭': {
            const mistGrad = ctx.createLinearGradient(0, height - 190, 0, height);
            mistGrad.addColorStop(0, 'rgba(84, 154, 255, 0)');
            mistGrad.addColorStop(1, 'rgba(84, 154, 255, 0.22)');
            ctx.fillStyle = mistGrad;
            ctx.fillRect(0, height - 190, width, 190);

            const slant = -0.17;
            ctx.lineCap = 'round';
            for (const r of rainDrops) {
              r.x += r.speed * slant * dt;
              r.y += r.speed * dt;
              const floorY = height - 8 - (2 - r.layer) * 14;
              if (r.y > floorY) {
                if (r.layer === 2 && splashRipples.length < 36) {
                  splashRipples.push({ x: r.x, y: floorY, rx: 2, alpha: 0.72 });
                  for (let k = 0; k < 2; k++) {
                    splashDroplets.push({
                      x: r.x,
                      y: floorY,
                      vx: (Math.random() - 0.5) * 95,
                      vy: -(48 + Math.random() * 68),
                      life: 0.34,
                    });
                  }
                }
                r.y = -r.len - Math.random() * 80;
                r.x = Math.random() * (width + 180);
              }
              ctx.strokeStyle = r.layer === 0
                ? 'rgba(148, 200, 255, 0.25)'
                : r.layer === 1
                  ? 'rgba(166, 218, 255, 0.48)'
                  : 'rgba(210, 240, 255, 0.78)';
              ctx.lineWidth = r.layer === 2 ? 1.8 : 1.1;
              ctx.beginPath();
              ctx.moveTo(r.x, r.y);
              ctx.lineTo(r.x - r.len * slant, r.y - r.len);
              ctx.stroke();
            }

            // Elliptical floor ripples & bounce droplets
            for (let i = splashRipples.length - 1; i >= 0; i--) {
              const rp = splashRipples[i];
              rp.rx += dt * 42;
              rp.alpha -= dt * 1.9;
              if (rp.alpha <= 0.02) {
                splashRipples.splice(i, 1);
                continue;
              }
              ctx.strokeStyle = `rgba(176, 224, 255, ${rp.alpha * 0.6})`;
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.ellipse(rp.x, rp.y, rp.rx, rp.rx * 0.28, 0, 0, Math.PI * 2);
              ctx.stroke();
            }
            for (let i = splashDroplets.length - 1; i >= 0; i--) {
              const sd = splashDroplets[i];
              sd.life -= dt;
              if (sd.life <= 0) {
                splashDroplets.splice(i, 1);
                continue;
              }
              sd.vy += 380 * dt;
              sd.x += sd.vx * dt;
              sd.y += sd.vy * dt;
              ctx.fillStyle = `rgba(210, 240, 255, ${clamp(sd.life * 2.5, 0, 1)})`;
              ctx.fillRect(sd.x, sd.y, 2, 2);
            }
            break;
          }

          case '💃': {
            // Sweeping club prism laser fans
            ctx.globalCompositeOperation = 'lighter';
            const sources = [
              { x: width * 0.12, dir: 1 },
              { x: width * 0.88, dir: -1 },
            ];
            const beamColors = ['255, 79, 135', '74, 222, 154', '96, 165, 250', '250, 204, 21'];
            const reach = Math.hypot(width, height);
            for (const src of sources) {
              for (let b = 0; b < 4; b++) {
                const baseAngle = Math.PI * 0.5 + src.dir * (-0.36 + b * 0.22) + Math.sin(t * (2.2 + b * 0.35) + b) * 0.34 * src.dir;
                const x2 = src.x + Math.cos(baseAngle) * reach;
                const y2 = Math.sin(baseAngle) * reach;
                const c = beamColors[b % beamColors.length];
                const g = ctx.createLinearGradient(src.x, 0, x2, y2);
                g.addColorStop(0, `rgba(${c}, 0.42)`);
                g.addColorStop(0.6, `rgba(${c}, 0.14)`);
                g.addColorStop(1, `rgba(${c}, 0)`);
                ctx.strokeStyle = g;
                ctx.lineWidth = 4.5;
                ctx.beginPath();
                ctx.moveTo(src.x, -8);
                ctx.lineTo(x2, y2);
                ctx.stroke();
              }
            }

            // 3D rotating mirrorball diamond facets
            ctx.globalCompositeOperation = 'source-over';
            for (const sh of discoShards) {
              sh.y += sh.vy * dt;
              sh.x += (sh.vx + Math.sin(t * 2 + sh.spin) * 28) * dt;
              sh.spin += sh.vspin * dt;
              if (sh.y > height + 24) {
                sh.y = -18;
                sh.x = Math.random() * width;
              }
              const flip = Math.cos(sh.spin);
              const glint = Math.abs(flip);
              ctx.save();
              ctx.translate(sh.x, sh.y);
              ctx.rotate(sh.spin * 0.45);
              traceDiamondPath(ctx, sh.size * Math.max(0.18, glint), sh.size);
              ctx.fillStyle = glint > 0.88 ? '#ffffff' : sh.color;
              ctx.globalAlpha = env * (0.45 + glint * 0.55);
              ctx.fill();
              ctx.restore();
            }
            break;
          }

          case '⚡': {
            nextBoltMs -= dt * 1000;
            if (nextBoltMs <= 0) {
              nextBoltMs = 260 + Math.random() * 260;
              const strike = createBoltStrike(width, height, elapsedMs);
              bolts.push(strike);
              const tip = strike.branches[0].points[strike.branches[0].points.length - 1];
              for (let k = 0; k < 18; k++) {
                const ang = Math.random() * Math.PI * 2;
                const spd = 90 + Math.random() * 280;
                plasmaSparks.push({
                  x: tip.x,
                  y: tip.y,
                  vx: Math.cos(ang) * spd,
                  vy: Math.sin(ang) * spd,
                  age: 0,
                  life: 0.4 + Math.random() * 0.45,
                  cyan: Math.random() < 0.6,
                });
              }
            }

            ctx.globalCompositeOperation = 'lighter';
            // Ambient flash on fresh bolt
            const newest = bolts[bolts.length - 1];
            if (newest) {
              const flashAge = (elapsedMs - newest.bornAt) / 140;
              if (flashAge >= 0 && flashAge < 1) {
                ctx.fillStyle = `rgba(125, 226, 255, ${(1 - flashAge) * 0.14})`;
                ctx.fillRect(0, 0, width, height);
              }
            }

            for (let i = bolts.length - 1; i >= 0; i--) {
              const b = bolts[i];
              const age = elapsedMs - b.bornAt;
              if (age > b.lifeMs) {
                bolts.splice(i, 1);
                continue;
              }
              const lifeAlpha = clamp(1 - age / b.lifeMs, 0, 1);
              for (const br of b.branches) {
                if (br.points.length < 2) continue;
                const trace = () => {
                  ctx.beginPath();
                  ctx.moveTo(br.points[0].x, br.points[0].y);
                  for (let p = 1; p < br.points.length; p++) {
                    ctx.lineTo(br.points[p].x, br.points[p].y);
                  }
                };
                trace();
                ctx.strokeStyle = b.hue === 'cyan'
                  ? `rgba(86, 214, 255, ${lifeAlpha * 0.42})`
                  : `rgba(167, 139, 250, ${lifeAlpha * 0.42})`;
                ctx.lineWidth = br.width * 3.4;
                ctx.lineJoin = 'round';
                ctx.lineCap = 'round';
                ctx.stroke();

                trace();
                ctx.strokeStyle = `rgba(255, 255, 255, ${lifeAlpha * 0.96})`;
                ctx.lineWidth = br.width * 0.85;
                ctx.stroke();
              }
            }

            for (let i = plasmaSparks.length - 1; i >= 0; i--) {
              const sp = plasmaSparks[i];
              sp.age += dt;
              if (sp.age >= sp.life) {
                plasmaSparks.splice(i, 1);
                continue;
              }
              const nx = sp.x + sp.vx * dt;
              const ny = sp.y + sp.vy * dt;
              sp.vy += 260 * dt;
              const a = 1 - sp.age / sp.life;
              ctx.strokeStyle = sp.cyan ? `rgba(125, 226, 255, ${a})` : `rgba(255, 240, 145, ${a})`;
              ctx.lineWidth = 2;
              ctx.beginPath();
              ctx.moveTo(sp.x, sp.y);
              ctx.lineTo(nx, ny);
              ctx.stroke();
              sp.x = nx;
              sp.y = ny;
            }
            break;
          }

          default: {
            const cx = width * 0.5;
            const cy = height * 0.5;
            ctx.globalCompositeOperation = 'lighter';
            for (let i = 0; i < 3; i++) {
              const phase = ((t * 0.6 + i * 0.33) % 1);
              ctx.globalAlpha = env * (1 - phase) * 0.55;
              ctx.strokeStyle = '#7bf5be';
              ctx.lineWidth = 2.5;
              ctx.beginPath();
              ctx.arc(cx, cy, phase * Math.min(width, height) * 0.55, 0, Math.PI * 2);
              ctx.stroke();
            }
            break;
          }
        }

        ctx.restore();
      }

      if (elapsedMs < mega.durationMs) {
        rafId = window.requestAnimationFrame(frame);
      }
    };

    rafId = window.requestAnimationFrame(frame);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', syncSize);
    };
  }, [mega]);

  return <canvas ref={canvasRef} className="room-mega-canvas" aria-hidden="true" />;
}

export function RoomReactionStage() {
  const room = useRoomStore((s) => s.room);
  const custom = usePlayerCustom();
  const reactionsEnabled = custom.app.showRoomReactions !== false;

  const [particles, setParticles] = useState<FlyingParticle[]>([]);
  const [activeMega, setActiveMega] = useState<MegaEffect | null>(null);
  const seenIds = useRef(new Set<string>());
  const initializedCode = useRef<string | null>(null);
  const lastSpawnAt = useRef(0);
  const comboHits = useRef(new Map<string, number[]>());
  const megaCooldownUntilRef = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    if (!reactionsEnabled) {
      setParticles([]);
      setActiveMega(null);
    }
  }, [reactionsEnabled]);

  const triggerMegaIfReady = useCallback((emoji: string) => {
    const now = Date.now();
    const list = (comboHits.current.get(emoji) ?? []).filter((t) => now - t <= COMBO_WINDOW_MS);
    list.push(now);
    comboHits.current.set(emoji, list);

    if (list.length < COMBO_THRESHOLD) return;
    if (now < megaCooldownUntilRef.current) return;

    megaCooldownUntilRef.current = now + MEGA_DURATION_MS + MEGA_GLOBAL_COOLDOWN_MS;
    comboHits.current.set(emoji, []);
    const id = `mega-${emoji}-${now}-${Math.random().toString(36).slice(2, 6)}`;
    setActiveMega({ id, emoji, startedAt: now, durationMs: MEGA_DURATION_MS });
    const timer = setTimeout(() => {
      setActiveMega((prev) => (prev?.id === id ? null : prev));
    }, MEGA_DURATION_MS + 120);
    timers.current.push(timer);
  }, []);

  const spawnBurst = useCallback((emoji: string, from: string) => {
    if (!reactionsEnabled || prefersReducedMotion()) return;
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
  }, [reactionsEnabled, triggerMegaIfReady]);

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
      if (reactionsEnabled) spawnBurst(r.emoji, r.from);
    }
  }, [room, reactionsEnabled, spawnBurst]);

  if (!reactionsEnabled || (!particles.length && !activeMega) || typeof document === 'undefined') return null;

  return createPortal(
    <div className="room-reaction-stage" aria-hidden="true">
      {activeMega && (
        <div className="room-mega-layer" key={activeMega.id}>
          <MegaEffectCanvas mega={activeMega} />
          <div className="room-mega-banner">
            <RoomReactionIcon emoji={activeMega.emoji} size={20} />
            <span>{MEGA_LABELS[activeMega.emoji] ?? 'Вайб комнаты'}</span>
          </div>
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
