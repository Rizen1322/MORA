import { useRef, useState } from 'react';
import { Copy, Globe, LockKey, LockKeyOpen, SignOut, UsersThree, WifiHigh } from '@phosphor-icons/react';
import {
  DEFAULT_RELAY_URL,
  loadRoomPrefs,
  normalizeRelayUrl,
  resolveRoomLink,
  resolveRoomTrack,
  roomTrackFromLibrary,
  roomAddQueue,
  roomClose,
  roomCreate,
  roomJoin,
  roomLeave,
  roomSetOpen,
  saveRoomPrefs,
  type RoomMode,
  type RoomTrack,
  type RoomTrackLink,
} from '../lib/room-client.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Switch } from './common.tsx';
import { useListenRoom } from './ListenRoomProvider.tsx';
import { ListenRoomQueue } from './ListenRoomQueue.tsx';
import { useT } from '../i18n/index.ts';

export function ListenRoomGroup() {
  const { tr } = useT();
  const toast = useApp((s) => s.toast);
  const currentTrackId = useApp((s) => s.player.queue[s.player.index]?.trackId ?? null);
  const currentTrack = currentTrackId ? trackOf(currentTrackId) : undefined;
  const { room, membership, reconnecting, isHost, attach, clear, updateRoom, setSyncEnabled } = useListenRoom();
  const [prefs] = useState(loadRoomPrefs);
  const [preferredMode, setMode] = useState<RoomMode>(prefs.mode);
  const [preferredRelay, setRelayUrl] = useState(prefs.relayUrl);
  const [relayDraft, setRelayDraft] = useState(prefs.relayUrl);
  const [nameInput, setNameInput] = useState(prefs.name);
  const [codeInput, setCodeInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [startingQueue, setStartingQueue] = useState(false);
  const queueRequest = useRef(0);
  const mode = membership?.mode ?? preferredMode;
  const relayUrl = membership?.relayUrl ?? preferredRelay;
  const hostToken = membership?.hostToken ?? '';
  const syncEnabled = membership?.syncEnabled ?? false;

  const switchMode = (nextMode: RoomMode) => {
    if (busy || membership) return;
    setMode(nextMode);
    saveRoomPrefs({ mode: nextMode });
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
      attach(res.room, { mode, relayUrl, memberId: res.memberId, hostToken: res.hostToken ?? '', name: displayName });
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
    void controller.unlockAudio().catch(() => {});
    setBusy(true);
    try {
      saveRoomPrefs({ name: nameInput.trim() });
      const res = await roomJoin(mode, relayUrl, code, nameInput.trim() || undefined);
      attach(res.room, { mode, relayUrl, memberId: res.memberId, hostToken: '', name: nameInput.trim() });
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
      updateRoom(await roomSetOpen(mode, relayUrl, room.code, hostToken, open));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const addTrack = async (track: RoomTrack) => {
    if (!room || busy) return;
    setBusy(true);
    try {
      await queueTrack(track);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally { setBusy(false); }
  };

  const queueTrack = async (track: RoomTrack) => {
    if (!room) return;
    updateRoom(await roomAddQueue(mode, relayUrl, {
      ...track,
      code: room.code,
      addedBy: room.members.find((member) => member.id === membership?.memberId)?.name ?? nameInput.trim(),
    }));
  };

  const addLink = async (link: RoomTrackLink) => {
    if (!room || busy) return;
    setBusy(true);
    try {
      await queueTrack(await resolveRoomLink(link));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally { setBusy(false); }
  };

  const leaveOrClose = async () => {
    if (!membership) return;
    setBusy(true);
    try {
      if (isHost) await roomClose(mode, relayUrl, membership.code, hostToken);
      else await roomLeave(mode, relayUrl, membership.code, membership.memberId);
      clear();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally { setBusy(false); }
  };

  const playSharedQueue = async (from: number) => {
    if (!room || startingQueue) return;
    setStartingQueue(true);
    const request = ++queueRequest.current;
    const intent = controller.intentVersion;
    let queueVersion: number | null = null;
    let skipped = 0;
    try {
      await controller.unlockAudio();
      for (const track of room.queue.slice(from)) {
        if (request !== queueRequest.current) return;
        const id = await resolveRoomTrack(track).catch(() => null);
        if (request !== queueRequest.current ||
          (queueVersion === null ? intent !== controller.intentVersion : queueVersion !== controller.queueVersion)) return;
        if (!id) { skipped++; continue; }
        if (queueVersion === null) {
          const start = controller.playTracks([id], 0, { type: 'library', label: `${tr('Комната', 'Room')} ${room.code}` });
          queueVersion = controller.queueVersion;
          await start;
          setStartingQueue(false);
        } else {
          controller.addToQueue([id]);
        }
      }
      if (skipped) toast(queueVersion === null ? tr('В очереди нет доступных треков', 'No playable tracks in the queue')
        : tr(`Пропущено недоступных треков: ${skipped}`, `Unavailable tracks skipped: ${skipped}`), queueVersion === null ? 'error' : undefined);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally { if (request === queueRequest.current) setStartingQueue(false); }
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
            <button type="button" className="chip" disabled={busy || !!membership} aria-pressed={mode === 'relay'} onClick={() => switchMode('relay')}>
              <Globe size={15} /> {tr('Интернет (Relay)', 'Internet (Relay)')}
            </button>
            <button type="button" className="chip" disabled={busy || !!membership} aria-pressed={mode === 'local'} onClick={() => switchMode('local')}>
              <WifiHigh size={15} /> {tr('Локальная сеть', 'Local LAN')}
            </button>
          </div>
        </div>

        {mode === 'relay' && !membership && (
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

        {!room && membership ? (
          <div className="listen-room-banner" role="status">
            {tr('Восстанавливаем подключение к комнате', 'Reconnecting to room')} {membership.code}
          </div>
        ) : !room ? (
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
                <div className="pref-desc">{tr('Поделитесь кодом комнаты с друзьями, чтобы собирать общую очередь.', 'Share the room code with friends to build a shared queue.')}</div>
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
                    : tr('Следить за текущим треком и позицией хоста.', 'Follow the host’s current track and playback position.')}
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

            {reconnecting && <div className="listen-room-banner" role="status">
              {tr('Связь с комнатой прервалась. Переподключаемся…', 'Connection interrupted. Reconnecting…')}
            </div>}
            <ListenRoomQueue
              queue={room.queue}
              canPlay={isHost || !syncEnabled}
              busy={busy || reconnecting}
              startingQueue={startingQueue}
              onAdd={(track) => void addTrack(track)}
              onAddLink={(link) => void addLink(link)}
              onPlay={(index) => void playSharedQueue(index)}
              onAddCurrent={currentTrack ? () => void addTrack(roomTrackFromLibrary(currentTrack)) : undefined}
            />
          </>
        )}
      </div>
    </section>
  );
}
