import { useEffect, useRef, useState } from 'react';
import type { Track } from '../lib/api.ts';
import { trackOf } from '../store/app.ts';
import type { PlayerSnapshot } from '../audio/controller.ts';
import { Cover } from './common.tsx';

const smooth = (k: number) => k * k * (3 - 2 * k);

/** Covers and colour of the current moment: during a blend, from A to B by its progress. */
export function useBlend(p: Pick<PlayerSnapshot, 'queue' | 'index' | 'transition'>) {
  const tr = p.transition?.active ? p.transition : null;
  const current = trackOf(p.queue[p.index]?.trackId);
  const from = tr ? trackOf(tr.plan.fromTrackId) ?? current : current;
  const to = tr ? trackOf(tr.plan.toTrackId) : undefined;
  return { from, to: to && to.id !== from?.id ? to : undefined, k: tr ? tr.progress : 0 };
}

type Layer = { track: Track; opacity?: number; enter?: boolean };

/**
 * Cover crossfade: during an AutoMix blend B's cover fades in at the blend's own pace.
 * Keys are track ids, so the incoming layer stays the same element after the swap and
 * never flashes; a plain skip fades the new cover over the old one.
 */
export function CoverStack({ current, from, to, k }: { current: Track; from?: Track; to?: Track; k: number }) {
  const blended = useRef<string | null>(null);
  if (to) blended.current = to.id;
  // Derived during render, so the old cover never disappears for a frame.
  const [shown, setShown] = useState<{ cur: Track; leaving: Track | null }>({ cur: current, leaving: null });
  if (shown.cur.id !== current.id) setShown({ cur: current, leaving: blended.current === current.id ? null : shown.cur });
  const leaving = shown.leaving;
  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(() => setShown((s) => ({ ...s, leaving: null })), 900);
    return () => clearTimeout(t);
  }, [leaving]);
  // When a blend ends early, B is not fully opaque yet: keep A underneath until it is.
  const [blendFrom, setBlendFrom] = useState<Track | null>(null);
  const [hold, setHold] = useState<Track | null>(null);
  if (to && from && blendFrom?.id !== from.id) setBlendFrom(from);
  if (!(to && from) && blendFrom) {
    setHold(blendFrom);
    setBlendFrom(null);
  }
  useEffect(() => {
    if (!hold) return;
    const t = setTimeout(() => setHold(null), 700);
    return () => clearTimeout(t);
  }, [hold]);
  const under = leaving ?? hold;
  const layers: Layer[] = to && from
    ? [{ track: from }, { track: to, opacity: smooth(Math.max(0, Math.min(1, k))) }]
    : [...(under && under.id !== current.id ? [{ track: under }] : []), { track: current, enter: !!leaving }];
  return (
    <div className="fp-covers">
      {layers.map(({ track, opacity, enter }) => (
        <div key={track.id} className={`fp-cover-layer ${enter ? 'enter' : ''}`} style={opacity === undefined ? undefined : { opacity }}>
          <Cover url={track.coverUrl} seed={track.album || track.id} alt={track.id === current.id ? `Обложка: ${track.album || track.title}` : ''} />
        </div>
      ))}
    </div>
  );
}
