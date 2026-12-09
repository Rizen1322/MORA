import { useEffect, useRef } from 'react';
import type { PatternBackdropStyle } from '../lib/player-custom.ts';
import { visualFrames } from '../lib/visual-frames.ts';
import { useReducedMotion } from './common.tsx';

type Surface = {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  phase: number;
  primary: string;
  secondary: string;
};

const ascii = '·:+=*#%@';
const glyphs = '01+÷λ×∴∷⋮';

function grain(col: number, row: number): number {
  return ((col * 67 + row * 113 + col * row * 23) % 97) / 97;
}

function drawAscii({ ctx, width, height, phase, primary, secondary }: Surface, neon: boolean) {
  const step = neon ? 23 : 15;
  const chars = neon ? glyphs : ascii;
  ctx.font = `500 ${neon ? 13 : 11}px monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let row = 0; row * step < height; row++) {
    const y = row * step;
    for (let col = 0; col * step < width * .91; col++) {
      const randomness = grain(col, row);
      if (randomness > (neon ? .34 : .88)) continue;
      const x = col * step + (neon ? (row % 2) * 7 : 0);
      const u = x / width;
      const v = y / height;
      const arc = .68 - .36 * Math.sin(u * 3.1 + .26 + phase * .1);
      const light = neon
        ? Math.max(0, .66 - Math.hypot((u - .29) * 1.15, v - .49)) * (.68 + .32 * Math.sin(17 * u + 16 * v - phase))
        : Math.exp(-Math.abs(v - arc) * 12) * (.88 - u * .43);
      if (light < .035) continue;
      ctx.globalAlpha = light * (neon ? .8 : .52);
      ctx.fillStyle = randomness < .19 ? secondary : primary;
      ctx.fillText(chars[Math.floor((neon ? randomness / .34 : light) * (chars.length - 1))], x, y);
    }
  }
}

function drawWaves({ ctx, width, height, phase, primary, secondary }: Surface) {
  const rows = 24;
  ctx.lineWidth = 1.2;
  for (let row = 0; row < rows; row++) {
    const depth = row / (rows - 1);
    ctx.beginPath();
    ctx.strokeStyle = row % 5 === 0 ? secondary : primary;
    ctx.globalAlpha = .075 + .35 * Math.sin(Math.PI * depth);
    for (let x = 0; x <= width + 10; x += 10) {
      const u = x / width;
      const fold = Math.sin(u * 7.2 - phase * .34 + depth * 2.4) * .115 + Math.cos(u * 4.5 + phase * .17) * .105;
      const y = height * (.15 + depth * .71 + fold * Math.sin(Math.PI * (.12 + u * .8)));
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function drawSlats({ ctx, width, height, phase, primary, secondary }: Surface) {
  for (let row = 0; row * 29 < height + 24; row++) {
    for (let col = 0; col * 15 < width; col++) {
      const x = col * 15;
      const u = x / width;
      const light = .5 + .5 * Math.sin(col * .17 + row * .43 - phase * .7);
      const y = row * 29 + Math.sin(u * 10 + row * .13) * 18;
      ctx.strokeStyle = (col + row) % 11 === 0 ? secondary : primary;
      ctx.lineWidth = 1.5 + light * 3.5;
      ctx.lineCap = 'round';
      ctx.globalAlpha = .05 + light * .38;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + 2.5, y + 9 + light * 10);
      ctx.stroke();
    }
  }
}

function ink(palette: string, neutral: number[]) {
  const rgb = palette.trim().split(/\s+/).map(Number);
  const channels = rgb.length === 3 && rgb.every(Number.isFinite) ? rgb : neutral;
  return `rgb(${channels.map((value, i) => Math.round(value * .59 + neutral[i] * .41)).join(' ')})`;
}

export function PatternBackdrop({ style, suspended }: { style: PatternBackdropStyle; suspended: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const framesRef = useRef<ReturnType<typeof visualFrames> | null>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const root = document.documentElement;
    let phase = 0;
    let palette = ['', ''];
    function paint() {
      if (!ctx || !canvas) return;
      const width = canvas.width;
      const height = canvas.height;
      ctx.clearRect(0, 0, width, height);
      const surface = {
        ctx, width, height, phase,
        primary: ink(palette[0], [188, 206, 232]),
        secondary: ink(palette[1], style === 'neon-glyphs' ? [244, 145, 226] : [192, 220, 244]),
      };
      if (style === 'pattern-waves') drawWaves(surface);
      else if (style === 'micro-slats') drawSlats(surface);
      else drawAscii(surface, style === 'neon-glyphs');
      ctx.globalAlpha = 1;
    }
    const readPalette = () => {
      const computed = getComputedStyle(root);
      const primary = computed.getPropertyValue('--art');
      const secondary = computed.getPropertyValue('--art-2');
      if (palette[0] === primary && palette[1] === secondary) return;
      palette = [primary, secondary];
      if (framesRef.current) framesRef.current.invalidate();
      else paint();
    };
    const resize = () => {
      const ratio = Math.min(1, 960 / Math.max(1, canvas.clientWidth));
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      paint();
    };
    readPalette();
    resize();
    const size = new ResizeObserver(resize);
    size.observe(canvas);
    const colors = new MutationObserver(readPalette);
    colors.observe(root, { attributes: true, attributeFilter: ['style', 'data-theme'] });
    const frames = reduced ? null : visualFrames(canvas, (_now, dt) => {
      phase += dt;
      paint();
    }, 22, 12);
    framesRef.current = frames;
    return () => {
      size.disconnect();
      colors.disconnect();
      frames?.dispose();
      framesRef.current = null;
    };
  }, [style, reduced]);
  useEffect(() => { framesRef.current?.setEnabled(!suspended); }, [suspended, style, reduced]);
  return (
    <div className="fp-backdrop fp-pattern-backdrop" data-pattern={style} aria-hidden="true">
      <canvas ref={ref} />
    </div>
  );
}
