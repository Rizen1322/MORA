import { useEffect, useState } from 'react';
import { Disc, Play } from '@phosphor-icons/react';
import { Cover } from './common.tsx';
import { useT } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { fmtTotal } from '../lib/format.ts';
import type { MusicPassport as PassportData, PassportShare, PassportTrack } from '../lib/music-passport.ts';
import { controller, useApp } from '../store/app.ts';
import './MusicPassport.css';

function monthDate(key: string) {
  const [year, month] = key.split('-').map(Number);
  return new Date(year, month - 1, 1);
}

function ShareList({ title, items, coverage, label }: {
  title: string;
  items: PassportShare[];
  coverage?: number;
  label?: (value: string) => string;
}) {
  const { tr } = useT();
  return (
    <div className="music-passport-metric">
      <h4>{title}</h4>
      {items.length ? (
        <ul>
          {items.map(item => (
            <li key={item.label}>
              <span>{label ? label(item.label) : item.label}</span>
              <span className="tnum">{item.share ? `${item.share}%` : '<1%'}</span>
            </li>
          ))}
        </ul>
      ) : <p className="caption muted">{tr('Нет данных', 'No data')}</p>}
      {coverage !== undefined && items.length > 0 && (
        <p className="caption muted">{tr(`Размечено ${coverage}% времени`, `Tagged for ${coverage}% of listening time`)}</p>
      )}
    </div>
  );
}

function TrackList<T extends PassportTrack>({ title, items, note }: {
  title: string;
  items: T[];
  note?: (track: T) => string;
}) {
  const { tr } = useT();
  const tracks = useApp(state => state.tracks);
  if (!items.length) return null;
  return (
    <div className="music-passport-tracks">
      <h4>{title}</h4>
      <ul>
        {items.map(item => {
          const track = tracks.get(item.id);
          const artist = item.artist || tr('Неизвестный исполнитель', 'Unknown artist');
          return (
            <li key={item.id}>
              <Cover url={track?.coverUrl ?? null} seed={item.id} size={36} />
              <div className="music-passport-track-info">
                <div className="ellipsis" title={item.title}>{item.title}</div>
                <div className="caption muted ellipsis" title={artist}>{artist}</div>
                {note && <div className="caption muted">{note(item)}</div>}
              </div>
              {track?.status === 'ok' && (
                <button type="button" className="icon-btn" aria-label={tr(
                  `Слушать «${item.title}» — ${artist}`,
                  `Play “${item.title}” by ${artist}`,
                )} onClick={() => void controller.playTracks([item.id], 0, {
                  type: 'library', label: tr('Музыкальный паспорт', 'Music Passport'),
                })}>
                  <Play size={16} weight="fill" aria-hidden="true" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function MusicPassport() {
  const { tr, language } = useT();
  const locale = language === 'en' ? 'en-US' : 'ru-RU';
  const [data, setData] = useState<PassportData | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState('recent');

  useEffect(() => {
    let active = true;
    void api.musicPassport().then(result => {
      if (active) setData(result);
    }).catch(() => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [attempt]);

  const monthly = data?.periods.find(period => period.key === selected);
  const period = monthly ?? data?.recent;
  const previous = monthly && data?.periods[data.periods.indexOf(monthly) - 1];
  const currentGenre = monthly?.genres[0]?.label;
  const previousGenre = previous?.genres[0]?.label;
  const genreChanged = monthly && previous && currentGenre && previousGenre
    && monthly.uniqueTracks >= 3 && previous.uniqueTracks >= 3
    && monthly.genreCoverage >= 70 && previous.genreCoverage >= 70
    && currentGenre.toLowerCase() !== previousGenre.toLowerCase();
  const maxMs = Math.max(1, ...(data?.periods.map(month => month.playedMs) ?? []));
  const periodTitle = monthly
    ? monthDate(monthly.key).toLocaleDateString(locale, { month: 'long', year: 'numeric' })
    : tr('Последние 90 дней', 'Last 90 days');
  const hasHistory = !!data && (data.periods.some(month => month.playedMs > 0) || data.forgotten.length > 0);

  return (
    <section className="music-passport" aria-labelledby="music-passport-title">
      <header className="music-passport-header">
        <Disc className="music-passport-disc" size={40} weight="duotone" aria-hidden="true" />
        <div>
          <h2 id="music-passport-title">{tr('Музыкальный паспорт', 'Music Passport')}</h2>
          <p className="muted">{tr('Как менялись ваши прослушивания и какие треки вы открыли.', 'How your listening changed and which tracks you discovered.')}</p>
        </div>
      </header>
      {!data && (failed ? (
        <div className="music-passport-feedback">
          <p role="status">{tr('Не удалось загрузить музыкальный паспорт.', 'Could not load your Music Passport.')}</p>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>
            {tr('Повторить', 'Retry')}
          </button>
        </div>
      ) : <p className="music-passport-feedback muted" role="status">{tr('Собираем историю…', 'Looking through your history…')}</p>)}
      {data && period && hasHistory && (
        <>
          <div className="music-passport-timeline" role="group" aria-label={tr('Период прослушивания', 'Listening period')}>
            <button type="button" className="music-passport-recent" aria-pressed={selected === 'recent'} onClick={() => setSelected('recent')}>
              {tr('90 дней', '90 days')}
            </button>
            <div className="music-passport-months">
              {data.periods.map(month => {
                const date = monthDate(month.key);
                const full = date.toLocaleDateString(locale, { month: 'long', year: 'numeric' });
                const time = fmtTotal(Math.round(month.playedMs / 1000));
                return (
                  <button type="button" key={month.key} aria-pressed={selected === month.key}
                    aria-label={`${full}, ${month.playedMs ? time : tr('нет прослушиваний', 'no listening')}`} title={`${full} · ${time}`}
                    onClick={() => setSelected(month.key)}>
                    <span className="music-passport-bar" aria-hidden="true">
                      <span style={{ height: `${month.playedMs ? Math.max(8, month.playedMs * 100 / maxMs) : 0}%` }} />
                    </span>
                    <span>{date.toLocaleDateString(locale, { month: 'short' }).replace(/\.$/, '')}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="music-passport-period-title" aria-live="polite">
            <h3>{periodTitle}</h3>
            {period.playedMs ? (
              <p className="muted">{tr(
                `${fmtTotal(Math.round(period.playedMs / 1000))} · Треков ${period.uniqueTracks} · Открытий ${period.discoveryCount}`,
                `${fmtTotal(Math.round(period.playedMs / 1000))} · ${period.uniqueTracks} tracks · ${period.discoveryCount} discoveries`,
              )}</p>
            ) : <p className="muted">{tr('За этот период пока нет прослушиваний.', 'No listening for this period yet.')}</p>}
            {genreChanged && <p className="music-passport-change">{tr(
              `Больше всего времени ушло на «${currentGenre}». Месяцем ранее лидировал жанр «${previousGenre}».`,
              `You spent the most time listening to ${currentGenre}. The previous month, it was ${previousGenre}.`,
            )}</p>}
          </div>
          {period.playedMs > 0 && (
            <>
              <div className="music-passport-metrics">
                <ShareList title={tr('Жанры', 'Genres')} items={period.genres} coverage={period.genreCoverage} />
                <ShareList title={tr('Эпохи записей', 'Release decades')} items={period.epochs} coverage={period.epochCoverage}
                  label={decade => tr(`${decade}-е`, `${decade}s`)} />
                <ShareList title={tr('Исполнители', 'Artists')} items={period.artists} />
              </div>
              <div className="music-passport-track-grid">
                <TrackList title={tr('Чаще всего звучали', 'Most listened to')} items={period.tracks} />
                <TrackList title={tr('Впервые в вашей истории', 'First in your history')} items={period.discoveries}
                  note={track => new Date(track.firstAt).toLocaleDateString(locale, { day: 'numeric', month: 'long' })} />
              </div>
            </>
          )}
          {data.forgotten.length > 0 && (
            <div className="music-passport-forgotten">
              <TrackList title={tr('Давно не звучали', 'Long time no play')} items={data.forgotten}
                note={track => new Date(track.lastAt).toLocaleDateString(locale, { month: 'long', year: 'numeric' })} />
            </div>
          )}
        </>
      )}
      {data && !hasHistory && (
        <p className="music-passport-feedback muted">
          {tr('Паспорт заполнится, когда появится история прослушиваний от 30 секунд.', 'Your passport will fill in after you listen to tracks for at least 30 seconds.')}
        </p>
      )}
    </section>
  );
}
