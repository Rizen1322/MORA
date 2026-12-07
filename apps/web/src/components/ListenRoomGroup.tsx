import { useRef, useState } from 'react';
import {
  ArrowsClockwise,
  Broadcast,
  Check,
  Copy,
  Crown,
  Globe,
  LockKey,
  LockKeyOpen,
  MusicNotes,
  PaperPlaneRight,
  Pause,
  Play,
  Plus,
  Radio,
  ShareNetwork,
  SignOut,
  SkipForward,
  SlidersHorizontal,
  Sparkle,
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
  resolveLocalRoomCover,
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
import { REACTION_LABELS, ROOM_REACTIONS, RoomReactionIcon } from './RoomReactionIcon.tsx';
import { useT } from '../i18n/index.ts';

function formatChatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function memberInitial(name: string): string {
  const ch = name.trim().charAt(0);
  return ch ? ch.toUpperCase() : '?';
}

export function ListenRoomGroup() {
  const { tr } = useT();
  const toast = useApp((s) => s.toast);
  const tracksMap = useApp((s) => s.tracks);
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
    sharedWave,
    setSharedWave,
    toggleSharedWave,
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
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [showAllReactions, setShowAllReactions] = useState(false);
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
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1600);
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

  const submitChat = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = chatDraft.trim();
    if (!clean || busy) return;
    setChatDraft('');
    await sendChat(clean);
  };

  if (!room && membership) {
    return (
      <section className="room-shell" aria-label={tr('Совместное прослушивание', 'Listen Together')}>
        <div className="room-reconnect-banner" role="status">
          <span className="room-status-dot is-warn" aria-hidden="true" />
          <span>{tr('Восстанавливаем подключение к комнате', 'Reconnecting to room')} <strong>{membership.code}</strong>…</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void leaveOrClose(false)}>
            {tr('Отменить', 'Cancel')}
          </button>
        </div>
      </section>
    );
  }

  if (!room) {
    return (
      <section className="room-lobby" aria-label={tr('Совместное прослушивание', 'Listen Together')}>
        <div className="room-lobby-card is-create">
          <div className="room-lobby-kicker">
            <UsersThree size={15} weight="duotone" />
            <span>{tr('Совместное прослушивание · Эфир', 'Listen Together · Live booth')}</span>
          </div>
          <h1 className="room-lobby-title">{tr('Слушайте вместе', 'Listen together')}</h1>
          <p className="room-lobby-sub">
            {tr(
              'Единая очередь, волна и живые реакции в реальном времени — через интернет или локальную сеть.',
              'Shared queue, My Wave, and real-time reactions — over the internet or your local network.',
            )}
          </p>

          <div className="room-mode-switch" role="group" aria-label={tr('Режим подключения', 'Connection mode')}>
            <button
              type="button"
              className={`room-seg-btn ${mode === 'relay' ? 'active' : ''}`}
              disabled={busy}
              aria-pressed={mode === 'relay'}
              onClick={() => switchMode('relay')}
            >
              <Globe size={15} /> {tr('Интернет · Relay', 'Internet · Relay')}
            </button>
            <button
              type="button"
              className={`room-seg-btn ${mode === 'local' ? 'active' : ''}`}
              disabled={busy}
              aria-pressed={mode === 'local'}
              onClick={() => switchMode('local')}
            >
              <WifiHigh size={15} /> {tr('Локальная сеть', 'Local LAN')}
            </button>
          </div>

          <div className="room-field-row">
            <label className="room-field-label" htmlFor="room-name-input">
              {tr('Ваше имя в комнате', 'Display name')}
            </label>
            <input
              id="room-name-input"
              className="input room-name-input"
              placeholder={tr('Например, Аяз', 'e.g. Alex')}
              value={nameInput}
              maxLength={32}
              onChange={(e) => setNameInput(e.target.value)}
            />
          </div>

          <div className="room-lobby-cta">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void createRoom()}>
              <UsersThree size={17} weight="fill" /> {tr('Создать комнату', 'Create room')}
            </button>
          </div>

          {mode === 'relay' && (
            <details className="room-relay-details">
              <summary>{tr('Настройки Relay-сервера', 'Relay server settings')}</summary>
              <div className="room-relay-form">
                <input
                  className="input"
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
            </details>
          )}
        </div>

        <form
          className="room-lobby-card is-join"
          onSubmit={(e) => {
            e.preventDefault();
            void joinRoom();
          }}
        >
          <div>
            <span className="room-join-kicker">{tr('Есть приглашение?', 'Have an invite?')}</span>
            <h2 className="room-join-title">{tr('Войти по коду', 'Join with code')}</h2>
            <p className="room-lobby-sub">
              {tr('Введите 6-значный код активной комнаты друга.', 'Enter the 6-character code of an active room.')}
            </p>
          </div>

          <input
            className="input room-code-input"
            placeholder="WDH3TG"
            aria-label={tr('Код комнаты', 'Room code')}
            maxLength={8}
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
          />

          <button type="submit" className="btn btn-secondary room-join-btn" disabled={busy || !codeInput.trim()}>
            {tr('Войти в комнату', 'Join room')}
          </button>

          <p className="room-discord-note">
            {tr(
              'Если друг слушает с включённым Discord Rich Presence, в комнату можно зайти прямо из его профиля Discord.',
              'If a friend has Discord Rich Presence enabled, you can also join directly from their Discord profile.',
            )}
          </p>
        </form>
      </section>
    );
  }

  const nowCover = currentTrack?.id === room.playback.trackId
    ? currentTrack?.coverUrl
    : resolveLocalRoomCover(room.playback, tracksMap);
  const visibleReactions = showAllReactions ? ROOM_REACTIONS : ROOM_REACTIONS.slice(0, 5);
  const freshReactions = (room.reactions ?? []).slice(-6);
  const messages = (room.messages ?? []).slice(-30);
  const djMode: ListenRoomDjMode = room.djMode ?? 'host';
  const voters = room.skipVotes?.voters ?? [];
  const skipVoted = !!membership?.memberId && voters.includes(membership.memberId);
  const skipThreshold = room.members.length <= 2 ? 1 : Math.ceil(room.members.length / 2);
  const quickReplies = [
    { emoji: '🔥', label: tr('Огонь', 'Fire') },
    { emoji: '🎧', label: tr('На повтор', 'Run it back') },
    { emoji: '👏', label: tr('В очередь', 'Queue up') },
    { emoji: '⚡', label: tr('Скип', 'Skip') },
  ];

  return (
    <section className="room-shell" aria-label={tr('Совместная комната', 'Listen Together room')}>
      <header className="room-masthead">
        <div className="room-masthead-left">
          <button
            type="button"
            className="room-code-btn"
            onClick={() => void copyCode()}
            title={tr('Скопировать код комнаты', 'Copy room code')}
          >
            <span className="room-code-label">{tr('Комната', 'Room')}</span>
            <strong className="room-code-value">{room.code}</strong>
            {copiedCode ? <Check size={14} weight="bold" /> : <Copy size={14} />}
          </button>

          <span className={`room-status-pill is-${connectionState}`}>
            <span className="room-status-dot" aria-hidden="true" />
            <span>
              {reconnecting
                ? tr('переподключение…', 'reconnecting…')
                : realtime
                  ? 'WS Live'
                  : tr('в сети', 'live')}
              {pingMs !== null && !reconnecting ? ` · ${pingMs} ms` : ''}
            </span>
          </span>

          <div className="room-roster" aria-label={tr('Участники комнаты', 'Room listeners')}>
            {room.members.map((m, i) => (
              <div key={m.id} className={`room-member-chip ${i === 0 ? 'is-host' : ''}`}>
                <span className="room-member-avatar" aria-hidden="true">
                  {memberInitial(m.name)}
                  {i === 0 && (
                    <span className="room-member-crown" title={tr('Хост', 'Host')}>
                      <Crown size={9} weight="fill" />
                    </span>
                  )}
                </span>
                <span className="room-member-name">{m.name}</span>
                {isHost && i > 0 && (
                  <button
                    type="button"
                    className="room-pass-host-btn"
                    title={tr(`Передать права хоста: ${m.name}`, `Pass host to ${m.name}`)}
                    aria-label={tr(`Передать права хоста: ${m.name}`, `Pass host to ${m.name}`)}
                    onClick={() => void transferHost(m.id)}
                  >
                    <Crown size={12} weight="fill" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="room-masthead-actions">
          <button type="button" className="btn btn-secondary btn-sm room-invite-btn" onClick={() => void copyInvite()}>
            <ShareNetwork size={15} /> {tr('Пригласить', 'Invite')}
          </button>

          <button
            type="button"
            className="room-tool-btn"
            onClick={() => void resyncNow()}
            title={tr('Синхронизировать сейчас', 'Resync now')}
            aria-label={tr('Синхронизировать сейчас', 'Resync now')}
          >
            <ArrowsClockwise size={16} />
          </button>

          {isHost && (
            <button
              type="button"
              className={`room-tool-btn ${room.open === false ? 'is-locked' : ''}`}
              disabled={busy}
              onClick={() => void toggleOpen(room.open === false)}
              title={room.open === false ? tr('Комната закрыта · открыть вход', 'Locked · allow new guests') : tr('Комната открыта · закрыть вход', 'Open · lock room')}
              aria-label={room.open === false ? tr('Открыть вход новым гостям', 'Allow new guests') : tr('Закрыть вход по коду', 'Lock room')}
            >
              {room.open === false ? <LockKey size={16} weight="fill" /> : <LockKeyOpen size={16} />}
            </button>
          )}

          <button
            type="button"
            className={`room-tool-btn ${settingsOpen ? 'is-active' : ''}`}
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((v) => !v)}
            title={tr('Настройки комнаты', 'Room settings')}
            aria-label={tr('Настройки комнаты', 'Room settings')}
          >
            <SlidersHorizontal size={16} />
          </button>

          <button
            type="button"
            className="room-exit-btn"
            disabled={busy}
            onClick={() => void leaveOrClose(false)}
            title={isHost ? tr('Закрыть комнату', 'Close room') : tr('Выйти из комнаты', 'Leave room')}
          >
            <SignOut size={15} />
            <span>{isHost ? tr('Закрыть', 'Close') : tr('Выйти', 'Leave')}</span>
          </button>
        </div>
      </header>

      {settingsOpen && (
        <section className="room-settings-tray" aria-label={tr('Настройки комнаты', 'Room settings')}>
          <div className="room-setting-item">
            <div>
              <div className="room-setting-title">{tr('Синхронизация воспроизведения', 'Playback sync')}</div>
              <div className="room-setting-desc">
                {isHost
                  ? tr('Транслировать трек и позицию другим участникам.', 'Broadcast track and position to guests.')
                  : tr('Следовать за треком и позицией хоста.', 'Automatically follow the host’s playback.')}
              </div>
            </div>
            <Switch
              checked={syncEnabled}
              onChange={setSyncEnabled}
              label={tr('Синхронизация воспроизведения', 'Playback sync')}
            />
          </div>

          {isHost && (
            <div className="room-setting-item">
              <div>
                <div className="room-setting-title">{tr('Авто-очередь от друзей', 'Auto-queue guest requests')}</div>
                <div className="room-setting-desc">
                  {tr('Новые треки друзей сразу попадают в очередь плеера.', 'Guest tracks automatically enter your player queue.')}
                </div>
              </div>
              <Switch
                checked={autoEnqueueGuests}
                onChange={setAutoEnqueueGuests}
                label={tr('Авто-очередь от друзей', 'Auto-queue guest requests')}
              />
            </div>
          )}

          <div className="room-setting-item">
            <div>
              <div className="room-setting-title">{tr('Режим подключения', 'Connection mode')}</div>
              <div className="room-setting-desc">
                {mode === 'relay'
                  ? tr('Интернет · Cloudflare Relay (по 6-значному коду)', 'Internet · Cloudflare Relay (6-char room code)')
                  : tr('Локальная сеть · прямое подключение по LAN / VPN', 'Local LAN · direct connection over Wi-Fi or VPN')}
              </div>
            </div>
            <span className="room-setting-badge">
              {mode === 'relay' ? <Globe size={14} /> : <WifiHigh size={14} />}
              {mode === 'relay' ? 'Relay' : 'LAN'}
            </span>
          </div>

          {isHost && room.members.length > 1 && (
            <div className="room-setting-item">
              <div>
                <div className="room-setting-title">{tr('Передать права и выйти', 'Pass host & leave')}</div>
                <div className="room-setting-desc">
                  {tr('Комната продолжит работу со следующим участником в роли хоста.', 'The room stays active with the next member as host.')}
                </div>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void leaveOrClose(true)}>
                <Crown size={14} /> {tr('Передать', 'Pass host')}
              </button>
            </div>
          )}
        </section>
      )}

      {reconnecting && (
        <div className="room-reconnect-banner" role="status">
          <span className="room-status-dot is-warn" aria-hidden="true" />
          <span>{tr('Связь с комнатой прервалась. Переподключаемся…', 'Connection interrupted. Reconnecting…')}</span>
        </div>
      )}

      <section className="room-stage" aria-label={tr('Эфир комнаты', 'Now playing in room')}>
        <div className="room-stage-main">
          <div className="room-stage-art">
            <Cover url={nowCover} seed={room.playback.trackId || room.code} size={92} />
          </div>

          <div className="room-stage-meta">
            <div className="room-stage-kicker">
              <Broadcast size={13} weight="fill" />
              <span>{room.playback.playing ? tr('В эфире', 'On air') : tr('Пауза', 'Paused')}</span>
              {room.playback.contextLabel && (
                <>
                  <span className="room-kicker-sep" aria-hidden="true">·</span>
                  <span className="room-kicker-context">{room.playback.contextLabel}</span>
                </>
              )}
            </div>
            <h2 className="room-stage-title ellipsis">
              {room.playback.title || tr('Пока ничего не играет', 'Nothing playing yet')}
            </h2>
            <p className="room-stage-artist ellipsis">
              {room.playback.artist || (isHost ? tr('Запустите трек или Мою волну ниже', 'Start a track or My Wave below') : tr('Ожидаем трек от хоста…', 'Waiting for host playback…'))}
            </p>
            {room.nextTrack?.title && (
              <p className="room-stage-next ellipsis">
                <span>{tr('Дальше:', 'Up next:')}</span> {room.nextTrack.title}{room.nextTrack.artist ? ` — ${room.nextTrack.artist}` : ''}
              </p>
            )}
          </div>

          <div className="room-stage-controls">
            <div className="room-stage-actions">
              {(isHost || djMode === 'collaborative') ? (
                <>
                  <button
                    type="button"
                    className="room-transport-btn is-primary"
                    title={tr('Пауза / продолжить для комнаты', 'Toggle room playback')}
                    aria-label={tr('Пауза / продолжить для комнаты', 'Toggle room playback')}
                    onClick={() => (isHost ? controller.toggle() : void sendCommand('toggle'))}
                  >
                    {(isHost ? playerPlaying : room.playback.playing) ? <Pause size={17} weight="fill" /> : <Play size={17} weight="fill" />}
                  </button>
                  <button
                    type="button"
                    className="room-transport-btn"
                    title={tr('Следующий трек', 'Next track')}
                    onClick={() => (isHost ? void controller.nextTrack('skip', true) : void sendCommand('next'))}
                  >
                    <SkipForward size={16} weight="fill" />
                    <span>{tr('Скип', 'Skip')}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={`room-transport-btn ${skipVoted ? 'is-voted' : ''}`}
                  disabled={skipVoted}
                  onClick={() => void voteSkip()}
                  title={tr('Голосовать за пропуск трека', 'Vote to skip track')}
                >
                  <ThumbsUp size={15} weight={skipVoted ? 'fill' : 'regular'} />
                  <span>{tr('Голос за скип', 'Vote skip')} · {voters.length}/{skipThreshold}</span>
                </button>
              )}
            </div>

            <div className="room-reaction-row" role="group" aria-label={tr('Быстрые реакции', 'Reactions')}>
              {visibleReactions.map((emoji) => {
                const [ru, en] = REACTION_LABELS[emoji] ?? [emoji, emoji];
                return (
                  <button
                    key={emoji}
                    type="button"
                    className="room-react-btn"
                    title={tr(ru, en)}
                    aria-label={tr(ru, en)}
                    onClick={() => void sendReaction(emoji)}
                  >
                    <RoomReactionIcon emoji={emoji} size={20} />
                  </button>
                );
              })}
              <button
                type="button"
                className={`room-react-more ${showAllReactions ? 'is-open' : ''}`}
                aria-expanded={showAllReactions}
                title={showAllReactions ? tr('Меньше реакций', 'Fewer reactions') : tr('Все реакции', 'More reactions')}
                aria-label={showAllReactions ? tr('Меньше реакций', 'Fewer reactions') : tr('Все реакции', 'More reactions')}
                onClick={() => setShowAllReactions((v) => !v)}
              >
                <Plus size={14} />
              </button>
            </div>

            {freshReactions.length > 0 && (
              <div className="room-reaction-feed" aria-live="polite">
                {freshReactions.map((r) => (
                  <span key={r.id} className="room-reaction-pill">
                    <RoomReactionIcon emoji={r.emoji} size={14} />
                    <small>{r.from}</small>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="room-stage-rail">
          {isHost ? (
            <div className="room-rail-group">
              <span className="room-rail-label">{tr('Поток', 'Stream')}</span>
              <div className="room-wave-triggers">
                <button
                  type="button"
                  className={`room-rail-btn ${sharedWave ? 'active' : ''}`}
                  onClick={() => void toggleSharedWave()}
                  title={tr('Случайный микс из вашей волны и волн друзей', 'Blend random tracks from everyone’s waves')}
                >
                  <Sparkle size={15} weight={sharedWave ? 'fill' : 'regular'} /> {tr('Общая волна', 'Shared Wave')}
                </button>
                <button
                  type="button"
                  className={`room-rail-btn ${!sharedWave && waveContextType === 'wave' ? 'active' : ''}`}
                  onClick={() => { setSharedWave(false); void controller.startWave('own'); }}
                >
                  <Waveform size={15} /> {tr('Моя волна', 'My Wave')}
                </button>
                <button
                  type="button"
                  className={`room-rail-btn ${!sharedWave && waveContextType === 'online-radio' ? 'active' : ''}`}
                  onClick={() => { setSharedWave(false); void startOnlineRadio(); }}
                >
                  <Radio size={15} /> {tr('Онлайн-радио', 'Online radio')}
                </button>
                {yandexConnected && (
                  <button
                    type="button"
                    className={`room-rail-btn ${!sharedWave && waveContextType === 'yandex-wave' ? 'active' : ''}`}
                    onClick={() => { setSharedWave(false); void controller.startWave('yandex'); }}
                  >
                    <MusicNotes size={15} /> {tr('Яндекс Волна', 'Yandex Wave')}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="room-rail-group">
              <span className="room-rail-label">{tr('Пульт', 'Booth')}</span>
              <span className="room-rail-hint">
                {sharedWave
                  ? tr('Общая волна: волны всех участников смешиваются в эфире', 'Shared Wave active: everyone’s waves blend live')
                  : djMode === 'collaborative'
                    ? tr('Общий DJ: все управляют плеером', 'Collaborative DJ: everyone can pause or skip')
                    : djMode === 'round-robin'
                      ? tr('Очередь чередуется между участниками', 'Queue rotates fairly between members')
                      : tr('Предлагайте треки в очередь и голосуйте за скип', 'Add tracks to the queue and vote to skip')}
              </span>
            </div>
          )}

          <div className="room-rail-group">
            <span className="room-rail-label">{tr('Режим DJ', 'DJ mode')}</span>
            {isHost ? (
              <div className="room-dj-switch" role="group" aria-label={tr('Режим DJ', 'DJ mode')}>
                {([
                  ['host', tr('Только хост', 'Host')],
                  ['collaborative', tr('Общий DJ', 'Collab')],
                  ['round-robin', tr('По очереди', 'Turns')],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`room-seg-btn ${djMode === key ? 'active' : ''}`}
                    aria-pressed={djMode === key}
                    onClick={() => void setDjMode(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : (
              <span className="room-dj-readonly">
                {djMode === 'collaborative' ? tr('Общий DJ', 'Collaborative') : djMode === 'round-robin' ? tr('По очереди', 'Round-robin') : tr('Только хост', 'Host only')}
              </span>
            )}
          </div>
        </div>
      </section>

      <div className="room-workspace">
        <ListenRoomQueue
          queue={room.queue}
          upcoming={room.upcoming}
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

        <section className="room-chat-panel" aria-label={tr('Чат комнаты', 'Room chat')}>
          <header className="room-chat-head">
            <h3>{tr('Чат комнаты', 'Room chat')}</h3>
            <span className="room-count-pill">{messages.length}</span>
          </header>

          <div className="room-chat-feed">
            {messages.length === 0 ? (
              <p className="room-chat-empty">
                {tr(
                  'Напишите участникам — сообщения синхронизируются с полноэкранным плеером и Party Mode.',
                  'Send a message — synced across the room, fullscreen player, and Party Mode.',
                )}
              </p>
            ) : (
              messages.map((m) => {
                const mine = m.memberId === membership?.memberId;
                return (
                  <div key={m.id} className={`room-chat-msg ${mine ? 'is-mine' : ''}`}>
                    <div className="room-chat-msg-meta">
                      <strong>{m.from}</strong>
                      <time>{formatChatTime(m.at)}</time>
                    </div>
                    <p>{m.text}</p>
                  </div>
                );
              })
            )}
          </div>

          <div className="room-chat-quick">
            {quickReplies.map((q) => (
              <button
                key={q.label}
                type="button"
                className="room-quick-chip"
                disabled={busy}
                onClick={() => void sendChat(q.label)}
              >
                <RoomReactionIcon emoji={q.emoji} size={13} />
                <span>{q.label}</span>
              </button>
            ))}
          </div>

          <form className="room-chat-form" onSubmit={(e) => void submitChat(e)}>
            <input
              type="text"
              className="input"
              maxLength={240}
              placeholder={tr('Написать в комнату…', 'Message everyone…')}
              value={chatDraft}
              onChange={(e) => setChatDraft(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !chatDraft.trim()} aria-label={tr('Отправить', 'Send')}>
              <PaperPlaneRight size={15} weight="fill" />
            </button>
          </form>
        </section>
      </div>
    </section>
  );
}
