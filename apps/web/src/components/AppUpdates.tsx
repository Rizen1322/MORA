import { useEffect, useRef, useState } from 'react';
import { desktop, type AppUpdateStatus } from '../lib/desktop.ts';
import { splashing } from '../lib/splash.ts';
import { useApp } from '../store/app.ts';
import { useT } from '../i18n/index.ts';

type UpdateAction = 'check' | 'update' | 'cancel';
const releasesUrl = 'https://github.com/Rizen1322/MORA/releases';
let pendingInstallVersion: string | null = null;
const pendingListeners = new Set<() => void>();
const setPendingInstall = (version: string | null) => {
  pendingInstallVersion = version;
  for (const fn of pendingListeners) fn();
};

function ReleaseNotes({ error }: { error?: boolean }) {
  const { tr } = useT();
  const [failed, setFailed] = useState(false);
  return <>
    <a className="context-link" href={releasesUrl} target="_blank" rel="noreferrer" onClick={event => {
      if (!desktop?.openReleaseNotes) return;
      event.preventDefault();
      setFailed(false);
      void desktop.openReleaseNotes().catch(() => setFailed(true));
    }}>{error ? tr('Скачать вручную с GitHub', 'Download manually from GitHub') : tr('Что нового', "What's new")}</a>
    {failed && <span className="caption muted" role="status">{tr('Не удалось открыть браузер.', 'Could not open browser.')}</span>}
  </>;
}

function useAppUpdates() {
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState<UpdateAction | null>(null);
  const [, setPendingTick] = useState(0);

  useEffect(() => {
    const sync = () => setPendingTick((v) => v + 1);
    pendingListeners.add(sync);
    return () => { pendingListeners.delete(sync); };
  }, []);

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

  useEffect(() => {
    if (!desktop || !status) return;
    if (status.phase === 'error' || status.phase === 'current' || status.phase === 'disabled') {
      if (pendingInstallVersion) setPendingInstall(null);
      return;
    }
    if (status.phase === 'downloaded' && pendingInstallVersion && (pendingInstallVersion === '*' || pendingInstallVersion === status.version)) {
      setPendingInstall(null);
      void desktop.appUpdateInstall().catch(() => {
        setError('Не удалось запустить установщик. Попробуйте нажать «Обновить» ещё раз.');
      });
    }
  }, [status]);

  const act = async (next: UpdateAction) => {
    if (!desktop) return;
    setError('');
    setAction(next);
    try {
      if (next === 'cancel') {
        setPendingInstall(null);
        await desktop.appUpdateCancel();
      } else if (next === 'check') {
        await desktop.appUpdateCheck();
      } else {
        if (status?.phase === 'downloaded') {
          setPendingInstall(null);
          await desktop.appUpdateInstall();
        } else {
          setPendingInstall(status?.version ?? '*');
          const updated = await desktop.appUpdateDownload();
          if (updated.phase === 'downloaded') {
            setPendingInstall(null);
            await desktop.appUpdateInstall();
          }
        }
      }
    } catch {
      setPendingInstall(null);
      setError('Не удалось выполнить действие. Повторите попытку.');
    } finally {
      setAction(current => current === next ? null : current);
    }
  };
  return { status, error, action, act };
}

export function StartupUpdateBanner() {
  const { tr } = useT();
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
  const message = error || status?.error || (installing ? tr('Устанавливаем обновление и перезапускаем MORA…', 'Installing update and restarting MORA…')
    : checking ? tr('Проверяем обновления…', 'Checking for updates…')
    : downloading ? tr(`Скачиваем обновление · ${status?.percent ?? 0}%`, `Downloading update · ${status?.percent ?? 0}%`)
    : tr('MORA обновится в фоне и перезапустится после загрузки.', 'MORA will update in the background and restart when ready.'));
  return (
    <aside className="update-banner" aria-labelledby="update-title">
      <div role="status">
        <h2 id="update-title">{tr('Обновление MORA', 'MORA update')} {version}</h2>
        <p>{message}</p>
      </div>
      {downloading && <progress max={100} value={status?.percent ?? 0} aria-label={tr('Загрузка обновления', 'Downloading update')} />}
      {!installing && <div className="update-banner-actions">
        {downloading ? <button type="button" className="btn btn-ghost btn-sm" disabled={phase !== 'downloading' || action === 'cancel'} onClick={() => void act('cancel')}>{tr('Отменить', 'Cancel')}</button>
          : <>
            <ReleaseNotes error={phase === 'error'} />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDismissed(version)}>{tr('Позже', 'Later')}</button>
            {(phase === 'available' || phase === 'downloaded') && <button type="button" className="btn btn-primary btn-sm" disabled={action !== null} onClick={() => void act('update')}>{tr('Обновить', 'Update')}</button>}
            {phase === 'error' && !checking && <button type="button" className="btn btn-primary btn-sm" onClick={() => void act('update')}>{tr('Повторить', 'Retry')}</button>}
          </>}
      </div>}
    </aside>
  );
}

export function AppUpdates() {
  const { tr } = useT();
  const { status, error, action, act } = useAppUpdates();
  if (!desktop?.appUpdateCheck) return null;
  const phase = status?.phase;
  const message = phase === 'disabled' ? tr('Обновляйте приложение установщиком новой версии.', 'Update the app using a new version installer.')
    : phase === 'checking' ? tr('Проверяем новую версию…', 'Checking for a new version…')
    : phase === 'current' ? tr('Установлена актуальная версия.', 'You are on the latest version.')
    : phase === 'available' ? `${tr('Доступна MORA', 'Available: MORA')} ${status?.version}${status?.size ? ` · ${Math.ceil(status.size / 1048576)} ${tr('МБ', 'MB')}` : ''}.`
    : phase === 'downloading' ? `${tr('Загружаем MORA', 'Downloading MORA')} ${status?.version} · ${status?.percent} %`
    : phase === 'downloaded' ? `MORA ${status?.version} ${tr('скачана и готова к установке.', 'downloaded and ready to install.')}`
    : phase === 'installing' ? tr('Устанавливаем обновление…', 'Installing update…')
    : tr('По кнопке «Обновить» MORA скачает пакет и перезапустится после установки.', 'Click "Update" to download the package and restart once installed.');
  return <div className="setting">
    <div>
      <div style={{ fontWeight: 600 }}>{tr('Обновление MORA', 'MORA updates')}</div>
      <div className="desc" role="status" aria-live="polite">{status?.error || error || message}</div>
      {phase === 'downloading' && <progress max={100} value={status?.percent} aria-label={tr('Загрузка обновления MORA', 'Downloading MORA update')} />}
      <ReleaseNotes error={phase === 'error'} />
    </div>
    <div className="setting-control">
      {phase === 'available' || phase === 'downloaded' ? <button className="btn btn-secondary btn-sm" disabled={action !== null} onClick={() => void act('update')}>{tr('Обновить', 'Update')}</button>
        : phase === 'error' ? <button className="btn btn-secondary btn-sm" disabled={action !== null} onClick={() => void act('update')}>{tr('Повторить', 'Retry')}</button>
        : phase === 'downloading' ? <button className="btn btn-ghost btn-sm" disabled={action === 'cancel'} onClick={() => void act('cancel')}>{tr('Отменить загрузку', 'Cancel download')}</button>
        : <button className="btn btn-ghost btn-sm" disabled={action !== null || !status || phase === 'disabled' || phase === 'checking' || phase === 'installing'} onClick={() => void act('check')}>{tr('Проверить обновления', 'Check for updates')}</button>}
    </div>
  </div>;
}
