import { exportPlaylistBackup } from '../lib/playlist-export.ts';
import { useRef, useState } from 'react';
import { DownloadSimple, UploadSimple } from '@phosphor-icons/react';
import { api, type AppSettings } from '../lib/api.ts';
import { useApp } from '../store/app.ts';
import { useT } from '../i18n/index.ts';
import { exportPlayerCustomJson, importPlayerCustomJson, savePlayerCustom } from '../lib/player-custom.ts';
import { exportDeviceEqProfiles, importDeviceEqProfiles } from '../lib/device-eq.ts';

interface PendingRestore {
  kind: 'playlists' | 'profile';
  data: Record<string, unknown>;
  count: number;
  name: string;
}

export function PlaylistBackup() {
  const { tr } = useT();
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<PendingRestore | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const exportFullProfile = async () => {
    setError(''); setMessage('');
    setBusy(true);
    try {
      const playlistRes = await fetch('/api/backup/playlists');
      if (!playlistRes.ok) throw new Error(tr('Не удалось выгрузить плейлисты', 'Failed to export playlists'));
      const playlists = await playlistRes.json();
      let hotkeysData: Record<string, string> = {};
      try { hotkeysData = JSON.parse(localStorage.getItem('mora.hotkeys') ?? '{}'); } catch { /* ignore */ }
      const appearance = JSON.parse(exportPlayerCustomJson(JSON.parse(localStorage.getItem('mora.playerCustom.v1') ?? 'null') ?? undefined));
      const payload = {
        format: 'mora-profile',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: useApp.getState().settings,
        appearance,
        hotkeys: hotkeysData,
        deviceEq: exportDeviceEqProfiles(),
        playlists,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'MORA-profile.json';
      a.click();
      URL.revokeObjectURL(url);
      setMessage(tr('Полная копия профиля сохранена', 'Full profile backup saved'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const inspect = async (file?: File) => {
    setError(''); setMessage(''); setPending(null);
    if (!file) return;
    try {
      if (file.size > 128 * 1024 * 1024) throw new Error(tr('Резервная копия больше 128 МБ', 'Backup file exceeds 128 MB'));
      const data = JSON.parse(await file.text()) as Record<string, unknown>;
      if (data?.format === 'mora-profile' && data.version === 1) {
        const pls = (data.playlists as { playlists?: unknown[] } | undefined)?.playlists;
        setPending({ kind: 'profile', data, count: Array.isArray(pls) ? pls.length : 0, name: file.name });
        return;
      }
      if (data?.format === 'mora-playlists' && data.version === 1 && Array.isArray(data.playlists)) {
        setPending({ kind: 'playlists', data, count: data.playlists.length, name: file.name });
        return;
      }
      throw new Error(tr('Выберите резервную копию плейлистов или профиля MORA', 'Select a MORA playlist or profile backup file'));
    } catch (e) { setError((e as Error).message); }
  };

  const restore = async () => {
    if (!pending || busy) return;
    setBusy(true); setError('');
    try {
      if (pending.kind === 'profile') {
        const d = pending.data;
        if (d.settings && typeof d.settings === 'object') {
          await useApp.getState().saveSettings(d.settings as Partial<AppSettings>);
        }
        if (d.appearance && typeof d.appearance === 'object') {
          savePlayerCustom(importPlayerCustomJson(JSON.stringify(d.appearance)));
        }
        if (d.hotkeys && typeof d.hotkeys === 'object') {
          try { localStorage.setItem('mora.hotkeys', JSON.stringify(d.hotkeys)); } catch { /* ignore */ }
        }
        if (d.deviceEq) importDeviceEqProfiles(d.deviceEq);
        const pls = d.playlists as { playlists?: unknown[] } | undefined;
        let restoredCount = 0;
        if (pls && Array.isArray(pls.playlists)) {
          const r = await api.restorePlaylists(pls);
          restoredCount = r.playlists;
        }
        await Promise.all([useApp.getState().loadLibrary(), useApp.getState().loadPlaylists(), useApp.getState().loadSettings()]);
        setMessage(tr(`Профиль восстановлен (плейлистов: ${restoredCount}). Перезагрузите страницу для обновления горячих клавиш.`, `Profile restored (playlists: ${restoredCount}). Reload to refresh hotkey labels.`));
      } else {
        const result = await api.restorePlaylists(pending.data);
        await Promise.all([useApp.getState().loadLibrary(), useApp.getState().loadPlaylists()]);
        setMessage(tr(
          `Восстановлено плейлистов: ${result.playlists}.${result.missingFiles ? ` Не найдено локальных файлов: ${result.missingFiles}. Их места в плейлистах сохранены.` : ''}`,
          `Playlists restored: ${result.playlists}.${result.missingFiles ? ` Missing local files: ${result.missingFiles}. Their slots in playlists are preserved.` : ''}`,
        ));
      }
      setPending(null);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  return <section className="playlist-backup" aria-labelledby="backup-heading">
    <h2 className="section-title" id="backup-heading">{tr('Резервная копия и перенос', 'Backup & transfer')}</h2>
    <p className="small muted">{tr('Сохраните плейлисты, настройки, оформление, горячие клавиши и EQ-профили. Аудиофайлы и токены аккаунтов в копию не входят.', 'Save playlists, settings, appearance, hotkeys, and EQ profiles. Audio files and account tokens are not included.')}</p>
    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 16 }}>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void exportFullProfile()}>
        <DownloadSimple size={17} /> {tr('Экспорт всего профиля', 'Export full profile')}
      </button>
      <a className="btn btn-secondary" href="/api/backup/playlists" download="MORA-playlists.json" onClick={e => exportPlaylistBackup(e)}><DownloadSimple size={17} /> {tr('Только плейлисты', 'Playlists only')}</a>
      <button className="btn btn-ghost" disabled={busy} onClick={() => input.current?.click()}><UploadSimple size={17} /> {tr('Восстановить из файла', 'Restore from file')}</button>
      <input ref={input} type="file" accept=".json,application/json" hidden onChange={(e) => { void inspect(e.target.files?.[0]); e.target.value = ''; }} />
    </div>
    {pending && <div className="setting" style={{ marginTop: 14 }}><div><strong>{pending.name}</strong><p className="desc">{pending.kind === 'profile' ? tr(`Полный профиль MORA (плейлистов: ${pending.count}). Настройки, тема и горячие клавиши будут применены сразу.`, `Full MORA profile (playlists: ${pending.count}). Settings, theme, and hotkeys will be applied immediately.`) : tr(`Плейлистов: ${pending.count}. Будут созданы отдельные копии. Повторное восстановление этого набора обновит его копии.`, `Playlists: ${pending.count}. Separate copies will be created. Restoring this set again will update those copies.`)}</p></div><div className="setting-control"><button className="btn btn-primary" disabled={busy} onClick={() => void restore()}>{busy ? tr('Восстанавливаем…', 'Restoring…') : tr('Восстановить', 'Restore')}</button><button className="btn btn-ghost" disabled={busy} onClick={() => setPending(null)}>{tr('Отмена', 'Cancel')}</button></div></div>}
    {error && <p role="alert" className="error-text small">{error}</p>}
    {message && <p role="status" className="small muted">{message}</p>}
  </section>;
}
