import { useState } from 'react';
import { api, type YandexPlaylistPreview } from '../lib/api.ts';
import { Modal } from './common.tsx';

export function YandexPlaylistRefresh({ playlistId, linked, onClose, onDone }: {
  playlistId: string; linked: boolean; onClose: () => void; onDone: () => void;
}) {
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<YandexPlaylistPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = async (apply: boolean) => {
    setBusy(true);
    setError('');
    try {
      if (apply && preview) {
        await api.applyYandexPlaylist(playlistId, preview.id);
        onDone();
      } else {
        setPreview(await api.previewYandexPlaylist(playlistId, linked ? undefined : url.trim()));
      }
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  };
  const changed = preview && !!(preview.added.length || preview.removed.length || preview.moved.length);
  return <Modal title="Обновление из Яндекс Музыки" onClose={() => { if (!busy) onClose(); }} actions={<div className="playlist-refresh-actions">
    <button className="btn btn-ghost" disabled={busy} onClick={onClose}>Закрыть</button>
    {preview && <button className="btn btn-secondary" disabled={busy} onClick={() => void request(false)}>Проверить заново</button>}
    {!preview
      ? <button className="btn btn-primary" disabled={busy || (!linked && !url.trim())} onClick={() => void request(false)}>Проверить изменения</button>
      : (changed || preview.linking) && <button className="btn btn-primary" disabled={busy} onClick={() => void request(true)}>{preview.linking ? 'Связать и применить' : 'Применить изменения'}</button>}
  </div>}>
    {!linked && <label className="field">
      <span>Ссылка на исходный плейлист</span>
      <input className="input" type="url" disabled={busy} value={url} placeholder="https://music.yandex.ru/…" onChange={event => {
        setUrl(event.target.value); setPreview(undefined); setError('');
      }} />
      <small className="muted">При первой привязке существующие треки Яндекса сравниваются с источником.</small>
    </label>}
    {busy && <p role="status">Связываемся с Яндекс Музыкой…</p>}
    {error && <p role="alert">{error}</p>}
    {preview && <>
      {!changed && <p>Состав и порядок треков совпадают.</p>}
      {preview.local > 0 && <p className="small muted">Треки, добавленные вручную ({preview.local}), сохранятся.</p>}
      {preview.unavailable > 0 && <p className="small muted">Недоступно в Яндексе: {preview.unavailable}.</p>}
      {([
        ['Добавятся', preview.added],
        ['Удалятся из плейлиста', preview.removed],
        ['Изменят порядок', preview.moved],
      ] as const).map(([label, rows]) => rows.length > 0 && <details key={label} open={rows.length <= 20}>
        <summary>{label} · {rows.length}</summary>
        <ul>{rows.map((row, index) => <li key={index}>
          {'from' in row ? `${row.from} → ${row.to}` : row.position}. {row.title}{row.artist && ` · ${row.artist}`}
        </li>)}</ul>
      </details>)}
    </>}
  </Modal>;
}
