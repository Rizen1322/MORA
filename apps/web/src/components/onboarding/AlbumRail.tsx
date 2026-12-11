import { useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Check, Heart } from '@phosphor-icons/react';
import type { RecordPick } from './records.ts';

function SleeveArt({ cover }: { cover: string | null }) {
  const [failed, setFailed] = useState(false);
  return <>
    <svg className="ob-sleeve-art" viewBox="0 0 160 160" aria-hidden="true">
      <rect width="160" height="160" fill="#151d19" />
      <circle cx="80" cy="80" r="60" fill="#0c110f" stroke="#718978" />
      {[24, 31, 39, 46, 53].map(r => <circle key={r} cx="80" cy="80" r={r} fill="none" stroke="#36463d" strokeWidth=".6" />)}
      <circle cx="80" cy="80" r="19" fill="#adc8b3" />
      <text x="80" y="78" fill="#151d19" textAnchor="middle" fontSize="8" fontWeight="800" letterSpacing="1">MORA</text>
      <circle cx="80" cy="84" r="1.5" fill="#151d19" />
    </svg>
    {cover && !failed && <img className="ob-sleeve-art" src={cover} alt="" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />}
  </>;
}

export function AlbumRail({ picks, selected, saved, toggle, disabled, label }: {
  picks: RecordPick[]; selected: Set<string>; saved: Set<string>; toggle: (id: string) => void; disabled: boolean; label: string;
}) {
  const [active, setActive] = useState(picks[0]?.id);
  const current = picks.find(pick => pick.id === active) ?? picks[0];
  function keyboard(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const rail = event.currentTarget.parentElement;
    if (!rail) return;
    const columns = Number(getComputedStyle(rail).getPropertyValue('--ob-rail-columns')) || 4;
    const offset = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns } as Record<string, number>)[event.key];
    if (!offset && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? picks.length - 1 : (index + offset + picks.length) % picks.length;
    const buttons = rail.querySelectorAll('button');
    const direction = offset < 0 || event.key === 'End' ? -1 : 1;
    for (let i = 0; i < buttons.length; i++) {
      const button = buttons[(to + i * direction + buttons.length) % buttons.length];
      if (!button.disabled) { button.focus(); break; }
    }
  }
  return <>
    <div className="ob-rail" role="group" aria-label={label}>
      {picks.map((pick, i) => {
        const offset = i % 4 - (Math.min(4, picks.length - Math.floor(i / 4) * 4) - 1) / 2;
        return <button type="button" className="ob-record" key={pick.id} aria-label={`${pick.artist} — ${pick.title}`} aria-pressed={selected.has(pick.id) || saved.has(pick.id)} disabled={disabled || saved.has(pick.id)}
          style={{ '--angle': `${offset * 6}deg`, '--rise': `${Math.abs(offset) * 8}px` } as CSSProperties}
          onPointerEnter={() => setActive(pick.id)} onFocus={() => setActive(pick.id)} onKeyDown={event => keyboard(event, i)} onClick={() => toggle(pick.id)}>
          <span className="ob-vinyl" aria-hidden="true"><i /></span>
          <span className="ob-sleeve"><SleeveArt key={pick.cover} cover={pick.cover} /></span>
          <span className="ob-record-badge" aria-hidden="true">{selected.has(pick.id) || saved.has(pick.id) ? <Check weight="bold" /> : <Heart />}</span>
        </button>;
      })}
    </div>
    {current && <p className="ob-record-caption"><strong>{current.title}</strong><span>{current.artist}</span></p>}
  </>;
}
