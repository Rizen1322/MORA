import { useEffect, useRef, useState } from 'react';
import { ArrowClockwise, Heart, Pause, Play } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { api, type YandexLikesDestination, type YandexLikesJob } from '../lib/api.ts';
import { useApp } from '../store/app.ts';

export function YandexLikesImport() {
  const { tr } = useT();
  const playlists = useApp(s => s.playlists);
  const [job, setJob] = useState<YandexLikesJob | null>(null);
  const [destination, setDestination] = useState('liked');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const alive = useRef(true);
  const actionRevision = useRef(0);

  useEffect(() => {
    alive.current = true;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const revision = actionRevision.current;
      try {
        const next = await api.yandexLikesJob();
        if (!disposed && revision === actionRevision.current && revision % 2 === 0) { setJob(next); setOffline(false); }
      } catch {
        if (!disposed) setOffline(true);
      }
      if (!disposed) timer = setTimeout(refresh, 2000);
    };
    void refresh();
    return () => { disposed = true; alive.current = false; clearTimeout(timer); };
  }, []);

  const act = async (kind: 'start' | 'pause' | 'resume' | 'retry' | 'cancel') => {
    setBusy(true);
    setError('');
    actionRevision.current++;
    const target: YandexLikesDestination | undefined = destination === 'liked' ? undefined
      : destination === 'new' ? { playlistName: name.trim() } : { playlistId: destination };
    try {
      const next = await (kind === 'start' ? api.startYandexLikes(target) : kind === 'pause' ? api.pauseYandexLikes()
        : kind === 'cancel' ? api.cancelYandexLikes() : api.resumeYandexLikes(kind === 'retry'));
      if (alive.current) setJob(next);
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      actionRevision.current++;
      if (alive.current) setBusy(false);
    }
  };

  const active = job?.state === 'running' || job?.state === 'listing';
  const canStart = !job || job.state === 'done' || job.state === 'cancelled';
  const processed = job ? job.done + job.failed + job.skipped : 0;
  const labels = {
    listing: tr('Получаем список…', 'Getting tracks…'),
    running: tr('Подготавливаем треки', 'Preparing tracks'),
    paused: tr('На паузе', 'Paused'),
    done: tr('Готово', 'Complete'),
    cancelled: tr('Остановлен', 'Stopped'),
    error: tr('Нужен повтор', 'Retry needed'),
  };

  return <section className="yandex-likes-import" aria-labelledby="yandex-likes-title">
    <div><Heart size={20} aria-hidden="true" /><h3 id="yandex-likes-title">{tr('Импорт любимых треков', 'Import liked tracks')}</h3></div>
    <p className="small muted">{tr('Сохраните лайки Яндекса в «Любимое» или соберите из них плейлист MORA.', 'Save your Yandex likes to Liked Songs or turn them into a MORA playlist.')}</p>
    {canStart && <form className="likes-import-form" onSubmit={event => { event.preventDefault(); void act('start'); }}>
      <label className="field">{tr('Куда сохранить', 'Save to')}
        <select className="select" value={destination} disabled={busy || job?.busy} onChange={event => setDestination(event.target.value)}>
          <option value="liked">{tr('Любимое', 'Liked Songs')}</option>
          <option value="new">{tr('Новый плейлист', 'New playlist')}</option>
          {playlists.map(playlist => <option key={playlist.id} value={playlist.id}>{playlist.name}</option>)}
        </select>
      </label>
      {destination === 'new' && <label className="field">{tr('Название плейлиста', 'Playlist name')}
        <input className="input" value={name} onChange={event => setName(event.target.value)} placeholder={tr('Любимое из Яндекса', 'Yandex likes')} required maxLength={120} />
      </label>}
      <button className="btn btn-primary" type="submit"
        disabled={busy || offline || job?.busy || (destination === 'new' && !name.trim())}>{tr('Начать импорт', 'Start import')}</button>
    </form>}
    {job && <div className="likes-import-progress">
      <div className="likes-import-progress-head">
        <span className="small" role="status">{labels[job.state]}{job.total > 0 && ' · ' + processed + ' / ' + job.total}</span>
        <span className="small muted">{job.playlist?.name ?? tr('Любимое', 'Liked Songs')}</span>
      </div>
      {job.total > 0 && <progress aria-label={tr('Прогресс импорта лайков', 'Liked tracks import progress')} max={job.total} value={processed} />}
      <p className="caption muted">
        {tr('Готово: ', 'Ready: ')}{job.done}
        {job.failed ? tr(' · Ошибок: ', ' · Failed: ') + job.failed : ''}
        {job.skipped ? tr(' · Пропущено: ', ' · Skipped: ') + job.skipped : ''}
      </p>
      {job.message && <p className="small muted">{job.message}</p>}
      <div className="likes-import-actions">
        {active && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void act('pause')}><Pause size={16} />{tr('Приостановить', 'Pause')}</button>}
        {!active && !canStart && <button className="btn btn-secondary btn-sm" disabled={busy || job.busy || job.playlist?.exists === false} onClick={() => void act('resume')}><Play size={16} />{tr('Продолжить', 'Resume')}</button>}
        {!active && job.state !== 'cancelled' && job.failed > 0 && <button className="btn btn-ghost btn-sm" disabled={busy || job.busy || job.playlist?.exists === false} onClick={() => void act('retry')}><ArrowClockwise size={16} />{tr('Повторить ошибки', 'Retry failed')}</button>}
        {!canStart && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void act('cancel')}>{tr('Завершить импорт', 'Stop import')}</button>}
        {job.done > 0 && job.playlist?.exists !== false && <a className="btn btn-ghost btn-sm" href={job.playlist ? '#/playlist/' + job.playlist.id : '#/liked'}>
          {job.playlist ? tr('Открыть плейлист', 'Open playlist') : tr('Открыть Любимое', 'Open Liked Songs')}
        </a>}
      </div>
    </div>}
    {error && <p className="small error-text" role="alert">{error}</p>}
    {offline && <p className="small muted" role="status">{tr('Нет связи с MORA. Прогресс сохранён.', 'MORA is offline. Your progress is saved.')}</p>}
  </section>;
}
