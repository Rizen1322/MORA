import { useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { useReducedMotion } from './common.tsx';
import './ElasticSlider.css';

// Horizontal ElasticSlider adapted from React Bits (David Haz, MIT + Commons Clause).
// License: /REACT-BITS-LICENSE.md. MORA supplies the icons and playback state.
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const rubber = (distance: number, limit: number) => 2 * (1 / (1 + Math.exp(-distance / limit)) - .5) * limit;
const maxStretch = 12;
const stretchTransform = (stretch: number) => `scale(${1 + stretch}, ${1 - stretch * 2})`;

type Drag = { id: number; left: number; width: number; stretch: number; side: number };

export function ElasticSlider({ value, maxValue, step, ariaLabel, formatValue, onChange, onChangeEnd, marker }: {
  value: number;
  maxValue: number;
  step: number;
  ariaLabel: string;
  formatValue: (value: number) => string;
  onChange?: (value: number) => void;
  onChangeEnd?: (value: number) => void;
  marker?: { value: number; title: string };
}) {
  const reduced = useReducedMotion();
  const railRef = useRef<HTMLDivElement>(null);
  const spring = useRef<Animation | undefined>(undefined);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<number>();
  const disabled = !Number.isFinite(maxValue) || maxValue <= 0;
  const current = disabled ? 0 : clamp(preview ?? value, 0, maxValue);
  const fraction = disabled ? 0 : current / maxValue;
  const snap = (value: number) => value >= maxValue ? maxValue : clamp(Math.round(value / step) * step, 0, maxValue);

  function follow(event: PointerEvent<HTMLDivElement>, active: Drag, notify: boolean) {
    const offset = event.clientX - active.left;
    const ratio = offset / active.width;
    const next = snap(ratio * maxValue);
    active.side = ratio < 0 ? -1 : 1;
    const over = Math.max(0, -offset, offset - active.width);
    active.stretch = reduced ? 0 : rubber(over, maxStretch) / active.width;
    const rail = railRef.current;
    if (rail) {
      rail.style.transformOrigin = active.side < 0 ? 'right center' : 'left center';
      rail.style.transform = stretchTransform(active.stretch);
    }
    setPreview(next);
    if (notify) onChange?.(next);
    return next;
  }

  function release(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    drag.current = null;
    const next = commit && !disabled ? follow(event, active, false) : undefined;
    const rail = railRef.current;
    rail?.style.removeProperty('transform');
    if (rail && !reduced && active.stretch > .002) {
      const s = active.stretch;
      spring.current = rail.animate([
        { transform: stretchTransform(s) }, { transform: stretchTransform(-s * .22), offset: .48 },
        { transform: stretchTransform(s * .08), offset: .74 }, { transform: stretchTransform(0) },
      ], { duration: 330, easing: 'cubic-bezier(.2,.8,.25,1)' });
    }
    setPreview(undefined);
    if (next !== undefined) { onChange?.(next); onChangeEnd?.(next); }
  }

  return <div className="elastic-slider" data-dragging={preview !== undefined || undefined} role="slider" tabIndex={disabled ? -1 : 0}
    aria-label={ariaLabel} aria-disabled={disabled || undefined} aria-valuemin={0} aria-valuemax={disabled ? 0 : maxValue}
    aria-valuenow={current} aria-valuetext={formatValue(current)}
    style={{ '--elastic-fill': fraction } as CSSProperties}
    onTouchStart={event => event.stopPropagation()}
    onPointerDown={event => {
      if (disabled || event.button !== 0 || drag.current) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (!rect.width) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      spring.current?.cancel();
      const active = { id: event.pointerId, left: rect.left, width: rect.width, stretch: 0, side: 1 };
      drag.current = active;
      follow(event, active, true);
    }}
    onPointerMove={event => { if (!disabled && drag.current?.id === event.pointerId) follow(event, drag.current, true); }}
    onPointerUp={event => release(event, true)}
    onPointerCancel={event => release(event, false)}
    onLostPointerCapture={event => release(event, false)}
    onKeyDown={event => {
      if (disabled) return;
      let next: number;
      switch (event.key) {
        case 'ArrowRight': case 'ArrowUp': next = current + step; break;
        case 'ArrowLeft': case 'ArrowDown': next = current - step; break;
        case 'PageUp': next = current + Math.max(step, maxValue / 10); break;
        case 'PageDown': next = current - Math.max(step, maxValue / 10); break;
        case 'Home': next = 0; break;
        case 'End': next = maxValue; break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
      next = snap(next);
      if (next !== current) { onChange?.(next); onChangeEnd?.(next); }
    }}>
    <div ref={railRef} className="elastic-slider__spring" aria-hidden="true">
      <div className="elastic-slider__track">
        <div className="elastic-slider__range" />
        {marker && !disabled && <i className="elastic-slider__marker" style={{ left: `${clamp(marker.value / maxValue, 0, 1) * 100}%` }} title={marker.title} />}
      </div>
      <span className="elastic-slider__thumb" />
    </div>
    <span className="elastic-slider__bubble" aria-hidden="true">{formatValue(current)}</span>
  </div>;
}
