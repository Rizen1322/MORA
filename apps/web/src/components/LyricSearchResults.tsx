import { useEffect, useState } from 'react';
import { ArrowClockwise, Play } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';
import { Cover } from './common.tsx';
import { SearchEmpty } from './SearchControls.tsx';

type Results = Awaited<ReturnType<typeof api.searchLyrics>>;
type Response = { query: string; data: Results | null };

export function LyricSearchResults({ query, pendingInput }: { query: string; pendingInput: boolean }) {
  const { tr } = useT();
  const tracks = useApp(state => state.tracks);
  const hidden = useApp(state => state.hiddenTracks);
  const [response, setResponse] = useState<Response>();
  const [attempt, setAttempt] = useState(0);
  const valid = /[\p{L}\p{N}]/u.test(query);

  useEffect(() => {
    if (!valid) return;
    const request = new AbortController();
    api.searchLyrics(query, request.signal).then(data => {
      if (!request.signal.aborted) setResponse({ query, data });
    }).catch(() => {
      if (!request.signal.aborted) setResponse({ query, data: null });
    });
    return () => request.abort();
  }, [query, valid, attempt]);

  const current = response?.query === query ? response : undefined;
  const play = async (item: Results['items'][number]) => {
    await controller.playTracks([item.trackId], 0, { type: 'search', label: query }, undefined, undefined, item.position ?? 0);
    if (item.position === null && controller.currentEntry?.trackId === item.trackId) useApp.getState().setPanel('lyrics');
  };
  const coverage = tr('Поиск по доступным текстам песен в вашей медиатеке.', 'Searches available song lyrics in your library.');
  if (pendingInput || (valid && !current)) {
    return <p className="muted small" role="status">{tr('Ищем по текстам…', 'Searching lyrics…')}</p>;
  }
  if (!valid) return <SearchEmpty title={tr('Найдите песню по строке', 'Find a song by its lyrics')} detail={coverage} />;
  if (!current?.data) {
    return <div className="search-error" role="alert">
      <span>{tr('Не удалось выполнить поиск по текстам.', 'Could not search song lyrics.')}</span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setResponse(undefined); setAttempt(value => value + 1); }}>
        <ArrowClockwise size={15} aria-hidden="true" />{tr('Повторить', 'Retry')}
      </button>
    </div>;
  }
  const items = current.data.items.flatMap(item => {
    const track = tracks.get(item.trackId);
    return track && !hidden.has(track.id) && (track.binding?.assetId ?? track.id) === item.recordingId ? [{ item, track }] : [];
  });
  if (!items.length) return <SearchEmpty title={tr('Совпадений нет', 'No lyric matches')}
    detail={current.data.indexedTracks ? tr('Попробуйте более короткую строчку или соседние слова.', 'Try a shorter phrase or nearby words.')
      : tr('В медиатеке пока нет доступных текстов.', 'Your library has no available lyrics yet.')} />;
  return <section className="search-section">
    <div className="search-section-head"><h2>{tr('Совпадения в текстах', 'Lyric matches')}</h2></div>
    <p className="muted small" role="status">{coverage}</p>
    {items.map(({ track, item }) => {
      const position = item.position;
      const action = position === null ? tr('Играть и открыть текст', 'Play and open lyrics')
        : tr(`Играть с ${fmtTime(position)}`, `Play from ${fmtTime(position)}`);
      return <div className="search-row lyric-search-row" key={track.id}>
        <button type="button" className="search-row-main" data-search-result="" onClick={() => void play(item)}
          disabled={track.status !== 'ok'} aria-label={`${action} · ${track.title} · ${track.artist}`}>
          <Cover url={track.coverUrl} seed={track.id} size={44} />
          <span className="search-row-text">
            <strong>{track.title}</strong>
            <span className="muted small">{track.artist}</span>
            <span className="lyric-search-line">{item.text.slice(0, item.start)}<mark>{item.text.slice(item.start, item.end)}</mark>{item.text.slice(item.end)}</span>
          </span>
          <span className="search-row-time tnum">
            <Play size={14} weight="fill" aria-hidden="true" /> {position === null ? tr('Текст', 'Lyrics') : fmtTime(position)}
          </span>
        </button>
      </div>;
    })}
  </section>;
}
