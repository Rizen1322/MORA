import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { ArrowRight, MagnifyingGlass, X } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';

interface SearchControlsProps {
  query: string;
  input: RefObject<HTMLInputElement | null>;
  placeholder: string;
  label: string;
  resultsId: string;
  maxLength: number;
  onQuery: (value: string) => void;
  onCommit: () => void;
  filterLabel: string;
  selectedFilter: string;
  filters: ReactNode;
  destination?: { href: string; label: string };
}

export function SearchControls({
  query, input, placeholder, label, resultsId, maxLength, onQuery, onCommit,
  filterLabel, selectedFilter, filters, destination,
}: SearchControlsProps) {
  const { tr } = useT();
  const scopes = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const group = scopes.current;
    const line = marker.current;
    if (!group || !line) return;

    const positionMarker = () => {
      const active = group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      line.hidden = !active;
      if (!active) return;
      const x = active.offsetLeft + (active.offsetWidth - line.offsetWidth) / 2;
      const y = active.offsetTop + active.offsetHeight - 4;
      const position = `translate3d(${x}px, ${y}px, 0)`;
      if (line.style.transform !== position) {
        // Wrapped rows change directly so the indicator never crosses another label.
        line.dataset.slide = String(line.dataset.row === String(y));
        line.dataset.row = String(y);
        line.style.transform = position;
      }
    };

    positionMarker();
    // Buttons may wrap to another row when the viewport or a font changes.
    const sizes = new ResizeObserver(positionMarker);
    sizes.observe(group);
    for (const button of group.querySelectorAll('button')) sizes.observe(button);
    return () => sizes.disconnect();
  }, [selectedFilter]);

  return <div className="discovery-controls">
    <form className="discovery-field" role="search" aria-label={label}
      onSubmit={(event) => { event.preventDefault(); onCommit(); }}>
      <MagnifyingGlass size={22} aria-hidden="true" />
      <input ref={input} type="search" maxLength={maxLength} value={query} placeholder={placeholder}
        aria-label={label} aria-controls={resultsId} onChange={(event) => onQuery(event.target.value)} />
      {query && <button className="icon-btn" type="button" aria-label={tr('Очистить поиск', 'Clear search')}
        onClick={() => { onQuery(''); input.current?.focus(); }}><X size={19} aria-hidden="true" /></button>}
    </form>
    <div className="discovery-filters">
      <div ref={scopes} className="discovery-scopes" role="group" aria-label={filterLabel}>
        <span ref={marker} className="discovery-scope-marker" aria-hidden="true" hidden />
        {filters}
      </div>
      {destination && <a className="discovery-destination" href={destination.href}>
        {destination.label}<ArrowRight size={16} aria-hidden="true" />
      </a>}
    </div>
  </div>;
}

export function SearchEmpty({ title, detail, action }: { title: string; detail: string; action?: ReactNode }) {
  return <div className="discovery-empty">
    <div className="discovery-empty-symbol"><MagnifyingGlass size={24} aria-hidden="true" /></div>
    <div><h2>{title}</h2><p>{detail}</p>{action}</div>
  </div>;
}
