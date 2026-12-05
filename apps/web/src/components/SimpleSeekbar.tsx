import { useRef, useState } from 'react';
import type { PlayerSnapshot } from '../audio/controller.ts';
import { fmtTime } from '../lib/format.ts';
import { controller } from '../store/app.ts';

/**
 * Clean Yandex/Apple-style linear progress bar (`bar` or ultra-thin `minimal`).
 * Uses GPU `transform: scaleX(...)` so playback ticks never trigger layout reflows.
 */
export function SimpleSeekbar({
  p,
  compact = false,
  mini = false,
  minimal = false,
}: {
  p: Pick<PlayerSnapshot, 'duration' | 'position' | 'nextPlan' | 'transition'>;
  compact?: boolean;
  mini?: boolean;
  minimal?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null);

  const dur = p.duration || 0;
  const pos = drag ?? p.position;
  const frac = dur ? Math.max(0, Math.min(1, pos / dur)) : 0;
  const pct = frac * 100;
  const plan = p.nextPlan;
  const zone = plan && dur && plan.duration > 0.5 && !p.transition?.active
    ? {
        l: Math.max(0, Math.min(100, (plan.aExit / dur) * 100)),
        w: Math.max(0.6, (Math.min(plan.duration, Math.max(0, dur - plan.aExit)) / dur) * 100),
      }
    : null;

  const at = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * dur;
  };

  return (
    <div className={`seek simple-seek-wrap ${mini ? 'is-mini' : ''} ${minimal ? 'is-minimal' : ''}`}>
      {!compact && <span className="tnum" style={{ minWidth: 38, textAlign: 'right' }}>{fmtTime(pos)}</span>}
      <div
        className={`simple-seek ${mini ? 'is-mini' : ''} ${minimal ? 'is-minimal' : ''} ${drag !== null ? 'is-dragging' : ''}`}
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
        <div className="simple-seek-track">
          {zone && <div className="simple-seek-zone" style={{ left: `${zone.l}%`, width: `${zone.w}%` }} />}
          <div className="simple-seek-fill" style={{ transform: `scaleX(${frac})` }} />
        </div>
        {!mini && !minimal && <div className="simple-seek-thumb" style={{ left: `${pct}%` }} />}
      </div>
      {!compact && <span className="tnum" style={{ minWidth: 38 }}>{fmtTime(dur)}</span>}
    </div>
  );
}
