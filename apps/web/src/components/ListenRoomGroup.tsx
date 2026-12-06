import { useRef, useState } from 'react';
import {
  ArrowsClockwise,
  Broadcast,
  Copy,
  Crown,
  Globe,
  LockKey,
  LockKeyOpen,
  MusicNotes,
  PaperPlaneRight,
  Pause,
  Play,
  Radio,
  ShareNetwork,
  SignOut,
  SkipForward,
  ThumbsUp,
  UsersThree,
  Waveform,
  WifiHigh,
} from '@phosphor-icons/react';
import { type ListenRoomDjMode } from '../lib/api.ts';
import {
  DEFAULT_RELAY_URL,
  loadRoomPrefs,
  normalizeRelayUrl,
  resolveRoomLink,
  resolveRoomTrack,
  roomTrackFromLibrary,
  roomAddQueue,
  roomClearQueue,
  roomClose,
  roomCreate,
  roomJoin,
  roomLeave,
  roomRemoveQueueItem,
  roomSetOpen,
  saveRoomPrefs,
  type RoomMode,
  type RoomTrack,
  type RoomTrackLink,
} from '../lib/room-client.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { useRoomStore } from '../store/room.ts';
import { Cover, Switch } from './common.tsx';
import { useListenRoom } from './ListenRoomProvider.tsx';
import { ListenRoomQueue } from './ListenRoomQueue.tsx';
import { useT } from '../i18n/index.ts';

const REACTION_EMOJIS = ['🔥', '❤️', '👏', '🤯', '🎧', '😭', '💃', '⚡'] as const;

export function ListenRoomGroup() {
  const { tr } = useT();
  const toast = useApp((s) => s.toast);
  const currentTrackId = useApp((s) => s.player.queue[s.player.index]?.trackId ?? null);
  const currentTrack = currentTrackId ? trackOf(currentTrackId) : undefined;
  const playerPlaying = useApp((s) => s.player.status === 'playing' || s.player.status === 'buffering');
  const yandexConnected = useApp((s) => s.providers.some((p) => p.id === 'yandex' && (p.status === 'connected' || (p.hasSecret && p.status === 'error'))));
  const waveContextType = useApp((s) => s.player.context?.type);
  const {
    room,
    membership,
    reconnecting,
    realtime,
    connectionState,
    pingMs,
    isHost,
    attach,
    clear,
    updateRoom,
    setSyncEnabled,
    resyncNow,
    sendReaction,
    sendChat,
    voteSkip,
    sendCommand,
    setDjMode,
    transferHost,
    promoteQueueItem,
    shuffleQueue,
  } = useListenRoom();
  const autoEnqueueGuests = useRoomStore((s) => s.autoEnqueueGuests);
  const setAutoEnqueueGuests = useRoomStore((s) => s.setAutoEnqueueGuests);

  const [prefs] = useState(loadRoomPrefs);
  const [preferredMode, setMode] = useState<RoomMode>(prefs.mode);
  const [preferredRelay, setRelayUrl] = useState(prefs.relayUrl);
  const [relayDraft, setRelayDraft] = useState(prefs.relayUrl);
  const [nameInput, setNameInput] = useState(prefs.name);
  const [codeInput, setCodeInput] = useState('');
  const [chatDraft, setChatDraft] = useState('');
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
      memberId: membership?.memberId,
      addedBy: room.members.find((member) => member.id === membership?.memberId)?.name ?? nameInput.trim(),
    }));
  };

  const removeQueueItem = async (itemId: string) => {
    if (!room || busy) return;
    setBusy(true);
    try {
      updateRoom(await roomRemoveQueueItem(mode, relayUrl, room.code, itemId, {
        memberId: membership?.memberId,
        hostToken: hostToken || undefined,
      }));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally { setBusy(false); }
  };

  const clearQueue = async () => {
    if (!room || !isHost || busy) return;
    setBusy(true);
    try {
      updateRoom(await roomClearQueue(mode, relayUrl, room.code, hostToken));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally { setBusy(false); }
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

  const leaveOrClose = async (transfer = false) => {
    if (!membership) return;
    setBusy(true);
    try {
      if (isHost && !transfer) await roomClose(mode, relayUrl, membership.code, hostToken);
      else await roomLeave(mode, relayUrl, membership.code, membership.memberId, transfer);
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

  const startOnlineRadio = async () => {
    try {
      await controller.unlockAudio();
      const { startRadio } = await import('../lib/radio.ts');
      await startRadio();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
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

  const copyInvite = async () => {
    if (!room) return;
    const text = tr(
      `Залетай в MORA слушать музыку вместе! Код комнаты: ${room.code}`,
      `Join my MORA Listen Together room! Room code: ${room.code}`,
    );
    try {
      await navigator.clipboard.writeText(text);
      toast(tr('Приглашение скопировано', 'Invite copied'), 'success');
    } catch {
      toast(tr('Не удалось скопировать приглашение', 'Could not copy invite'), 'error');
    }
  };

  const nowCover = currentTrack?.id === room?.playback.trackId ? currentTrack?.coverUrl : room?.playback.coverUrl;
  const freshReactions = (room?.reactions ?? []).slice(-6);
  const messages = (room?.messages ?? []).slice(-30);
  const djMode: ListenRoomDjMode = room?.djMode ?? 'host';
  const voters = room?.skipVotes?.voters ?? [];
  const skipVoted = !!membership?.memberId && voters.includes(membership.memberId);
  const skipThreshold = room ? (room.members.length <= 2 ? 1 : Math.ceil(room.members.length / 2)) : 1;

  const submitChat = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = chatDraft.trim();
    if (!clean || busy) return;
    setChatDraft('');
    await sendChat(clean);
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
                {tr('Публичный воркер MORA уже настроен по умолчанию. Можно указать свой из relay/cloudflare-worker.', 'The public MORA relay is pre-configured. You can also use your own from relay/cloudflare-worker.')}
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
                <div className="pref-desc">{tr('Отображается участникам рядом с добавленными треками и реакциями.', 'Shown to room members next to queued tracks and reactions.')}</div>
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
                <div className="pref-desc">{tr('Выдаётся 6-значный код. Можно сразу включить «Мою волну» и собирать общую очередь.', 'Generates a 6-character code. Launch My Wave together and share a live queue.')}</div>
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
                <div className="pref-title listen-room-header-title">
                  <span>{tr('Комната', 'Room')} <code>{room.code}</code></span>
                  <span className={`listen-room-status ${connectionState}`}>
                    <i />
                    {reconnecting
                      ? tr('переподключение…', 'reconnecting…')
                      : realtime
                        ? tr('WS Live', 'WS Live')
                        : tr('в сети', 'live')}
                    {pingMs !== null && !reconnecting ? ` · ${pingMs} ms` : ''}
                  </span>
                </div>
                <div className="listen-room-members">
                  {room.members.map((m, i) => (
                    <span key={m.id} className={`listen-room-member-pill ${i === 0 ? 'host' : ''}`}>
                      {m.name}{i === 0 ? ` (${tr('хост', 'host')})` : ''}
                      {isHost && i > 0 && (
                        <button
                          type="button"
                          className="listen-room-crown-btn"
                          title={tr(`Передать права хоста: ${m.name}`, `Pass host to ${m.name}`)}
                          aria-label={tr(`Передать права хоста: ${m.name}`, `Pass host to ${m.name}`)}
                          onClick={() => void transferHost(m.id)}
                        >
                          <Crown size={13} weight="fill" />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              </div>
              <div className="pref-control" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyCode()}>
                  <Copy size={15} /> {tr('Код', 'Code')}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyInvite()}>
                  <ShareNetwork size={15} /> {tr('Пригласить', 'Invite')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void resyncNow()} title={tr('Синхронизировать сейчас', 'Resync now')}>
                  <ArrowsClockwise size={15} /> {tr('Синхра', 'Resync')}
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
                    {room.open === false ? tr('Закрыта', 'Locked') : tr('Открыта', 'Open')}
                  </button>
                )}
                {isHost && room.members.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => void leaveOrClose(true)}
                    title={tr('Передать права хоста следующему участнику и выйти', 'Hand host to next member and leave')}
                  >
                    <Crown size={15} /> {tr('Выйти (передать хоста)', 'Pass host & leave')}
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void leaveOrClose(false)}>
                  <SignOut size={15} /> {isHost ? tr('Закрыть комнату', 'Close room') : tr('Выйти', 'Leave')}
                </button>
              </div>
            </div>

            <div className="listen-room-hero">
              <Cover url={nowCover} seed={room.playback.trackId || room.code} size={64} />
              <div className="listen-room-hero-copy">
                <div className="listen-room-hero-badges">
                  <span className="listen-room-badge">
                    <Broadcast size={13} />
                    {room.playback.playing ? tr('В эфире', 'On air') : tr('Пауза', 'Paused')}
                  </span>
                  {room.playback.contextLabel && (
                    <span className="listen-room-badge subtle">{room.playback.contextLabel}</span>
                  )}
                </div>
                <strong className="ellipsis">
                  {room.playback.title || tr('Пока ничего не играет', 'Nothing playing yet')}
                </strong>
                <span className="ellipsis muted">
                  {room.playback.artist || (isHost ? tr('Запустите трек или Мою волну ниже', 'Start a track or My Wave below') : tr('Ожидаем трек от хоста…', 'Waiting for host playback…'))}
                </span>
                {room.nextTrack?.title && (
                  <span className="listen-room-next ellipsis">
                    {tr('Дальше:', 'Up next:')} {room.nextTrack.title}{room.nextTrack.artist ? ` — ${room.nextTrack.artist}` : ''}
                  </span>
                )}
              </div>
              <div className="listen-room-reactions">
                <div className="listen-room-reaction-bar" role="group" aria-label={tr('Реакции и управление', 'Reactions & controls')}>
                  {REACTION_EMOJIS.map((emoji) => (
                    <button key={emoji} type="button" className="listen-room-react-btn" onClick={() => void sendReaction(emoji)}>
                      {emoji}
                    </button>
                  ))}
                  {(isHost || djMode === 'collaborative') ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        title={tr('Пауза / продолжить для комнаты', 'Toggle room playback')}
                        onClick={() => isHost ? controller.toggle() : void sendCommand('toggle')}
                      >
                        {(isHost ? playerPlaying : room.playback.playing) ? <Pause size={15} weight="fill" /> : <Play size={15} weight="fill" />}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        title={tr('Следующий трек', 'Next track')}
                        onClick={() => isHost ? void controller.nextTrack() : void sendCommand('next')}
                      >
                        <SkipForward size={15} weight="fill" /> {tr('Скип', 'Skip')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={`btn btn-secondary btn-sm ${skipVoted ? 'is-voted' : ''}`}
                      disabled={skipVoted}
                      onClick={() => void voteSkip()}
                      title={tr('Голосовать за пропуск трека', 'Vote to skip track')}
                    >
                      <ThumbsUp size={15} weight={skipVoted ? 'fill' : 'regular'} />
                      {tr('Голос за скип', 'Vote skip')} · {voters.length}/{skipThreshold}
                    </button>
                  )}
                </div>
                {freshReactions.length > 0 && (
                  <div className="listen-room-reaction-feed" aria-live="polite">
                    {freshReactions.map((r) => (
                      <span key={r.id} className="listen-room-reaction-chip">
                        {r.emoji} <small>{r.from}</small>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="pref-row">
              <div className="pref-text">
                <div className="pref-title">{tr('Режим DJ в комнате', 'Room DJ mode')}</div>
                <div className="pref-desc">
                  {djMode === 'collaborative'
                    ? tr('Общий DJ: все участники могут ставить паузу и пропускать треки.', 'Collaborative DJ: anyone in the room can pause or skip.')
                    : djMode === 'round-robin'
                      ? tr('По очереди: треки разных участников автоматически чередуются в общей очереди.', 'Round-robin: queued tracks from each member take turns fairly.')
                      : tr('Только хост управляет воспроизведением; гости могут голосовать за пропуск.', 'Host only: guests suggest tracks and vote to skip.')}
                </div>
              </div>
              {isHost ? (
                <div className="pref-control tabs" role="group" aria-label={tr('Режим DJ', 'DJ mode')}>
                  {([
                    ['host', tr('Только хост', 'Host only')],
                    ['collaborative', tr('Общий DJ', 'Collaborative')],
                    ['round-robin', tr('По очереди', 'Round-robin')],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className="chip"
                      aria-pressed={djMode === key}
                      onClick={() => void setDjMode(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="listen-room-member-pill host">
                  {djMode === 'collaborative' ? tr('Общий DJ', 'Collaborative') : djMode === 'round-robin' ? tr('По очереди', 'Round-robin') : tr('Только хост', 'Host only')}
                </span>
              )}
            </div>

            {isHost && (
              <div className="pref-row">
                <div className="pref-text">
                  <div className="pref-title">{tr('Волна и радио в комнате', 'Wave & radio for everyone')}</div>
                  <div className="pref-desc">{tr('Запустите бесконечный поток для всех участников прямо из комнаты.', 'Start an endless stream for everyone right inside the room.')}</div>
                </div>
                <div className="pref-control listen-room-wave-bar">
                  <button
                    type="button"
                    className={`chip ${waveContextType === 'wave' ? 'active' : ''}`}
                    onClick={() => void controller.startWave('own')}
                  >
                    <Waveform size={15} /> {tr('Моя волна', 'My Wave')}
                  </button>
                  <button
                    type="button"
                    className={`chip ${waveContextType === 'online-radio' ? 'active' : ''}`}
                    onClick={() => void startOnlineRadio()}
                  >
                    <Radio size={15} /> {tr('Онлайн-радио', 'Online radio')}
                  </button>
                  {yandexConnected && (
                    <button
                      type="button"
                      className={`chip ${waveContextType === 'yandex-wave' ? 'active' : ''}`}
                      onClick={() => void controller.startWave('yandex')}
                    >
                      <MusicNotes size={15} /> {tr('Яндекс Волна', 'Yandex Wave')}
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="pref-row">
              <div className="pref-text">
                <div className="pref-title">{tr('Синхронизация воспроизведения', 'Playback sync')}</div>
                <div className="pref-desc">
                  {isHost
                    ? tr('Транслировать текущий трек, волну и позицию другим участникам комнаты.', 'Broadcast active track, wave, and timestamp to room members.')
                    : tr('Автоматически следить за текущим треком и позицией хоста.', 'Automatically follow the host’s track and timestamp.')}
                </div>
              </div>
              <Switch
                checked={syncEnabled}
                onChange={setSyncEnabled}
                label={tr('Синхронизация воспроизведения', 'Playback sync')}
              />
            </div>

            {isHost && (
              <div className="pref-row">
                <div className="pref-text">
                  <div className="pref-title">{tr('Авто-очередь треков от друзей', 'Auto-queue guest requests')}</div>
                  <div className="pref-desc">{tr('Новые треки, добавленные друзьями в комнату, сразу попадают в вашу очередь воспроизведения.', 'Tracks queued by friends are automatically added to your playback queue.')}</div>
                </div>
                <Switch
                  checked={autoEnqueueGuests}
                  onChange={setAutoEnqueueGuests}
                  label={tr('Авто-очередь треков от друзей', 'Auto-queue guest requests')}
                />
              </div>
            )}

            {reconnecting && <div className="listen-room-banner" role="status">
              {tr('Связь с комнатой прервалась. Переподключаемся…', 'Connection interrupted. Reconnecting…')}
            </div>}
            <ListenRoomQueue
              queue={room.queue}
              canPlay={isHost || !syncEnabled}
              isHost={isHost}
              canControlQueue={isHost || djMode === 'collaborative'}
              memberId={membership?.memberId}
              busy={busy || reconnecting}
              startingQueue={startingQueue}
              onAdd={(track) => void addTrack(track)}
              onAddLink={(link) => void addLink(link)}
              onPlay={(index) => void playSharedQueue(index)}
              onRemove={(itemId) => void removeQueueItem(itemId)}
              onPromote={(itemId) => void promoteQueueItem(itemId)}
              onShuffle={() => void shuffleQueue()}
              onClear={() => void clearQueue()}
              onAddCurrent={currentTrack ? () => void addTrack(roomTrackFromLibrary(currentTrack)) : undefined}
            />

            <section className="listen-room-chat" aria-label={tr('Чат комнаты', 'Room chat')}>
              <h3 className="listen-room-chat-title">{tr('Мини-чат комнаты', 'Room mini-chat')}</h3>
              <div className="listen-room-chat-feed">
                {messages.length === 0 ? (
                  <p className="caption muted" style={{ margin: '6px 0' }}>{tr('Напишите участникам — сообщения видны в комнате, полноэкранном плеере и Party Mode.', 'Send a message — visible in the room, full player, and Party Mode.')}</p>
                ) : (
                  messages.map((m) => (
                    <div key={m.id} className={`listen-room-chat-item ${m.memberId === membership?.memberId ? 'mine' : ''}`}>
                      <strong>{m.from}:</strong> <span>{m.text}</span>
                    </div>
                  ))
                )}
              </div>
              <form className="listen-room-chat-form" onSubmit={(e) => void submitChat(e)}>
                <input
                  type="text"
                  className="input"
                  maxLength={240}
                  placeholder={tr('Написать сообщение в комнату…', 'Message everyone in the room…')}
                  value={chatDraft}
                  onChange={(e) => setChatDraft(e.target.value)}
                />
                <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !chatDraft.trim()}>
                  <PaperPlaneRight size={15} weight="fill" /> {tr('Отправить', 'Send')}
                </button>
              </form>
            </section>
          </>
        )}
      </div>
    </section>
  );
}
