import { useEffect, useRef, useState } from 'react';
import { Copy, Globe, LockKey, LockKeyOpen, Play, Plus, SignOut, UsersThree, WifiHigh } from '@phosphor-icons/react';
import type { ListenRoom } from '../lib/api.ts';
import {
  DEFAULT_RELAY_URL,
  loadRoomPrefs,
  normalizeRelayUrl,
  resolveAndPlayRoomTrack,
  roomAddQueue,
  roomClose,
  roomCreate,
  roomJoin,
  roomLeave,
  roomSetOpen,
  roomStatus,
  roomSync,
  saveRoomPrefs,
  type RoomMode,
} from '../lib/room-client.ts';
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

  const initPrefs = useRef(loadRoomPrefs());
  const [mode, setMode] = useState<RoomMode>(initPrefs.current.mode);
  const [relayUrl, setRelayUrl] = useState(initPrefs.current.relayUrl);
  const [relayDraft, setRelayDraft] = useState(initPrefs.current.relayUrl);
  const [room, setRoom] = useState<ListenRoom | null>(null);
  const [memberId, setMemberId] = useState('');
  const [hostToken, setHostToken] = useState('');
  const [nameInput, setNameInput] = useState(initPrefs.current.name);
  const [codeInput, setCodeInput] = useState('');
  const [pickTrackId, setPickTrackId] = useState('');
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const lastResolvedKey = useRef('');
  const resolvingRef = useRef(false);

  const pollRoom = () => {
    const code = room?.code ?? '';
    if (mode === 'relay' && !code) return;
    void roomStatus(mode, relayUrl, code).then((next) => {
      if (next) setRoom(next);
      else if (mode === 'local') setRoom(null);
    }).catch(() => {});
  };

  useEffect(() => {
    pollRoom();
    const timer = setInterval(pollRoom, 3000);
    return () => clearInterval(timer);
  }, [mode, relayUrl, room?.code]);

  const isHost = !!room && (mode === 'relay' ? !!hostToken : (memberId ? room.members[0]?.id === memberId : true));

  // Host pushes live playback state while room & sync are active; listeners mirror playback across libraries.
  useEffect(() => {
    if (!room || !syncEnabled) return;
    if (isHost) {
      const push = () => {
        const snap = controller.state;
        const tid = snap.queue[snap.index]?.trackId ?? null;
        const t = tid ? trackOf(tid) : undefined;
        void roomSync(mode, relayUrl, hostToken, {
          code: room.code,
          trackId: tid,
          title: t?.title ?? '',
          artist: t?.artist ?? '',
          source: t?.provider ?? null,
          externalId: t?.binding?.assetId ?? null,
          playing: snap.status === 'playing',
          positionSec: snap.position ?? 0,
        }).catch(() => {});
      };
      push();
      const timer = setInterval(push, 2500);
      return () => clearInterval(timer);
    }

    const pb = room.playback;
    if (!pb.trackId && !pb.title) return;
    const roomKey = `${pb.trackId ?? ''}|${pb.title}|${pb.artist}`;
    const snap = controller.state;
    const activeId = snap.queue[snap.index]?.trackId ?? null;
    const activeTrack = activeId ? trackOf(activeId) : undefined;
    const matchesCurrent = (!!pb.trackId && activeId === pb.trackId)
      || (!!pb.title && !!activeTrack && activeTrack.title.toLowerCase() === pb.title.toLowerCase());

    if (!matchesCurrent && lastResolvedKey.current !== roomKey && !resolvingRef.current) {
      lastResolvedKey.current = roomKey;
      resolvingRef.current = true;
      void resolveAndPlayRoomTrack(pb, `${tr('Комната', 'Room')} ${room.code}`)
        .then(() => {
          if (pb.positionSec > 2) controller.seek(pb.positionSec);
          if (!pb.playing && controller.state.status === 'playing') controller.toggle();
        })
        .finally(() => { resolvingRef.current = false; });
    } else if (matchesCurrent) {
      const targetPos = pb.playing ? pb.positionSec + Math.max(0, (Date.now() - pb.updatedAt) / 1000) : pb.positionSec;
      if (Math.abs((snap.position ?? 0) - targetPos) > 3.5) {
        controller.seek(targetPos);
      }
      const isPlaying = snap.status === 'playing';
      if (pb.playing !== isPlaying) controller.toggle();
    }
  }, [room, syncEnabled, isHost, mode, relayUrl, hostToken, tr]);

  const switchMode = (nextMode: RoomMode) => {
    setMode(nextMode);
    saveRoomPrefs({ mode: nextMode });
    setRoom(null);
    setMemberId('');
    setHostToken('');
    setSyncEnabled(false);
    lastResolvedKey.current = '';
  };

  const saveRelay = () => {
    const clean = normalizeRelayUrl(relayDraft) || DEFAULT_RELAY_URL;
    setRelayUrl(clean);
    setRelayDraft(clean);
    saveRoomPrefs({ relayUrl: clean });
    toast(tr('Адрес Relay сохранён', 'Relay URL saved'), 'success');
  };

  const createRoom = async () => {
    if (mode === 'relay' && !relayUrl) {
      toast(tr('Сначала укажите адрес Relay-сервера', 'Enter a Relay server URL first'), 'error');
      return;
    }
    setBusy(true);
    try {
      const displayName = nameInput.trim() || tr('Хост', 'Host');
      saveRoomPrefs({ name: nameInput.trim() });
      const res = await roomCreate(mode, relayUrl, displayName);
      setRoom(res.room);
      setMemberId(res.memberId);
      setHostToken(res.hostToken ?? '');
      setSyncEnabled(true);
      toast(tr(`Комната ${res.room.code} создана`, `Room ${res.room.code} created`), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const joinRoom = async () => {
    if (mode === 'relay' && !relayUrl) {
      toast(tr('Сначала укажите адрес Relay-сервера', 'Enter a Relay server URL first'), 'error');
      return;
    }
    const code = codeInput.trim().toUpperCase();
    if (!code) return;
    setBusy(true);
    try {
      saveRoomPrefs({ name: nameInput.trim() });
      const res = await roomJoin(mode, relayUrl, code, nameInput.trim() || undefined);
      setRoom(res.room);
      setMemberId(res.memberId);
      setHostToken('');
      lastResolvedKey.current = '';
      toast(tr(`Вы в комнате ${res.room.code}`, `Joined room ${res.room.code}`), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const toggleOpen = async (open: boolean) => {
    if (!room || !isHost) return;
    setBusy(true);
    try {
      setRoom(await roomSetOpen(mode, relayUrl, room.code, hostToken, open));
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
      const updated = await roomAddQueue(mode, relayUrl, {
        code: room.code,
        trackId,
        title: t?.title,
        artist: t?.artist,
        source: t?.provider ?? null,
        externalId: t?.binding?.assetId ?? null,
        addedBy: nameInput.trim() || room.hostName,
      });
      setRoom(updated);
      toast(tr('Трек добавлен в общую очередь', 'Track added to shared queue'), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const leaveOrClose = async () => {
    if (!room) return;
    setBusy(true);
    try {
      if (isHost) {
        await roomClose(mode, relayUrl, room.code, hostToken);
        setRoom(null);
      } else {
        await roomLeave(mode, relayUrl, room.code, memberId);
        setRoom(null);
      }
      setMemberId('');
      setHostToken('');
      setSyncEnabled(false);
      lastResolvedKey.current = '';
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const playSharedQueue = async () => {
    if (!room || !room.queue.length) return;
    const localIds = room.queue.map((q) => q.trackId).filter((id) => !!trackOf(id));
    if (localIds.length === room.queue.length) {
      void controller.playTracks(localIds, 0, { type: 'library', label: `${tr('Комната', 'Room')} ${room.code}` });
      return;
    }
    const first = room.queue[0];
    await resolveAndPlayRoomTrack(
      { ...room.playback, trackId: first.trackId, title: first.title, artist: first.artist, source: first.source, externalId: first.externalId },
      `${tr('Комната', 'Room')} ${room.code}`,
    );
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
        <div className="pref-row">
          <div className="pref-text">
            <div className="pref-title">{tr('Режим подключения', 'Connection mode')}</div>
            <div className="pref-desc">
              {mode === 'relay'
                ? tr('Через интернет (Cloudflare Worker / Relay) — просто по 6-значному коду без VPN и настройки портов.', 'Over the internet (Cloudflare Worker Relay) — join with a 6-char room code, no VPN required.')
                : tr('Локальная сеть — напрямую через ваш компьютер в одном Wi-Fi или VPN (Radmin/Hamachi).', 'Local network — directly via your PC over Wi-Fi or VPN.')}
            </div>
          </div>
          <div className="pref-control tabs" role="group" aria-label={tr('Режим комнаты', 'Room mode')}>
            <button type="button" className="chip" aria-pressed={mode === 'relay'} onClick={() => switchMode('relay')}>
              <Globe size={15} /> {tr('Интернет (Relay)', 'Internet (Relay)')}
            </button>
            <button type="button" className="chip" aria-pressed={mode === 'local'} onClick={() => switchMode('local')}>
              <WifiHigh size={15} /> {tr('Локальная сеть', 'Local LAN')}
            </button>
          </div>
        </div>

        {mode === 'relay' && !room && (
          <div className="pref-row">
            <div className="pref-text">
              <div className="pref-title">{tr('Адрес Relay-сервера', 'Relay server URL')}</div>
              <div className="pref-desc">
                {tr('Бесплатный воркер из папки relay/cloudflare-worker (wrangler deploy). Достаточно указать один раз.', 'Free worker from relay/cloudflare-worker (wrangler deploy). Enter the same URL on host and guests.')}
              </div>
            </div>
            <div className="pref-control" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                className="input"
                style={{ width: 250 }}
                placeholder={DEFAULT_RELAY_URL}
                value={relayDraft}
                onChange={(e) => setRelayDraft(e.target.value)}
              />
              <button type="button" className="btn btn-secondary btn-sm" onClick={saveRelay}>
                {tr('Сохранить', 'Save')}
              </button>
              {relayUrl !== DEFAULT_RELAY_URL && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setRelayUrl(DEFAULT_RELAY_URL);
                    setRelayDraft(DEFAULT_RELAY_URL);
                    saveRoomPrefs({ relayUrl: DEFAULT_RELAY_URL });
                  }}
                >
                  {tr('По умолчанию', 'Reset')}
                </button>
              )}
            </div>
          </div>
        )}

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
                <div className="pref-desc">{tr('Выдаётся 6-значный код. Треки автоматически подхватываются у друзей из медиатеки или YouTube Music.', 'Generates a 6-char room code. Tracks resolve across friends from their library or YouTube Music.')}</div>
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
              <div className="pref-control" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyCode()}>
                  <Copy size={15} /> {tr('Копировать код', 'Copy code')}
                </button>
                {isHost && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => void toggleOpen(room.open === false)}
                    title={room.open === false ? tr('Открыть вход новым гостям', 'Allow new guests to join') : tr('Закрыть вход по коду', 'Lock room from new guests')}
                  >
                    {room.open === false ? <LockKey size={15} /> : <LockKeyOpen size={15} />}
                    {room.open === false ? tr('Вход закрыт', 'Locked') : tr('Открыта', 'Open')}
                  </button>
                )}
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
                    : tr('Автоматически синхронизировать ваш плеер с хостом (из медиатеки или YouTube Music).', 'Automatically mirror the room host (via library or YouTube Music).')}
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
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void playSharedQueue()}>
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
