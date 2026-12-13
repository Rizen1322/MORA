import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, FileArrowUp, Link, MagnifyingGlass, Trash, X } from '@phosphor-icons/react';
import { api, ApiError, type ImportJob, type ImportRow } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { useApp } from '../store/app.ts';
import { useT } from '../i18n/index.ts';
import { Cover } from '../components/common.tsx';
import { openVersionPanel } from '../components/VersionPanel.tsx';
import { VersionTags } from '../components/VersionTags.tsx';
import { desktop } from '../lib/desktop.ts';
import { go, useRoute } from '../lib/router.ts';
import { refreshSpotifyConnection } from '../lib/spotify-connection.ts';
import { SpotifyImportDestination } from '../components/SpotifyCollections.tsx';

/**
 * Collection import: a link or an export file → metadata → matched recordings →
 * preview report → playlist. Connected Spotify collections import directly.
 */
export function ImportPage() {
  const { tr } = useT();
  const { parts, query } = useRoute();
  const reportId = parts[1];
  const retrySpotify = !!desktop?.openSpotifyUrl && query.get('spotify') === 'retry';
  const SOURCE: Record<string, string> = { spotify: 'Spotify', apple: 'Apple Music', youtube: 'YouTube', soundcloud: 'SoundCloud', yandex: tr('Яндекс Музыка', 'Yandex Music'), file: tr('Файл', 'File') };
  const STATUS: Record<ImportRow['status'], string> = { matched: tr('Найдено', 'Matched'), uncertain: tr('Проверьте', 'Check'), missing: tr('Не найдено', 'Missing'), pending: tr('Ищем…', 'Searching…') };
  const [url, setUrl] = useState('');
  const [jobs, setJobs] = useState<ImportJob[]>([]);
  const [job, setJob] = useState<ImportJob | null>(null);
  const [spotify, setSpotify] = useState<{ title: string; cover: string | null; url: string }>();
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [page, setPage] = useState(0);
  const [confirmedPartialId, setConfirmedPartialId] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [withUncertain, setWithUncertain] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const toast = useApp((s) => s.toast);
  const refreshList = () => void api.imports().then((r) => setJobs(r.jobs)).catch(() => {});
  useEffect(refreshList, []);

  useEffect(() => {
    if (!job || job.state !== 'matching') return;
    const id = job.id;
    const refresh = () => void api.importJob(id).then(j => {
      setJob(current => current?.id === id && current.state === 'matching' ? mergeImportProgress(current, j.rows, j.state, j.error) : current);
    }).catch(() => {});
    const progress = (event: Event) => {
      const e = (event as CustomEvent<{ jobId: string; rows?: ImportRow[]; state?: ImportJob['state']; error?: string | null; finished?: boolean }>).detail;
      if (e.jobId !== id) return;
      if (e.finished) { refresh(); refreshList(); return; }
      if (e.rows?.length) setJob(current => current?.id === id && current.state === 'matching' ? mergeImportProgress(current, e.rows!) : current);
    };
    window.addEventListener('mora:import-progress', progress);
    window.addEventListener('mora:events-connected', refresh);
    refresh();
    return () => {
      window.removeEventListener('mora:import-progress', progress);
      window.removeEventListener('mora:events-connected', refresh);
    };
  }, [job?.id, job?.state]);

  const open = useCallback((next: ImportJob) => {
    setSpotify(undefined); setPage(0); setWithUncertain(false); setConfirmedPartialId(undefined); setJob(next);
  }, []);

  useEffect(() => {
    if (!reportId) return;
    let active = true;
    setBusy(true); setReading(retrySpotify); setError(null);
    async function loadReport(id: string) {
      try {
        const next = await api.importJob(id);
        if (!active) return;
        open(next);
        if (!retrySpotify || !next.spotifyRetryUrl) return;
        setUrl(next.spotifyRetryUrl);
        const preview = await api.spotifyImportPreview(next.spotifyRetryUrl);
        if (!active) return;
        if (!preview) throw new Error(tr('Подключите Spotify, чтобы прочитать плейлист целиком.', 'Connect Spotify to read the full playlist.'));
        setJob(null); setSpotify({ ...preview, url: next.spotifyRetryUrl });
      } catch (e) {
        if (active) {
          if (retrySpotify && e instanceof ApiError && e.status === 401) void refreshSpotifyConnection();
          setError((e as Error).message);
        }
      } finally {
        if (active) { setBusy(false); setReading(false); }
      }
    }
    void loadReport(reportId);
    return () => { active = false; };
  }, [reportId, retrySpotify, open, tr]);

  const closeReport = () => {
    if (reportId) go('/import');
    else { setJob(null); setSpotify(undefined); }
  };

  const start = async (body: Parameters<typeof api.startImport>[0]) => {
    setBusy(true); setReading(true); setError(null);
    try {
      if (desktop?.openSpotifyUrl && body.url && /^(?:spotify:|https:\/\/open\.spotify\.com\/)/i.test(body.url)) {
        const preview = await api.spotifyImportPreview(body.url);
        if (preview) { setJob(null); setSpotify({ ...preview, url: body.url }); return; }
      }
      const j = await api.startImport(body);
      open(j); refreshList();
    }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); setReading(false); }
  };
  const resolve = async (row: ImportRow, choice: Parameters<typeof api.resolveImport>[2]) => {
    if (!job) return;
    try {
      const updated = await api.resolveImport(job.id, row.position, choice);
      setJob(current => current?.id === job.id ? updated : current);
    } catch (e) { toast((e as Error).message, 'error'); }
  };
  const pick = (row: ImportRow) => openVersionPanel({
    title: row.title, artist: row.artist, duration: row.duration ?? 0,
    onPick: (p) => void resolve(row, 'trackId' in p ? p : { provider: p.audioProvider, externalId: p.externalId, title: p.title, artist: p.artist, duration: p.duration, coverUrl: p.coverUrl, labels: p.labels }),
  });
  const create = async () => {
    if (!job) return;
    setBusy(true);
    try {
      const j = await api.importPlaylist(job.id, withUncertain, confirmedPartialId === job.id);
      setJob(current => current?.id === job.id ? j : current); refreshList();
      await useApp.getState().loadPlaylists();
      await useApp.getState().loadLibrary();
      toast(tr('Плейлист готов', 'Playlist ready'), 'success');
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const c = job ? job.rows.reduce((a, r) => { a[r.status]++; return a; }, { matched: 0, uncertain: 0, missing: 0, pending: 0 }) : null;
  const pageSize = 80;

  return <div className="main-inner import-page">
    <h1 className="page-title">{tr('Импорт плейлиста', 'Import playlist')}</h1>
    <p className="page-intro">{tr('Вставьте ссылку на плейлист Яндекс Музыки, Spotify, Apple Music, YouTube или SoundCloud. С подключённым Spotify или Яндексом треки переносятся напрямую. Можно также загрузить CSV, JSON или M3U.', 'Paste a playlist link from Yandex Music, Spotify, Apple Music, YouTube, or SoundCloud. With Spotify or Yandex connected, tracks import directly. You can also load CSV, JSON, or M3U.')}</p>
    <form className="search-bar import-bar" onSubmit={(e) => { e.preventDefault(); if (url.trim()) void start({ url: url.trim() }); }}>
      <Link size={20} aria-hidden="true" />
      <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={tr('Ссылка на плейлист', 'Playlist link')} aria-label={tr('Ссылка на плейлист', 'Playlist link')} />
      <button className="btn btn-primary btn-sm" disabled={busy || !url.trim()}>{reading ? tr('Читаем…', 'Reading…') : tr('Прочитать', 'Read')}</button>
    </form>
    <div className="import-actions">
      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => file.current?.click()}><FileArrowUp size={16} /> {tr('Выбрать файл', 'Choose file')}</button>
      <input ref={file} type="file" hidden accept=".csv,.json,.m3u,.m3u8,.txt" onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void start({ file: { name: f.name, text: await f.text() } }); }} />
      {error && <span className="small error-text" role="alert">{error}</span>}
    </div>
    {reading && <p className="small muted" role="status">{tr('Читаем данные из источника…', 'Reading source data…')}</p>}

    {spotify && <section className="section import-report">
      <div className="import-head">
        <Cover url={spotify.cover} seed={spotify.url} size={72} />
        <div className="import-head-text">
          <h2>{spotify.title}</h2>
          <p className="small muted">{tr('Оригинальные треки Spotify', 'Original Spotify tracks')}</p>
        </div>
        <button className="icon-btn" aria-label={tr('Закрыть импорт', 'Close import')} onClick={closeReport}><X size={20} /></button>
      </div>
      <SpotifyImportDestination key={spotify.url} source={{ url: spotify.url }} suggested={spotify.title} />
    </section>}

    {!job && !spotify && jobs.length > 0 && <section className="section"><h2 className="section-title">{tr('Недавние импорты', 'Recent imports')}</h2>
      {jobs.map((j) => <div key={j.id} className="download-row">
        <button className="download-main" onClick={() => void api.importJob(j.id).then(open, e => setError(e.message))}>
          <Cover url={j.cover} seed={j.id} size={44} />
          <span className="download-text"><strong className="ellipsis">{j.name}</strong><span className="small muted">{SOURCE[j.source] ?? j.source} · {j.state === 'matching' ? tr('сопоставляется', 'matching') : j.state === 'done' ? tr('плейлист создан', 'playlist created') : tr('ждёт подтверждения', 'awaiting confirmation')}{j.counts ? tr(` · найдено ${j.counts.matched}, проверить ${j.counts.uncertain}, нет ${j.counts.missing}`, ` · matched ${j.counts.matched}, check ${j.counts.uncertain}, missing ${j.counts.missing}`) : ''}</span></span>
        </button>
        <button className="icon-btn" aria-label={tr('Удалить отчёт', 'Delete report')} onClick={() => void api.deleteImport(j.id).then(refreshList)}><Trash size={18} /></button>
      </div>)}
    </section>}

    {job && c && <section className="section import-report">
      <div className="import-head">
        <Cover url={job.cover} seed={job.id} size={72} />
        <div className="import-head-text">
          <h2>{job.name}</h2>
          <p className="small muted">{SOURCE[job.source] ?? job.source} · {tr('прочитано', 'read')} {job.rows.length}{job.total !== null ? ` ${tr('из', 'of')} ${job.total}` : job.spotifyRetryUrl && tr(' · всего неизвестно', ' · total unknown')}</p>
          {!job.complete && <p className="small warn-text">{job.spotifyRetryUrl
            ? tr('Spotify показал только часть плейлиста.', 'Spotify returned only part of the playlist.')
            : <>{job.note ?? tr('Источник показал не весь список.', 'Source returned only part of the list.')} {tr('Остальное без входа недоступно — проверьте, прежде чем создавать.', 'The rest is unavailable without signing in — review before creating.')}</>}</p>}
          {desktop?.openSpotifyUrl && job.spotifyRetryUrl && !reading && <a className="btn btn-secondary btn-sm import-retry"
            href={`#/sources/spotify?${new URLSearchParams({ retryImport: job.id })}`}>{tr('Подключить Spotify и повторить', 'Connect Spotify and retry')}</a>}
          <div className="import-counts"><span className="tag ok">{tr('Найдено', 'Matched')} {c.matched}</span><span className="tag warn">{tr('Проверьте', 'Check')} {c.uncertain}</span><span className="tag">{tr('Не найдено', 'Missing')} {c.missing}</span>{c.pending > 0 && <span className="tag">{tr('Ищем', 'Searching')} {c.pending}</span>}</div>
        </div>
        <button className="icon-btn" aria-label={tr('Закрыть отчёт', 'Close report')} onClick={closeReport}><X size={20} /></button>
      </div>
      {job.state === 'matching' && <div className="progress" aria-label={tr('Сопоставление', 'Matching')}><i style={{ width: `${Math.round(((job.rows.length - c.pending) / Math.max(1, job.rows.length)) * 100)}%` }} /></div>}
      <div className="import-rows">
        {job.rows.slice(page * pageSize, (page + 1) * pageSize).map((r) => <div key={r.position} className={`import-row ${r.status}`}>
          <span className="import-pos tnum">{r.position + 1}</span>
          <div className="import-cell"><strong className="ellipsis">{r.title}</strong><span className="small muted ellipsis">{r.artist}{r.duration ? ` · ${fmtTime(r.duration)}` : ''}</span></div>
          <div className="import-cell">{r.candidate ? <><strong className="ellipsis">{r.candidate.title} <VersionTags labels={r.candidate.labels} /></strong>
            <span className="small muted ellipsis">{r.candidate.artist} · {r.candidate.provider === 'youtube' ? 'YouTube' : 'SoundCloud'}{r.candidate.duration ? ` · ${fmtTime(r.candidate.duration)}` : ''}{r.how === 'user' ? tr(' · выбрано вами', ' · chosen by you') : r.how === 'source' ? tr(' · из плейлиста', ' · from playlist') : tr(` · уверенность ${Math.round(r.confidence * 100)}%`, ` · confidence ${Math.round(r.confidence * 100)}%`)}</span></> : <span className="small muted">{STATUS[r.status]}</span>}</div>
          <span className={`tag ${r.status === 'matched' ? 'ok' : r.status === 'uncertain' ? 'warn' : ''}`}>{STATUS[r.status]}</span>
          <div className="import-row-actions">
            {r.status === 'uncertain' && <button className="icon-btn" aria-label={tr('Принять вариант', 'Accept match')} title={tr('Принять', 'Accept')} onClick={() => void resolve(r, r.candidate!)}><Check size={17} /></button>}
            {r.status !== 'pending' && <button className="icon-btn" aria-label={tr('Найти вручную', 'Find manually')} title={tr('Найти вручную', 'Find manually')} onClick={() => pick(r)}><MagnifyingGlass size={17} /></button>}
            {(r.status === 'uncertain' || (r.status === 'matched' && r.how !== 'source')) && <button className="icon-btn" aria-label={tr('Пропустить', 'Skip')} title={tr('Не добавлять', 'Do not add')} onClick={() => void resolve(r, null)}><X size={17} /></button>}
          </div>
        </div>)}
      </div>
      {job.rows.length > pageSize && <div className="import-footer" aria-label={tr('Страницы отчёта', 'Report pages')}>
        <button className="btn btn-ghost btn-sm" disabled={!page} onClick={() => setPage(page - 1)}>{tr('Назад', 'Previous')}</button>
        <span className="small">{page * pageSize + 1}–{Math.min((page + 1) * pageSize, job.rows.length)} {tr('из', 'of')} {job.rows.length}</span>
        <button className="btn btn-ghost btn-sm" disabled={(page + 1) * pageSize >= job.rows.length} onClick={() => setPage(page + 1)}>{tr('Дальше', 'Next')}</button>
      </div>}
      <div className="import-footer">
        {!job.complete && <label className="source-check"><input type="checkbox" checked={confirmedPartialId === job.id} onChange={(e) => setConfirmedPartialId(e.target.checked ? job.id : undefined)} /> {tr('Создать из доступной части списка', 'Create from available part of list')}</label>}
        <label className="source-check"><input type="checkbox" checked={withUncertain} onChange={(e) => setWithUncertain(e.target.checked)} /> {tr('Добавить и непроверенные', 'Include unchecked')} ({c.uncertain})</label>
        {job.playlistId && <a className="btn btn-ghost btn-sm" href={`#/playlist/${job.playlistId}`}>{tr('Открыть плейлист', 'Open playlist')}</a>}
        <button className="btn btn-primary" disabled={busy || job.state === 'matching' || (!job.complete && confirmedPartialId !== job.id) || !(c.matched + (withUncertain ? c.uncertain : 0))} onClick={() => void create()}>
          {job.playlistId ? tr('Обновить плейлист', 'Update playlist') : `${tr('Создать плейлист', 'Create playlist')} · ${c.matched + (withUncertain ? c.uncertain : 0)}`}</button>
      </div>
      <p className="caption muted">{tr('Ненайденные позиции остаются в этом отчёте со своим местом в списке: найдите их вручную, и они встанут на своё место в плейлисте. Звук скачивается при первом прослушивании.', 'Missing items keep their slot in this report: match them manually and they will be placed in order in the playlist. Audio downloads on first play.')}</p>
    </section>}
  </div>;
}

function mergeImportProgress(job: ImportJob, rows: ImportRow[], state = job.state, error = job.error): ImportJob {
  const completed = new Map(rows.filter(row => row.status !== 'pending').map(row => [row.position, row]));
  return { ...job, state, error, rows: job.rows.map(row => row.status === 'pending' ? completed.get(row.position) ?? row : row) };
}
