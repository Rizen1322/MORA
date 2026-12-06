import { useEffect, useState } from 'react';
import { Copy, Play, Plus, SignOut, UsersThree } from '@phosphor-icons/react';
import { api, type ListenRoom } from '../lib/api.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Switch } from './common.tsx';
import { useT } from '../i18n/index.ts';

export function ListenRoomGroup() {
  const { tr } = useT();
  const toast = useApp((s) => s.toast);
  const currentTrackId = useApp((s) => s.player.queue[s.player.index]?.trackId ?? null);
  const currentTrack = currentTrackId ? trackOf(currentTrackId) : undefined;
  const order = useApp((s) => s.order);
  const tracks = useApp((s) => s.tracks);

  const [room, setRoom] = useState<ListenRoom | null>(null);
  const [memberId, setMemberId] = useState<string>('');
  const [nameInput, setNameInput] = useState('');
  const [codeInput, setCodeInput] = useState('');
  const [pickTrackId, setPickTrackId] = useState('');
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = () => {
    void api.roomStatus().then((r) => setRoom(r.room)).catch(() => {});
  };

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, []);

  const isHost = !!room && (!!memberId ? room.members[0]?.id === memberId : true);

  // Host pushes live playback state while room & sync are active; listeners mirror playback.
  useEffect(() => {
    if (!room || !syncEnabled) return;
    if (isHost) {
      const push = () => {
        const snap = controller.state;
        const tid = snap.queue[snap.index]?.trackId ?? null;
        const t = tid ? trackOf(tid) : undefined;
        void api.roomSync({
          code: room.code,
          trackId: tid,
          title: t?.title ?? '',
          artist: t?.artist ?? '',
          playing: snap.status === 'playing',
          positionSec: snap.position ?? 0,
        }).catch(() => {});
      };
      push();
      const timer = setInterval(push, 2500);
      return () => clearInterval(timer);
    }
    const pb = room.playback;
    if (!pb.trackId) return;
    const snap = controller.state;
    const activeId = snap.queue[snap.index]?.trackId ?? null;
    if (activeId !== pb.trackId && trackOf(pb.trackId)) {
      void controller.playTracks([pb.trackId], 0, { type: 'library', label: `${tr('Комната', 'Room')} ${room.code}` }).then(() => {
        if (pb.positionSec > 2) controller.seek(pb.positionSec);
        if (!pb.playing && controller.state.status === 'playing') controller.toggle();
      });
    } else if (activeId === pb.trackId) {
      const targetPos = pb.playing ? pb.positionSec + Math.max(0, (Date.now() - pb.updatedAt) / 1000) : pb.positionSec;
      if (Math.abs((snap.position ?? 0) - targetPos) > 3.5) {
        controller.seek(targetPos);
      }
      const isPlaying = snap.status === 'playing';
      if (pb.playing !== isPlaying) controller.toggle();
    }
  }, [room, syncEnabled, isHost, tr]);

  const createRoom = async () => {
    setBusy(true);
    try {
      const res = await api.roomCreate(nameInput.trim() || tr('Хост', 'Host'));
      setRoom(res.room);
      setMemberId(res.memberId);
      setSyncEnabled(true);
      toast(tr(`Комната ${res.room.code} создана`, `Room ${res.room.code} created`), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const joinRoom = async () => {
    const code = codeInput.trim().toUpperCase();
    if (!code) return;
    setBusy(true);
    try {
      const res = await api.roomJoin(code, nameInput.trim() || undefined);
      setRoom(res.room);
      setMemberId(res.memberId);
      toast(tr(`Вы в комнате ${res.room.code}`, `Joined room ${res.room.code}`), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const addTrack = async (trackId: string) => {
    if (!room || !trackId) return;
    const t = trackOf(trackId);
    setBusy(true);
    try {
      const res = await api.roomAddQueue({
        code: room.code,
        trackId,
        title: t?.title,
        artist: t?.artist,
        addedBy: nameInput.trim() || room.hostName,
      });
      setRoom(res.room);
      toast(tr('Трек добавлен в общую очередь', 'Track added to shared queue'), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const leaveOrClose = async () => {
    setBusy(true);
    try {
      if (isHost) {
        await api.roomClose();
        setRoom(null);
      } else {
        const res = await api.roomLeave(memberId);
        setRoom(res.room);
      }
      setMemberId('');
      setSyncEnabled(false);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const playSharedQueue = () => {
    if (!room || !room.queue.length) return;
    const ids = room.queue.map((q) => q.trackId).filter((id) => !!trackOf(id));
    if (!ids.length) {
      toast(tr('Треки комнаты не найдены в вашей медиатеке', 'Room tracks not found in your library'), 'error');
      return;
    }
    void controller.playTracks(ids, 0, { type: 'library', label: `${tr('Комната', 'Room')} ${room.code}` });
  };

  const copyCode = async () => {
    if (!room) return;
    try {
      await navigator.clipboard.writeText(room.code);
      toast(tr('Код комнаты скопирован', 'Room code copied'));
    } catch {
      toast(tr('Не удалось скопировать код', 'Could not copy code'), 'error');
    }
  };

  return (
    <section className="pref-group">
      <h2 className="pref-group-title">{tr('Совместная комната (Listen Together)', 'Listen Together Room')}</h2>
      <div className="pref-card">
        {!room ? (
          <>
            <div className="pref-row">
              <div className="pref-text">
                <div className="pref-title">{tr('Ваше имя в комнате', 'Your display name')}</div>
                <div className="pref-desc">{tr('Отображается участникам рядом с добавленными треками.', 'Shown to room members next to queued tracks.')}</div>
              </div>
              <div className="pref-control">
                <input
                  className="input"
                  style={{ width: 200 }}
                  placeholder={tr('Например, Аяз', 'e.g. Alex')}
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                />
              </div>
            </div>
            <div className="pref-row">
              <div className="pref-text">
                <div className="pref-title">{tr('Создать новую комнату', 'Create a new room')}</div>
                <div className="pref-desc">{tr('Друзья смогут подключиться по коду в вашей сети или через проброшенный сервер и добавлять треки в общую очередь.', 'Friends can join with the room code and add tracks to the shared queue.')}</div>
              </div>
              <div className="pref-control">
                <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void createRoom()}>
                  <UsersThree size={16} /> {tr('Создать комнату', 'Create room')}
                </button>
              </div>
            </div>
            <div className="pref-row">
              <div className="pref-text">
                <div className="pref-title">{tr('Войти по коду комнаты', 'Join with room code')}</div>
                <div className="pref-desc">{tr('Введите 6-значный код активной комнаты.', 'Enter the 6-character code of an active room.')}</div>
              </div>
              <div className="pref-control" style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input"
                  style={{ width: 120, textTransform: 'uppercase' }}
                  placeholder="A7K9P2"
                  maxLength={8}
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
                />
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !codeInput.trim()} onClick={() => void joinRoom()}>
                  {tr('Войти', 'Join')}
                </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="pref-row">
              <div className="pref-text">
                <div className="pref-title">
                  {tr('Комната', 'Room')} <code>{room.code}</code>
                </div>
                <div className="pref-desc">
                  {tr(`Участников: ${room.members.length} (${room.members.map((m) => m.name).join(', ')})`, `Members: ${room.members.length} (${room.members.map((m) => m.name).join(', ')})`)}
                </div>
              </div>
              <div className="pref-control" style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyCode()}>
                  <Copy size={15} /> {tr('Копировать код', 'Copy code')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void leaveOrClose()}>
                  <SignOut size={15} /> {isHost ? tr('Закрыть комнату', 'Close room') : tr('Выйти', 'Leave')}
                </button>
              </div>
            </div>

            <div className="pref-row">
              <div className="pref-text">
                <div className="pref-title">{tr('Синхронизация воспроизведения', 'Playback sync')}</div>
                <div className="pref-desc">
                  {isHost
                    ? tr('Транслировать текущий трек и позицию другим участникам комнаты.', 'Broadcast active track and timestamp to room members.')
                    : tr('Автоматически синхронизировать ваш плеер с хостом комнаты.', 'Automatically mirror the room host playback state.')}
                </div>
              </div>
              <Switch
                checked={syncEnabled}
                onChange={setSyncEnabled}
                label={tr('Синхронизация воспроизведения', 'Playback sync')}
              />
            </div>

            {room.playback.title && (
              <div className="pref-row">
                <div className="pref-text">
                  <div className="pref-title">{tr('Сейчас в комнате', 'Now playing in room')}</div>
                  <div className="pref-desc">
                    {room.playback.title} · {room.playback.artist} ({room.playback.playing ? tr('играет', 'playing') : tr('пауза', 'paused')})
                  </div>
                </div>
              </div>
            )}

            <div className="pref-row pref-row-wide">
              <div className="pref-text">
                <div className="pref-title">{tr(`Общая очередь (${room.queue.length})`, `Shared queue (${room.queue.length})`)}</div>
                <div className="pref-desc">{tr('Добавьте текущий трек или выберите из медиатеки.', 'Add the playing track or pick one from your library.')}</div>
              </div>
              <div className="pref-control" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                {currentTrack && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void addTrack(currentTrack.id)}>
                    <Plus size={15} /> {tr('Добавить текущий трек', 'Add current track')}
                  </button>
                )}
                <select
                  className="select"
                  aria-label={tr('Выбрать трек для комнаты', 'Select track for room')}
                  value={pickTrackId}
                  onChange={(e) => setPickTrackId(e.target.value)}
                >
                  <option value="">{tr('Выбрать из медиатеки…', 'Pick from library…')}</option>
                  {order.slice(0, 60).map((id) => {
                    const t = tracks.get(id);
                    if (!t) return null;
                    return <option key={id} value={id}>{t.title} — {t.artist}</option>;
                  })}
                </select>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy || !pickTrackId} onClick={() => { void addTrack(pickTrackId); setPickTrackId(''); }}>
                  {tr('Добавить', 'Add')}
                </button>
                {room.queue.length > 0 && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={playSharedQueue}>
                    <Play size={15} weight="fill" /> {tr('Играть очередь', 'Play queue')}
                  </button>
                )}
              </div>
              {room.queue.length > 0 && (
                <ul style={{ margin: '10px 0 0', paddingLeft: 18, width: '100%' }}>
                  {room.queue.map((q) => (
                    <li key={q.id} className="small" style={{ marginBottom: 4 }}>
                      <strong>{q.title}</strong> <span className="muted">— {q.artist} · {tr('добавил', 'by')} {q.addedBy}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
