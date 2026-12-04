import { useEffect, useRef, useState } from 'react';
import { desktop, type AppUpdateStatus } from '../lib/desktop.ts';
import { splashing } from '../lib/splash.ts';

type UpdateAction = 'check' | 'download' | 'cancel' | 'install';
const releasesUrl = 'https://github.com/Rizen1322/MORA/releases';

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
    if (!desktop) return;
    setError('');
    setAction(next);
    try {
      await ({ check: desktop.appUpdateCheck, download: desktop.appUpdateDownload,
        cancel: desktop.appUpdateCancel, install: desktop.appUpdateInstall })[next]();
    } catch { setError('Не удалось выполнить действие. Повторите попытку после окончания других операций.'); }
    finally { setAction(current => current === next ? null : current); }
  };
  return { status, error, action, act };
}

export function StartupUpdatePrompt() {
  const { status, error, action, act } = useAppUpdates();
  const dialog = useRef<HTMLDialogElement>(null);
  const shown = useRef<string | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const phase = status?.phase;
  const candidate = phase === 'available' || phase === 'downloaded' ? status?.version : null;
  useEffect(() => {
    if (!candidate || shown.current === candidate) return;
    const show = () => {
      if (shown.current === candidate) return;
      if (splashing || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      shown.current = candidate;
      setVersion(candidate);
    };
    show();
    if (shown.current === candidate) return;
    const observer = new MutationObserver(show);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal'] });
    window.addEventListener('mora-splash', show);
    return () => { observer.disconnect(); window.removeEventListener('mora-splash', show); };
  }, [candidate]);
  useEffect(() => {
    const node = dialog.current;
    if (!version || !node) return;
    node.showModal();
    node.querySelector<HTMLButtonElement>('.modal-actions button')?.focus({ preventScroll: true });
    return () => node.close();
  }, [version]);
  if (!version) return null;

  const downloading = phase === 'downloading' || (phase === 'available' && action === 'download');
  const ready = phase === 'downloaded' && action !== 'install';
  const installing = phase === 'installing' || action === 'install';
  const checking = phase === 'checking' || action === 'check';
  const message = error || status?.error || (installing ? 'Запускаем установщик…'
    : checking ? 'Проверяем обновления…'
    : downloading ? `Скачиваем обновление · ${status?.percent ?? 0}%`
    : ready ? 'Файл скачан и проверен. MORA перезапустится после установки.'
    : phase === 'current' ? 'У вас уже актуальная версия MORA.'
    : `Вы можете скачать обновление сейчас${status?.size ? ` (${Math.ceil(status.size / 1048576)} МБ)` : ''} и установить его, когда закончите слушать.`);
  const later = () => setVersion(null);
  return (
    <dialog ref={dialog} className="update-prompt" aria-labelledby="update-title" onCancel={(event) => { event.preventDefault(); later(); }}>
      <h2 id="update-title">Обновление MORA {status?.version ?? version}</h2>
      <p className="update-prompt-message" role="status">{message}</p>
      {downloading && <progress max={100} value={status?.percent ?? 0} aria-label="Загрузка обновления" />}
      <a className="context-link" href={`${releasesUrl}/tag/v${encodeURIComponent(status?.version ?? version)}`} target="_blank" rel="noreferrer">Что нового</a>
      <div className="modal-actions">
        <button type="button" className="btn btn-ghost" onClick={later}>{phase === 'current' ? 'Закрыть' : 'Позже'}</button>
        {downloading && phase === 'downloading' && <button type="button" className="btn btn-ghost" disabled={action === 'cancel'} onClick={() => void act('cancel')}>Отменить загрузку</button>}
        {ready && <button type="button" className="btn btn-primary" onClick={() => void act('install')}>Установить и перезапустить</button>}
        {phase === 'available' && !downloading && !checking && <button type="button" className="btn btn-primary" onClick={() => void act('download')}>Скачать обновление</button>}
        {phase === 'error' && !checking && <button type="button" className="btn btn-primary" onClick={() => void act('check')}>Проверить ещё раз</button>}
      </div>
    </dialog>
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
    : phase === 'downloaded' ? `MORA ${status?.version} скачана и проверена. Можно установить, когда закончите слушать.`
    : phase === 'installing' ? 'Устанавливаем обновление…'
    : 'Проверяем обновления автоматически. Загрузка и перезапуск — по вашему выбору.';
  return <div className="setting">
    <div>
      <div style={{ fontWeight: 600 }}>Обновление MORA</div>
      <div className="desc" role="status" aria-live="polite">{status?.error || error || message}</div>
      {phase === 'downloading' && <progress max={100} value={status?.percent} aria-label="Загрузка обновления MORA" />}
      <a className="context-link" href={releasesUrl} target="_blank" rel="noreferrer">Что нового</a>
    </div>
    <div className="setting-control">
      {phase === 'available' ? <button className="btn btn-secondary btn-sm" disabled={action !== null} onClick={() => void act('download')}>Скачать обновление</button>
        : phase === 'downloading' ? <button className="btn btn-ghost btn-sm" disabled={action === 'cancel'} onClick={() => void act('cancel')}>Отменить загрузку</button>
        : phase === 'downloaded' ? <button className="btn btn-secondary btn-sm" disabled={action !== null} onClick={() => void act('install')}>Установить и перезапустить</button>
        : <button className="btn btn-ghost btn-sm" disabled={action !== null || !status || phase === 'disabled' || phase === 'checking' || phase === 'installing'} onClick={() => void act('check')}>Проверить обновления</button>}
    </div>
  </div>;
}
