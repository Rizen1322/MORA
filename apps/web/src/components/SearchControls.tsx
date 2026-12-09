import type { ReactNode, RefObject } from 'react';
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
  filters: ReactNode;
  destination?: { href: string; label: string };
}

export function SearchControls({
  query, input, placeholder, label, resultsId, maxLength, onQuery, onCommit,
  filterLabel, filters, destination,
}: SearchControlsProps) {
  const { tr } = useT();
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
      <div className="discovery-scopes" role="group" aria-label={filterLabel}>{filters}</div>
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
