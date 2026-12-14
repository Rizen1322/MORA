import { useEffect, useMemo, useState } from 'react';
import { ArrowClockwise, Pause, Play, Trash, X } from '@phosphor-icons/react';
import { api, type DownloadUsage } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';
import { useDownloads } from '../store/downloads.ts';
import { Cover } from '../components/common.tsx';
import { useT } from '../i18n/index.ts';

const MB = 1024 * 1024;
const GB = 1024 * MB;

/**
 * Offline copies: downloaded tracks never leave the device by cache cleanup.
 * The audio cache (recently played search results) is separate and limited.
 */
export function DownloadsPage() {
  const { tr, language } = useT();
  const isEn = language === 'en';
  const mb = (b: number) => (b >= GB ? `${isEn ? (b / GB).toFixed(1) : (b / GB).toFixed(1).replace('.', ',')} ${tr('ГБ', 'GB')}` : `${Math.round(b / MB)} ${tr('МБ', 'MB')}`);
  const STATE: Record<string, string> = isEn
    ? { queued: 'Queued', downloading: 'Downloading', waiting: 'Waiting for connection', paused: 'Paused', failed: 'Error', cancelled: 'Cancelled', done: 'Done' }
    : { queued: 'В очереди', downloading: 'Скачивается', waiting: 'Ждём подключения', paused: 'На паузе', failed: 'Ошибка', cancelled: 'Отменено', done: 'Готово' };
  const jobs = useDownloads((s) => s.jobs);
  const load = useDownloads((s) => s.load);
  const tracks = useApp((s) => s.tracks);
  const toast = useApp((s) => s.toast);
  const [usage, setUsage] = useState<DownloadUsage | null>(null);
  const refresh = () => { void load(); void api.downloads().then((r) => setUsage(r.usage)).catch(() => {}); };
  useEffect(refresh, []);
  const active = [...jobs.values()].filter((j) => j.state !== 'done' && j.state !== 'cancelled');
  const pinned = useMemo(() => {
    const downloaded = new Set([...jobs.values()].filter(job => job.state === 'done').map(job => job.trackId));
    return [...tracks.values()].filter(t => t.pinned || downloaded.has(t.id)).sort((a, b) => a.title.localeCompare(b.title, isEn ? 'en' : 'ru'));
  }, [tracks, jobs, isEn]);
  const act = (id: string, a: 'pause' | 'resume' | 'cancel' | 'retry') => void api.downloadAction(id, a).then(refresh).catch((e) => toast((e as Error).message, 'error'));

  return <div className="main-inner downloads-page">
    <h1 className="page-title">{tr('Загрузки', 'Downloads')}</h1>
    <p className="page-intro">{tr('Скачанные треки играют без интернета. Подготовка к AutoMix (анализ, вокал) идёт отдельно и не мешает слушать.', 'Downloaded tracks play offline. AutoMix preparation runs separately without interrupting playback.')}</p>

    {active.length > 0 && <section className="section">
      <h2 className="section-title">{tr('Скачивается', 'Downloading')}</h2>
      {active.map((j) => <div key={j.id} className="download-row">
        <div className="download-text"><strong className="ellipsis">{j.title || tr('Трек', 'Track')}</strong>
          <span className={`small ${j.state === 'failed' ? 'error-text' : 'muted'}`}>{j.error && j.state !== 'downloading' ? j.error : STATE[j.state]}{j.state === 'downloading' ? ` · ${Math.round(j.progress * 100)}%` : ''}</span>
          {j.state === 'downloading' && <div className="progress"><i style={{ width: `${Math.round(j.progress * 100)}%` }} /></div>}
        </div>
        <div className="download-actions">
          {(j.state === 'queued' || j.state === 'downloading' || j.state === 'waiting') && <button className="icon-btn" aria-label={tr('Пауза', 'Pause')} onClick={() => act(j.id, 'pause')}><Pause size={18} /></button>}
          {(j.state === 'paused' || j.state === 'failed') && <button className="icon-btn" aria-label={tr('Повторить', 'Retry')} onClick={() => act(j.id, 'retry')}><ArrowClockwise size={18} /></button>}
          <button className="icon-btn" aria-label={tr('Отменить', 'Cancel')} onClick={() => act(j.id, 'cancel')}><X size={18} /></button>
        </div>
      </div>)}
    </section>}

    <section className="section">
      <h2 className="section-title">{tr('Скачано', 'Downloaded')} · {pinned.length}</h2>
      {!pinned.length && <p className="muted">{tr('Пока ничего. В меню трека или результата поиска выберите «Скачать».', 'Nothing here yet. Choose "Download" from any track or search result menu.')}</p>}
      {pinned.map((t, i) => <div key={t.id} className="download-row">
        <button className="download-main" onClick={() => void controller.playTracks(pinned.map((x) => x.id), i, { type: 'library', label: tr('Загрузки', 'Downloads') })} aria-label={`${tr('Слушать', 'Play')}: ${t.title}`}>
          <Cover url={t.coverUrl} seed={t.album || t.id} size={44} />
          <span className="download-text"><strong className="ellipsis">{t.title}</strong><span className="small muted ellipsis">{t.artist} · {t.codec ?? tr('аудио', 'audio')}{t.bitrate ? ` ${Math.round(t.bitrate / 1000)} ${tr('кбит/с', 'kbps')}` : ''} · {fmtTime(t.duration)} · {t.analysis.status === 'done' ? tr('готов к AutoMix', 'AutoMix ready') : tr('анализ в фоне', 'analyzing in background')}</span></span>
          <Play size={18} weight="fill" className="download-play" />
        </button>
        <button className="icon-btn" aria-label={`${tr('Удалить загрузку', 'Remove download')}: ${t.title}`} title={tr('Удалить загрузку (файл станет обычным кэшем)', 'Remove download (moves back to regular cache)')} onClick={() => void api.removeDownload(t.id).then(() => { useApp.getState().patchTrack(t.id, { pinned: false }); refresh(); })}><Trash size={18} /></button>
      </div>)}
    </section>

    {usage && <section className="section downloads-usage">
      <h2 className="section-title">{tr('Место на диске', 'Disk usage')}</h2>
      <div className="setting"><div><strong>{tr('Скачанное', 'Downloaded')}</strong><p className="small muted">{tr('Не удаляется автоматически', 'Never cleared automatically')}</p></div><span className="tnum">{mb(usage.pinnedBytes)}</span></div>
      <div className="setting"><div><strong>{tr('Общий кэш звука', 'Shared audio cache')}</strong><p className="small muted">{tr('Старое удаляется само, когда превышен предел. Текущий и следующий трек защищены.', 'Older items are evicted automatically when over the limit. Current and next tracks are protected.')}</p></div>
        <span className="tnum">{mb(usage.cacheBytes)} {tr('из', 'of')}</span>
        <select className="select" aria-label={tr('Предел кэша', 'Cache limit')} value={String(Math.round(usage.limitBytes / MB))} onChange={(e) => void api.setCacheLimit(Number(e.target.value)).then((r) => setUsage(r.usage))}>
          {[...new Set([512, 1024, 2048, 4096, 5120, 8192, 10240, 20480, Math.round(usage.limitBytes / MB)])].sort((a, b) => a - b).map((v) => <option key={v} value={v}>{mb(v * MB)}</option>)}
        </select>
        <button className="btn btn-ghost btn-sm" onClick={() => void api.clearAudioCache().then((r) => { setUsage(r.usage); toast(r.removed ? tr(`Удалено файлов: ${r.removed}`, `Removed files: ${r.removed}`) : tr('Нечего очищать', 'Nothing to clear')); })}>{tr('Очистить кэш', 'Clear cache')}</button></div>
      {usage.freeBytes !== null && <p className="small muted">{tr('Свободно на диске', 'Free disk space')}: {mb(usage.freeBytes)}</p>}
    </section>}
  </div>;
}
