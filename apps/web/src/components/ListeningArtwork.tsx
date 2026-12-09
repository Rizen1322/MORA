import { useState, type CSSProperties } from 'react';
import { MusicNotesSimple } from '@phosphor-icons/react';
import type { Track } from '../lib/api.ts';
import { seedColors } from '../lib/color.ts';

export function ListeningArtwork({ track, compact = false }: { track: Track; compact?: boolean }) {
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [a, b] = seedColors(track.album || track.artist || track.id);
  const label = track.album || track.title;
  const initials = label.match(/[\p{L}\p{N}]+/gu)?.slice(0, 2).map(word => Array.from(word)[0].toLocaleUpperCase()).join('');
  return <div aria-hidden="true" className={`listening-artwork${compact ? ' compact-artwork' : ''}`}
    style={{ '--art-a': a, '--art-b': b } as CSSProperties}>
    {track.coverUrl && track.coverUrl !== unavailable
      ? <img src={track.coverUrl} alt="" draggable={false} referrerPolicy="no-referrer" decoding="async" onError={() => setUnavailable(track.coverUrl)} />
      : <div className="listening-artwork-type">
        <span>{initials || <MusicNotesSimple weight="fill" />}</span>
        {!compact && <small>{label}</small>}
      </div>}
  </div>;
}
