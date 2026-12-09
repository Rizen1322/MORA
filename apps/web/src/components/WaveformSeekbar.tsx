import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PlayerSnapshot } from '../audio/controller.ts';
import { api } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';

const MAX_CACHE = 80;
const peaksCache = new Map<string, number[] | null>();
const inflight = new Map<string, Promise<number[] | null>>();

export function clearWaveformCache(): void {
  peaksCache.clear();
  inflight.clear();
}

export function getCachedPeaks(trackId: string): number[] | null | undefined {
  return peaksCache.get(trackId);
}

function setCache(trackId: string, peaks: number[] | null): void {
  if (peaksCache.has(trackId)) peaksCache.delete(trackId);
  peaksCache.set(trackId, peaks);
  while (peaksCache.size > MAX_CACHE) {
    const oldest = peaksCache.keys().next().value;
    if (oldest !== undefined) peaksCache.delete(oldest);
    else break;
  }
}

export async function loadTrackPeaks(trackId: string): Promise<number[] | null> {
  if (peaksCache.has(trackId)) {
    const hit = peaksCache.get(trackId)!;
    setCache(trackId, hit);
    return hit;
  }
  const existing = inflight.get(trackId);
  if (existing) return existing;
  const req = api.analysis(trackId)
    .then((res) => {
      const peaks = res.analysis?.peaks?.length ? res.analysis.peaks : null;
      if (res.status === 'done' || peaks) setCache(trackId, peaks);
      return peaks;
    })
    .catch(() => null)
    .finally(() => {
      inflight.delete(trackId);
    });
  inflight.set(trackId, req);
  return req;
}

export function downsamplePeaks(peaks: number[], targetBars: number): number[] {
  if (!peaks.length || targetBars <= 0) return [];
  if (peaks.length <= targetBars) return peaks;
  const out = new Array<number>(targetBars);
  const step = peaks.length / targetBars;
  for (let i = 0; i < targetBars; i++) {
    const start = Math.floor(i * step);
    const end = Math.min(peaks.length, Math.max(start + 1, Math.floor((i + 1) * step)));
    let max = 0;
    for (let j = start; j < end; j++) {
      if (peaks[j] > max) max = peaks[j];
    }
    out[i] = Math.max(0.08, Math.min(1, max));
  }
  return out;
}

function drawWaveform(
  canvas: HTMLCanvasElement,
  bars: number[],
  pct: number,
  zone: { l: number; w: number } | null,
  showPlayhead: boolean,
  colors: { played: string; unplayed: string; zone: string; zoneBg: string; playhead: string },
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;
  if (w <= 0 || h <= 0) return;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  if (zone) {
    const zx = (zone.l / 100) * w;
    const zw = (zone.w / 100) * w;
    ctx.fillStyle = colors.zoneBg;
    ctx.beginPath();
    ctx.roundRect(zx, 0, zw, h, 3);
    ctx.fill();

    ctx.strokeStyle = colors.zone;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(zx, 0);
    ctx.lineTo(zx, h);
    ctx.stroke();
  }

  const barCount = bars.length;
  const step = w / barCount;
  const barW = Math.max(1.25, step * 0.68);
  const padX = (step - barW) * 0.5;
  const radius = Math.min(barW * 0.5, 1.4);

  for (let i = 0; i < barCount; i++) {
    const barPct = ((i + 0.5) / barCount) * 100;
    const inZone = zone ? barPct >= zone.l && barPct <= zone.l + zone.w : false;
    const played = barPct <= pct;
    const bh = Math.max(2.4, bars[i] * (h - 4));
    const y = (h - bh) * 0.5;
    ctx.fillStyle = inZone ? colors.zone : played ? colors.played : colors.unplayed;
    ctx.globalAlpha = inZone ? 0.72 : 1;
    ctx.beginPath();
    ctx.roundRect(i * step + padX, y, barW, bh, radius);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  if (showPlayhead) {
    const px = Math.max(1, Math.min(w - 1, (pct / 100) * w));
    ctx.strokeStyle = colors.playhead;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 1);
    ctx.lineTo(px, h - 1);
    ctx.stroke();
  }

  ctx.restore();
}

export function WaveformSeekbar({
  p,
  trackId,
  compact = false,
  mini = false,
}: {
  p: Pick<PlayerSnapshot, 'duration' | 'position' | 'nextPlan' | 'transition'>;
  trackId?: string;
  compact?: boolean;
  mini?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [hovered, setHovered] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [peaks, setPeaks] = useState<number[] | null>(() => (trackId ? peaksCache.get(trackId) ?? null : null));
  const analysisStatus = useApp((s) => (trackId ? s.tracks.get(trackId)?.analysis.status : undefined));
  const theme = useApp((s) => s.settings?.ui.theme ?? 'dark');

  useEffect(() => {
    if (!trackId) {
      setPeaks(null);
      return;
    }
    let alive = true;
    const cached = peaksCache.get(trackId);
    if (cached) {
      setPeaks(cached);
      return;
    }
    setPeaks(null);
    void loadTrackPeaks(trackId).then((res) => {
      if (alive) setPeaks(res);
    });
    return () => {
      alive = false;
    };
  }, [trackId, analysisStatus]);

  const dur = p.duration || 0;
  const pos = drag ?? p.position;
  const pct = dur ? Math.max(0, Math.min(100, (pos / dur) * 100)) : 0;
  const plan = p.nextPlan;
  const zone = plan && dur && plan.duration > 0.5 && !p.transition?.active
    ? {
        l: Math.max(0, Math.min(100, (plan.aExit / dur) * 100)),
        w: Math.max(0.6, (Math.min(plan.duration, Math.max(0, dur - plan.aExit)) / dur) * 100),
      }
    : null;

  const barCount = mini ? 48 : 96;
  const bars = useMemo(() => (peaks?.length ? downsamplePeaks(peaks, barCount) : null), [peaks, barCount]);
  const quantizedPct = drag !== null || hovered ? pct : Math.round(pct * 2) / 2;

  useEffect(() => {
    const el = ref.current;
    if (!el || !bars) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const w = Math.max(0, Math.round(r.width));
      const h = Math.max(0, Math.round(r.height));
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!bars]);

  const repaint = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !bars || size.w <= 0 || size.h <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(size.w * dpr);
    const ph = Math.round(size.h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const paint = () => {
      const style = getComputedStyle(canvas);
      drawWaveform(canvas, bars, quantizedPct, zone, dur > 0 && (hovered || drag !== null), {
        played: style.getPropertyValue('--accent-soft').trim() || '#8bf5be',
        unplayed: style.getPropertyValue('--tint-track').trim() || 'rgba(255,255,255,0.16)',
        zone: style.getPropertyValue('--glow').trim() || '#f5c86e',
        zoneBg: style.getPropertyValue('--glow-wash').trim() || 'rgba(245,200,110,0.14)',
        playhead: style.getPropertyValue('--text').trim() || '#ffffff',
      });
    };
    repaint.current = paint;
    paint();
    return () => { repaint.current = null; };
  }, [bars, size.w, size.h, quantizedPct, zone?.l, zone?.w, dur, hovered, drag !== null, theme]);

  useEffect(() => {
    if (!bars || theme !== 'dynamic') return;
    const root = document.documentElement;
    let accent = root.style.getPropertyValue('--art-accent-soft');
    const observer = new MutationObserver(() => {
      const next = root.style.getPropertyValue('--art-accent-soft');
      if (next === accent) return;
      accent = next;
      repaint.current?.();
    });
    observer.observe(root, { attributes: true, attributeFilter: ['style'] });
    return () => observer.disconnect();
  }, [!!bars, theme]);

  const at = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * dur;
  };

  const seekContent = bars ? (
    <canvas className="wf-canvas" ref={canvasRef} aria-hidden="true" />
  ) : (
    <div className="track">
      {zone && <div className="mix-zone" style={{ left: `${zone.l}%`, width: `${zone.w}%` }} title="Здесь начнётся переход AutoMix" />}
      <div className="fill" style={{ width: `${pct}%` }} />
      {!mini && <div className="knob" style={{ left: `${pct}%` }} />}
    </div>
  );

  return (
    <div className={`seek ${mini ? 'is-mini' : ''}`}>
      {!compact && <span className="tnum" style={{ minWidth: 38, textAlign: 'right' }}>{fmtTime(pos)}</span>}
      <div
        className={`${bars ? 'wf-seekbar' : 'seekbar'} ${mini ? 'is-mini' : ''} ${drag !== null ? 'is-dragging' : ''}`}
        ref={ref}
        role="slider"
        tabIndex={dur > 0 ? 0 : -1}
        aria-disabled={!dur}
        aria-label="Позиция в треке"
        aria-valuemin={0}
        aria-valuemax={Math.round(dur)}
        aria-valuenow={Math.round(pos)}
        aria-valuetext={`${fmtTime(pos)} из ${fmtTime(dur)}`}
        title={zone ? `Переход AutoMix в ${fmtTime(plan!.aExit)}` : undefined}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onPointerDown={(e) => {
          if (!dur) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag(at(e.clientX));
        }}
        onPointerMove={(e) => drag !== null && setDrag(at(e.clientX))}
        onPointerUp={(e) => {
          if (drag === null) return;
          controller.seek(at(e.clientX));
          setDrag(null);
        }}
        onPointerCancel={() => setDrag(null)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') controller.seek(p.position + 5);
          else if (e.key === 'ArrowLeft') controller.seek(p.position - 5);
          else if (e.key === 'Home') controller.seek(0);
          else if (e.key === 'End') controller.seek(dur);
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {seekContent}
      </div>
      {!compact && <span className="tnum" style={{ minWidth: 38 }}>{fmtTime(dur)}</span>}
    </div>
  );
}
