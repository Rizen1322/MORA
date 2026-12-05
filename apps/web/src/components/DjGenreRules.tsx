import { useState } from 'react';
import { DJ_GENRE_GROUPS, DJ_GENRE_LABELS, type AutoMixSettings } from '@automix/core';
import { Switch } from './common.tsx';

type Rules = NonNullable<AutoMixSettings['djGenreRules']>;

export function DjGenreRules({ styles, rules = {}, disabledStyles, disabled, onChange }: {
  styles: { id: string; name: string }[];
  rules?: Rules;
  disabledStyles: ReadonlySet<string>;
  disabled: boolean;
  onChange: (rules: Rules) => void;
}) {
  const [picked, setPicked] = useState('club-vinyl-brake');
  const style = styles.find(item => item.id === picked) ?? styles[0];
  if (!style) return null;
  const genres = rules[style.id];
  const blocked = disabled || disabledStyles.has(style.id);
  return <details className="dj-styles-disclosure" id="mix-genres" tabIndex={-1}>
    <summary><span>Эффекты по жанрам</span><span className="caption muted">Правил {Object.keys(rules).length}</span></summary>
    <p className="caption muted">Правила действуют при автоматическом подборе по жанру следующего трека.</p>
    <label className="small">
      <span className="sr-only">Эффект</span>
      <select className="select" value={style.id} onChange={event => setPicked(event.target.value)} disabled={disabled}>
        {styles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    <div className="dj-styles-grid">
      <label className="dj-style-card small">
        <span>Режим</span>
        <select className="select" value={genres ? 'custom' : 'auto'} disabled={blocked} onChange={event => {
          const next = { ...rules };
          if (event.target.value === 'auto') delete next[style.id];
          else next[style.id] = style.id === 'club-vinyl-brake' ? ['breaks'] : [...DJ_GENRE_GROUPS];
          onChange(next);
        }}>
          <option value="auto">Авто</option>
          <option value="custom">Выбрать жанры</option>
        </select>
      </label>
      {genres && DJ_GENRE_GROUPS.map(group => <div className="dj-style-card small" key={group}>
        {DJ_GENRE_LABELS[group]}
        <Switch label={DJ_GENRE_LABELS[group]} checked={genres.includes(group)} disabled={blocked} onChange={enabled =>
          onChange({ ...rules, [style.id]: enabled ? [...genres, group] : genres.filter(value => value !== group) })
        } />
      </div>)}
    </div>
    {disabledStyles.has(style.id) && <p className="caption muted">Эффект выключен в списке DJ-стилей.</p>}
  </details>;
}
