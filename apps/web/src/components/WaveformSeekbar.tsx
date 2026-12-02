import { useEffect, useMemo, useRef, useState } from 'react';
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
  const [drag, setDrag] = useState<number | null>(null);
  const [peaks, setPeaks] = useState<number[] | null>(() => (trackId ? peaksCache.get(trackId) ?? null : null));
  const analysisStatus = useApp((s) => (trackId ? s.tracks.get(trackId)?.analysis.status : undefined));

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

  const at = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * dur;
  };

  const seekContent = bars ? (
    <svg className="wf-svg" viewBox={`0 0 ${barCount * 2} 24`} preserveAspectRatio="none" aria-hidden="true">
      {zone && (
        <>
          <rect
            className="wf-zone-bg"
            x={(zone.l / 100) * (barCount * 2)}
            y={0}
            width={(zone.w / 100) * (barCount * 2)}
            height={24}
            rx={1.5}
          />
          <line
            className="wf-marker"
            x1={(zone.l / 100) * (barCount * 2)}
            x2={(zone.l / 100) * (barCount * 2)}
            y1={0}
            y2={24}
          />
        </>
      )}
      {bars.map((amp, i) => {
        const barPct = ((i + 0.5) / barCount) * 100;
        const inZone = zone ? barPct >= zone.l && barPct <= zone.l + zone.w : false;
        const played = barPct <= pct;
        const h = Math.max(2.4, amp * 20);
        const y = (24 - h) / 2;
        return (
          <rect
            key={i}
            x={i * 2 + 0.25}
            y={y}
            width={1.35}
            height={h}
            rx={0.65}
            className={inZone ? 'wf-bar-zone' : played ? 'wf-bar-played' : 'wf-bar-unplayed'}
          />
        );
      })}
      {dur > 0 && (
        <line
          className="wf-playhead"
          x1={(pct / 100) * (barCount * 2)}
          x2={(pct / 100) * (barCount * 2)}
          y1={1}
          y2={23}
        />
      )}
    </svg>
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
