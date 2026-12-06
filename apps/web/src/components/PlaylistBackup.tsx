import { exportPlaylistBackup } from '../lib/playlist-export.ts';
import { useRef, useState } from 'react';
import { DownloadSimple, UploadSimple } from '@phosphor-icons/react';
import { api } from '../lib/api.ts';
import { useApp } from '../store/app.ts';
import { useT } from '../i18n/index.ts';

export function PlaylistBackup() {
  const { tr } = useT();
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{ data: unknown; count: number; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const inspect = async (file?: File) => {
    setError(''); setMessage(''); setPending(null);
    if (!file) return;
    try {
      if (file.size > 128 * 1024 * 1024) throw new Error(tr('Резервная копия больше 128 МБ', 'Backup file exceeds 128 MB'));
      const data = JSON.parse(await file.text());
      if (data?.format !== 'mora-playlists' || data.version !== 1 || !Array.isArray(data.playlists)) throw new Error(tr('Выберите резервную копию плейлистов MORA', 'Select a MORA playlist backup file'));
      setPending({ data, count: data.playlists.length, name: file.name });
    } catch (e) { setError((e as Error).message); }
  };
  const restore = async () => {
    if (!pending || busy) return;
    setBusy(true); setError('');
    try {
      const result = await api.restorePlaylists(pending.data);
      await Promise.all([useApp.getState().loadLibrary(), useApp.getState().loadPlaylists()]);
      setMessage(tr(
        `Восстановлено плейлистов: ${result.playlists}.${result.missingFiles ? ` Не найдено локальных файлов: ${result.missingFiles}. Их места в плейлистах сохранены.` : ''}`,
        `Playlists restored: ${result.playlists}.${result.missingFiles ? ` Missing local files: ${result.missingFiles}. Their slots in playlists are preserved.` : ''}`,
      ));
      setPending(null);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="playlist-backup" aria-labelledby="backup-heading">
    <h2 className="section-title" id="backup-heading">{tr('Ваши плейлисты с собой', 'Take your playlists with you')}</h2>
    <p className="small muted">{tr('Сохраните названия, порядок песен и ссылки на записи. Аудиофайлы и подключения аккаунтов в копию не входят.', 'Save titles, track order, and links to tracks. Audio files and account connections are not included.')}</p>
    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 16 }}>
      <a className="btn btn-secondary" href="/api/backup/playlists" download="MORA-playlists.json" onClick={e => exportPlaylistBackup(e)}><DownloadSimple size={17} /> {tr('Сохранить копию', 'Save backup')}</a>
      <button className="btn btn-ghost" disabled={busy} onClick={() => input.current?.click()}><UploadSimple size={17} /> {tr('Восстановить из файла', 'Restore from file')}</button>
      <input ref={input} type="file" accept=".json,application/json" hidden onChange={(e) => { void inspect(e.target.files?.[0]); e.target.value = ''; }} />
    </div>
    {pending && <div className="setting" style={{ marginTop: 14 }}><div><strong>{pending.name}</strong><p className="desc">{tr(`Плейлистов: ${pending.count}. Будут созданы отдельные копии. Повторное восстановление этого набора обновит его копии.`, `Playlists: ${pending.count}. Separate copies will be created. Restoring this set again will update those copies.`)}</p></div><div className="setting-control"><button className="btn btn-primary" disabled={busy} onClick={() => void restore()}>{busy ? tr('Восстанавливаем…', 'Restoring…') : tr('Восстановить', 'Restore')}</button><button className="btn btn-ghost" disabled={busy} onClick={() => setPending(null)}>{tr('Отмена', 'Cancel')}</button></div></div>}
    {error && <p role="alert" className="error-text small">{error}</p>}
    {message && <p role="status" className="small muted">{message}</p>}
  </section>;
}
