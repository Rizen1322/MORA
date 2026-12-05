import { useEffect, useRef, useState } from 'react';
import { desktop, type AppUpdateStatus } from '../lib/desktop.ts';
import { splashing } from '../lib/splash.ts';
import { useApp } from '../store/app.ts';

type UpdateAction = 'check' | 'update' | 'cancel';
const releasesUrl = 'https://github.com/Rizen1322/MORA/releases';
let activeUpdate: AbortController | null = null;

function ReleaseNotes() {
  const [failed, setFailed] = useState(false);
  return <>
    <a className="context-link" href={releasesUrl} target="_blank" rel="noreferrer" onClick={event => {
      if (!desktop?.openReleaseNotes) return;
      event.preventDefault();
      setFailed(false);
      void desktop.openReleaseNotes().catch(() => setFailed(true));
    }}>Что нового</a>
    {failed && <span className="caption muted" role="status">Не удалось открыть браузер.</span>}
  </>;
}

function useAppUpdates() {
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState<UpdateAction | null>(null);
  useEffect(() => {
    if (!desktop?.onAppUpdate) return;
    let active = true;
    let received = false;
    const unsubscribe = desktop.onAppUpdate((value) => { received = true; if (active) setStatus(value); });
    void desktop.appUpdateStatus().then((value) => { if (active && !received) setStatus(value); }).catch(() => {
      if (active) setError('Не удалось получить статус обновления');
    });
    return () => { active = false; unsubscribe(); };
  }, []);
  const act = async (next: UpdateAction) => {
    if (!desktop || (next === 'update' && activeUpdate)) return;
    setError('');
    setAction(next);
    try {
      if (next === 'cancel') {
        activeUpdate?.abort();
        await desktop.appUpdateCancel();
      } else if (next === 'check') {
        await desktop.appUpdateCheck();
      } else {
        const run = new AbortController();
        activeUpdate = run;
        try {
          const ready = status?.phase === 'downloaded' ? status : await desktop.appUpdateDownload();
          if (!run.signal.aborted && ready.phase === 'downloaded' && ready.version === status?.version) {
            await desktop.appUpdateInstall();
          }
        } finally { activeUpdate = null; }
      }
    } catch { setError('Не удалось выполнить действие. Повторите попытку после окончания других операций.'); }
    finally { setAction(current => current === next ? null : current); }
  };
  return { status, error, action, act };
}

export function StartupUpdateBanner() {
  const { status, error, action, act } = useAppUpdates();
  const autoUpdateOnLaunch = useApp((st) => !!st.settings?.desktop?.autoUpdateOnLaunch);
  const autoTriggered = useRef<string | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [introDone, setIntroDone] = useState(() => !splashing);
  const phase = status?.phase;
  const candidate = phase === 'available' || phase === 'downloaded' || phase === 'downloading' || phase === 'installing' ? status?.version : null;
  useEffect(() => {
    if (!splashing) { setIntroDone(true); return; }
    const finish = () => setIntroDone(true);
    window.addEventListener('mora-splash', finish, { once: true });
    return () => window.removeEventListener('mora-splash', finish);
  }, []);
  useEffect(() => { if (candidate) setVersion(candidate); }, [candidate]);
  useEffect(() => {
    if (!autoUpdateOnLaunch || !introDone || !status?.version || action !== null) return;
    if (phase !== 'available' && phase !== 'downloaded') return;
    if (autoTriggered.current === status.version) return;
    autoTriggered.current = status.version;
    void act('update');
  }, [autoUpdateOnLaunch, introDone, phase, status?.version, action]);
  if (!introDone || !version || version === dismissed || phase === 'current' || phase === 'disabled') return null;

  const downloading = phase === 'downloading' || (phase === 'available' && action === 'update');
  const installing = phase === 'installing' || (phase === 'downloaded' && action === 'update');
  const checking = phase === 'checking' || action === 'check';
  const message = error || status?.error || (installing ? 'Устанавливаем обновление и перезапускаем MORA…'
    : checking ? 'Проверяем обновления…'
    : downloading ? `Скачиваем обновление · ${status?.percent ?? 0}%`
    : 'MORA обновится в фоне и перезапустится после загрузки.');
  return (
    <aside className="update-banner" aria-labelledby="update-title">
      <div role="status">
        <h2 id="update-title">Обновление MORA {version}</h2>
        <p>{message}</p>
      </div>
      {downloading && <progress max={100} value={status?.percent ?? 0} aria-label="Загрузка обновления" />}
      {!installing && <div className="update-banner-actions">
        {downloading ? <button type="button" className="btn btn-ghost btn-sm" disabled={phase !== 'downloading' || action === 'cancel'} onClick={() => void act('cancel')}>Отменить</button>
          : <>
            <ReleaseNotes />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDismissed(version)}>Позже</button>
            {(phase === 'available' || phase === 'downloaded') && <button type="button" className="btn btn-primary btn-sm" disabled={action !== null} onClick={() => void act('update')}>Обновить</button>}
            {phase === 'error' && !checking && <button type="button" className="btn btn-primary btn-sm" onClick={() => void act('check')}>Проверить ещё раз</button>}
          </>}
      </div>}
    </aside>
  );
}

export function AppUpdates() {
  const { status, error, action, act } = useAppUpdates();
  if (!desktop?.appUpdateCheck) return null;
  const phase = status?.phase;
  const message = phase === 'disabled' ? 'Обновляйте приложение установщиком новой версии.'
    : phase === 'checking' ? 'Проверяем новую версию…'
    : phase === 'current' ? 'Установлена актуальная версия.'
    : phase === 'available' ? `Доступна MORA ${status?.version}${status?.size ? ` · ${Math.ceil(status.size / 1048576)} МБ` : ''}.`
    : phase === 'downloading' ? `Загружаем MORA ${status?.version} · ${status?.percent} %`
    : phase === 'downloaded' ? `MORA ${status?.version} скачана и готова к установке.`
    : phase === 'installing' ? 'Устанавливаем обновление…'
    : 'По кнопке «Обновить» MORA скачает пакет и перезапустится после установки.';
  return <div className="setting">
    <div>
      <div style={{ fontWeight: 600 }}>Обновление MORA</div>
      <div className="desc" role="status" aria-live="polite">{status?.error || error || message}</div>
      {phase === 'downloading' && <progress max={100} value={status?.percent} aria-label="Загрузка обновления MORA" />}
      <ReleaseNotes />
    </div>
    <div className="setting-control">
      {phase === 'available' || phase === 'downloaded' ? <button className="btn btn-secondary btn-sm" disabled={action !== null} onClick={() => void act('update')}>Обновить</button>
        : phase === 'downloading' ? <button className="btn btn-ghost btn-sm" disabled={action === 'cancel'} onClick={() => void act('cancel')}>Отменить загрузку</button>
        : <button className="btn btn-ghost btn-sm" disabled={action !== null || !status || phase === 'disabled' || phase === 'checking' || phase === 'installing'} onClick={() => void act('check')}>Проверить обновления</button>}
    </div>
  </div>;
}
