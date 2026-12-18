import { useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MusicPostcard } from './MusicPostcard.tsx';
import { EnvelopeSimple, ArrowBendDownRight, Heart, HeartBreak, ListPlus, MusicNotesPlus, PencilSimple, Play, Trash, User, VinylRecord, ChartLine, ArrowSquareOut, Waveform, Swap, DownloadSimple, Radio, CaretRight, ArrowLeft, Tag } from '@phosphor-icons/react';
import { startArtistRadio, startSimilar } from '../lib/radio.ts';
import { openVersionPanel } from './VersionPanel.tsx';
import { api, type Track } from '../lib/api.ts';
import { trackAlbumHref, trackArtistLinks, go } from '../lib/router.ts';
import { controller, useApp } from '../store/app.ts';
import { ConfirmModal, Cover, Menu, Modal, PromptModal } from './common.tsx';
import { AutoTagModal } from './AutoTagModal.tsx';
import { react } from './TrackList.tsx';
import { desktop } from '../lib/desktop.ts';
import { roomTrackFromLibrary } from '../lib/room-client.ts';
import { useOptionalListenRoom } from './ListenRoomProvider.tsx';
import { useRoomStore } from '../store/room.ts';
import { useT } from '../i18n/index.ts';

export function TrackMenu({ track, x, y, onClose, onPlay, extra }: { track: Track; x: number; y: number; onClose: () => void; onPlay: () => void; extra?: ReactNode }) {
  const { t, tr } = useT();
  const roomCtx = useOptionalListenRoom();
  const inRoom = useRoomStore((s) => Boolean(s.room && s.membership));
  const [modal, setModal] = useState<'postcard' | 'playlist' | 'edit' | 'delete' | 'autotag' | null>(null);
  const [section, setSection] = useState<'discover' | 'info' | 'manage' | null>(null);
  const returnFocus = useRef(document.activeElement as HTMLElement | null);
  const toast = useApp((s) => s.toast);
  const finish = () => { onClose(); returnFocus.current?.focus(); };
  const close = () => {
    setModal(null);
    finish();
  };
  return createPortal(
    <>
      {!modal && (
        <Menu x={x} y={y} onClose={finish}>
          {section && <button role="menuitem" autoFocus onClick={(e) => { e.stopPropagation(); setSection(null); }}><ArrowLeft size={18} /> {tr('Назад', 'Back')}</button>}
          {!section && <>
          <button role="menuitem" autoFocus onClick={onPlay} disabled={track.status !== 'ok'}>
            <Play size={18} /> {tr('Слушать', 'Play')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              if (inRoom && roomCtx) {
                void roomCtx.enqueueToRoom(roomTrackFromLibrary(track), { playNext: true }).then((ok) => {
                  if (ok && roomCtx.isHost) controller.addToQueue([track.id], true);
                });
              } else {
                controller.addToQueue([track.id], true);
                toast(tr(`«${track.title}» сыграет следующим`, `"${track.title}" will play next`));
              }
            }}
          >
            <ArrowBendDownRight size={18} /> {inRoom ? tr('Следующим в комнате', 'Play next in room') : tr('Играть следующим', 'Play next')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              if (inRoom && roomCtx) {
                void roomCtx.enqueueToRoom(roomTrackFromLibrary(track)).then((ok) => {
                  if (ok && roomCtx.isHost) controller.addToQueue([track.id]);
                });
              } else {
                controller.addToQueue([track.id]);
                toast(tr('Добавлено в очередь', 'Added to queue'));
              }
            }}
          >
            <ListPlus size={18} /> {inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('Добавить в очередь', 'Add to queue')}
          </button>
          <button
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              setModal('playlist');
            }}
          >
            <MusicNotesPlus size={18} /> {tr('Добавить в плейлист', 'Add to playlist')}
          </button>
          <button role="menuitem" disabled={track.status !== 'ok'} onClick={(e) => { e.stopPropagation(); setModal('postcard'); }}>
            <EnvelopeSimple size={18} /> {tr('Музыкальная открытка', 'Music postcard')}
          </button>
          <button role="menuitem" onClick={() => { onClose(); openVersionPanel({ trackId: track.id, title: track.title, artist: track.artist, duration: track.duration }); }}>
            <Swap size={18} /> {tr('Заменить трек', 'Replace version')}
          </button>
          <hr />
          <button role="menuitem" onClick={(e) => { e.stopPropagation(); setSection('discover'); }}><Radio size={18} /> {tr('Найти похожее', 'Find similar')} <CaretRight size={16} style={{ marginLeft: 'auto' }} /></button>
          <button role="menuitem" onClick={(e) => { e.stopPropagation(); setSection('info'); }}><VinylRecord size={18} /> {tr('Сведения о треке', 'Track info')} <CaretRight size={16} style={{ marginLeft: 'auto' }} /></button>
          <button role="menuitem" onClick={(e) => { e.stopPropagation(); setSection('manage'); }}><PencilSimple size={18} /> {tr('Ещё действия', 'More actions')} <CaretRight size={16} style={{ marginLeft: 'auto' }} /></button>
          </>}
          {section === 'discover' && <>
          <button role="menuitem" onClick={() => { onClose(); void startSimilar(track); }} disabled={track.reaction < 0}>
            <Radio size={18} /> {tr('Похожее на этот трек', 'Similar to this track')}
          </button>
          <button role="menuitem" onClick={() => { onClose(); void startArtistRadio(trackArtistLinks(track)[0]?.name ?? track.artist); }}>
            <Radio size={18} /> {tr('Радио по исполнителю', 'Artist radio')}
          </button>
          </>}
          {!section && <>
          <button role="menuitem" onClick={() => void react(track, track.reaction > 0 ? 0 : 1)}>
            <Heart size={18} weight={track.reaction > 0 ? 'fill' : 'regular'} /> {track.reaction > 0 ? tr('Убрать из любимого', 'Remove from liked') : tr('Нравится', 'Like')}
          </button>
          <button role="menuitem" onClick={() => void react(track, track.reaction < 0 ? 0 : -1)}>
            <HeartBreak size={18} weight={track.reaction < 0 ? 'fill' : 'regular'} /> {track.reaction < 0 ? tr('Отменить «Не нравится»', 'Remove Dislike') : tr('Не нравится', 'Dislike')}
          </button>
          </>}
          {section === 'info' && <>
          {track.album && (
            <a role="menuitem" href={trackAlbumHref(track)}>
              <VinylRecord size={18} /> {tr('К альбому', 'Go to album')}
            </a>
          )}
          {trackArtistLinks(track).map(artist => (
            <a key={artist.href} role="menuitem" href={artist.href}>
              <User size={18} /> {artist.name}
            </a>
          ))}
          <button role="menuitem" onClick={() => go(`/diagnostics?track=${track.id}`)}>
            <ChartLine size={18} /> {tr('Анализ звука', 'Audio analysis')}
          </button>
          {!desktop && track.mixingAllowed && (track.provider === 'local' || track.provider === 'yandex') && <button role="menuitem" onClick={async () => {
            try {
              const result = await api.rebuildVocals(track.id);
              toast(result.quality?.status === 'ready' ? tr('Для этого трека уже готова новая обработка голоса', 'Vocal stems are already up to date') : tr('Голос поставлен в очередь. Можно продолжать слушать.', 'Vocal separation queued. You can keep listening.'), 'success');
            }
            catch (error) { toast((error as Error).message, 'error'); }
          }}><Waveform size={18} /> {tr('Обновить обработку голоса', 'Rebuild vocal stems')}</button>}
          {track.sourceUrl && (
            <a role="menuitem" href={track.sourceUrl} target="_blank" rel="noreferrer noopener">
              <ArrowSquareOut size={18} /> {tr('Страница у источника', 'Open source page')}
            </a>
          )}
          </>}
          {section === 'manage' && <>
          {track.sourceKind === 'remote' && (
            <button role="menuitem" onClick={() => { onClose(); void (track.pinned ? api.removeDownload(track.id).then(() => toast(tr('Загрузка удалена', 'Download removed'))) : api.download({ trackId: track.id }).then(() => toast(tr('Скачиваем — прогресс в «Загрузках»', 'Downloading — see progress in Downloads')))).catch((e) => toast((e as Error).message, 'error')); }}>
              <DownloadSimple size={18} /> {track.pinned ? tr('Удалить загрузку', 'Remove download') : tr('Скачать', 'Download')}
            </button>
          )}
          <button
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              setModal('autotag');
            }}
          >
            <Tag size={18} /> {t('trackMenu.autotag')}
          </button>
          <button
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              setModal('edit');
            }}
          >
            <PencilSimple size={18} /> {tr('Изменить сведения', 'Edit metadata')}
          </button>
          {extra}
          <hr />
          <button
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              setModal('delete');
            }}
          >
            <Trash size={18} /> {tr('Удалить из медиатеки', 'Remove from library')}
          </button>
          </>}
        </Menu>
      )}
      {modal === 'postcard' && <MusicPostcard track={track} onClose={close} />}
      {modal === 'playlist' && <PlaylistPicker trackIds={[track.id]} onClose={close} />}
      {modal === 'edit' && <EditTrack track={track} onClose={close} />}
      {modal === 'autotag' && <AutoTagModal track={track} onClose={close} />}
      {modal === 'delete' && (
        <ConfirmModal
          title={tr('Удалить трек?', 'Delete track?')}
          text={
            track.sourceKind === 'linked'
              ? tr(`«${track.title}» исчезнет из медиатеки. Сам файл на диске останется на месте.`, `"${track.title}" will be removed from your library. The original file on disk will stay untouched.`)
              : tr(`«${track.title}» и его копия в папке приложения будут удалены. Исходный файл, который вы загружали, не затрагивается.`, `"${track.title}" and its copy in the app folder will be deleted. Your original source file is unaffected.`)
          }
          confirm={tr('Удалить', 'Delete')}
          danger
          onConfirm={async () => {
            await api.deleteTrack(track.id);
            await useApp.getState().loadLibrary();
            toast(tr('Трек удалён', 'Track deleted'));
          }}
          onClose={close}
        />
      )}
    </>,
    document.body,
  );
}

export function PlaylistPicker({ trackIds, onClose }: { trackIds: string[]; onClose: () => void }) {
  const { tr } = useT();
  const playlists = useApp((s) => s.playlists);
  const toast = useApp((s) => s.toast);
  const [creating, setCreating] = useState(false);
  if (creating)
    return (
      <PromptModal
        title={tr('Новый плейлист', 'New playlist')}
        label={tr('Название', 'Name')}
        confirm={tr('Создать', 'Create')}
        onSubmit={async (name) => {
          await api.createPlaylist(name, trackIds);
          await useApp.getState().loadPlaylists();
          toast(tr(`Создан плейлист «${name}»`, `Playlist "${name}" created`), 'success');
        }}
        onClose={onClose}
      />
    );
  return (
    <Modal title={tr('Добавить в плейлист', 'Add to playlist')} onClose={onClose} actions={<button className="btn btn-ghost" onClick={onClose}>{tr('Закрыть', 'Close')}</button>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 320, overflowY: 'auto' }}>
        <button className="side-item" onClick={() => setCreating(true)}>
          <MusicNotesPlus size={20} /> {tr('Новый плейлист', 'New playlist')}
        </button>
        {playlists.map((p) => (
          <button
            key={p.id}
            className="side-item"
            onClick={async () => {
              const r = await api.addToPlaylist(p.id, trackIds);
              await useApp.getState().loadPlaylists();
              toast(tr(`Добавлено в «${p.name}»: ${r.added}`, `Added ${r.added} to "${p.name}"`), 'success');
              onClose();
            }}
          >
            <span className="ellipsis">{p.name}</span>
            <span className="meta" style={{ marginLeft: 'auto' }}>
              {p.count}
            </span>
          </button>
        ))}
      </div>
    </Modal>
  );
}

function EditTrack({ track, onClose }: { track: Track; onClose: () => void }) {
  const { tr, language } = useT();
  const isEn = language === 'en';
  const [v, setV] = useState({ title: track.title, artist: track.artist, album: track.album, genre: track.genre, albumArtist: track.albumArtist, year: String(track.year ?? ''), trackNo: String(track.trackNo ?? ''), discNo: String(track.discNo ?? '') });
  const [busy, setBusy] = useState(false);
  const [artBusy, setArtBusy] = useState(false);
  const [artPreview, setArtPreview] = useState<string | null>(null);
  const [fileTags, setFileTags] = useState(!!track.writableTags);
  const [artChange, setArtChange] = useState<string | null>();
  const submitting = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const onPickArt = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      useApp.getState().toast(tr('Выберите изображение до 5 МБ', 'Choose an image under 5 MB'), 'error');
      return;
    }
    if (fileTags && file.type === 'image/webp') {
      useApp.getState().toast(tr('Для записи обложки в аудиофайл выберите JPEG или PNG', 'Choose JPEG or PNG to embed artwork in audio file'), 'error');
      return;
    }
    setArtBusy(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error(tr('Не удалось прочитать файл', 'Failed to read file')));
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
      setArtChange(base64);
      setArtPreview(dataUrl);
    } catch (error) {
      useApp.getState().toast((error as Error).message, 'error');
    } finally {
      setArtBusy(false);
    }
  };

  const save = async () => {
    if (!v.title.trim() || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const { trackNo, discNo, ...fields } = v;
      const patch = { ...fields, year: v.year.trim() ? Number(v.year) : null };
      if (fileTags) useApp.getState().upsertTrack(await api.writeTrackTags(track.id, {
        ...patch, trackNo: trackNo.trim() ? Number(trackNo) : null, discNo: discNo.trim() ? Number(discNo) : null, artwork: artChange,
      }));
      else {
        await api.updateTrack(track.id, patch);
        if (typeof artChange === 'string') await api.updateArtwork(track.id, artChange);
        useApp.getState().upsertTrack(await api.track(track.id));
      }
      onClose();
    } catch (error) {
      useApp.getState().toast((error as Error).message, 'error');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const labels = isEn
    ? { title: 'Title', artist: 'Artist', album: 'Album', albumArtist: 'Album artist', year: 'Year', genre: 'Genre', trackNo: 'Track number', discNo: 'Disc number' }
    : { title: 'Название', artist: 'Исполнитель', album: 'Альбом', albumArtist: 'Исполнитель альбома', year: 'Год', genre: 'Жанр', trackNo: 'Номер трека', discNo: 'Номер диска' };
  return (
    <Modal
      title={tr('Сведения о треке', 'Track metadata')}
      onClose={onClose}
      actions={
        <>
          <button className="btn btn-ghost" onClick={onClose}>
            {tr('Отмена', 'Cancel')}
          </button>
          <button className="btn btn-primary" onClick={save} disabled={!v.title.trim() || busy || artBusy}>
            {tr('Сохранить', 'Save')}
          </button>
        </>
      }
    >
      {track.provider === 'local' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <Cover url={artChange === null ? null : artPreview ?? track.coverUrl} seed={track.album || track.id} size={64} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <input
              ref={fileRef}
              type="file"
              accept={fileTags ? 'image/jpeg,image/png' : 'image/jpeg,image/png,image/webp'}
              style={{ display: 'none' }}
              onChange={(e) => {
                void onPickArt(e.target.files?.[0]);
                e.currentTarget.value = '';
              }}
            />
            <button type="button" className="btn btn-secondary btn-sm" disabled={artBusy || busy} onClick={() => fileRef.current?.click()}>
              {artBusy ? tr('Загружаем…', 'Uploading…') : tr('Сменить обложку', 'Change cover')}
            </button>
            {fileTags && (artPreview || track.coverUrl) && artChange !== null && <button className="btn btn-ghost btn-sm" type="button" disabled={busy} onClick={() => {setArtChange(null); setArtPreview(null);}}>{tr('Убрать обложку', 'Remove cover')}</button>}
            <span className="caption dim">{fileTags ? tr('JPEG или PNG до 5 МБ', 'JPEG or PNG up to 5 MB') : tr('JPEG, PNG или WebP до 5 МБ', 'JPEG, PNG, or WebP up to 5 MB')}</span>
          </div>
        </div>
      )}
      {(fileTags ? (['title', 'artist', 'album', 'albumArtist', 'year', 'genre', 'trackNo', 'discNo'] as const) : (['title', 'artist', 'album', 'albumArtist', 'year', 'genre'] as const)).map((k) => (
        <div className="field" key={k}>
          <label htmlFor={`edit-${k}`}>{labels[k]}</label>
          <input id={`edit-${k}`} className="input" value={v[k]} disabled={busy} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
          {k === 'artist' && track.provider === 'local' && /\s+(&|×|x|feat\.?|ft\.?|\/)\s+/i.test(v.artist) &&
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() =>
              setV({ ...v, artist: v.artist.split(/\s+(?:&|×|x|feat\.?|ft\.?|\/)\s+/i).map(name => name.trim()).filter(Boolean).join('; ') })}>
              {tr('Разделить исполнителей', 'Split artists')}
            </button>}
        </div>
      ))}
      {track.writableTags && <label className="small"><input type="checkbox" checked={fileTags} disabled={busy} onChange={(e) => {
        if (!e.target.checked && artChange === null) setArtChange(undefined);
        setFileTags(e.target.checked);
      }} /> {tr('Записать теги и обложку в аудиофайл', 'Write tags and artwork to audio file')}</label>}
    </Modal>
  );
}
