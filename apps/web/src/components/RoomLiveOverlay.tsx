import { useEffect, useRef, useState } from 'react';
import { ChatCircleDots, PaperPlaneRight, SkipForward, ThumbsUp, UsersThree, X } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { useRoomStore } from '../store/room.ts';
import { useOptionalListenRoom } from './ListenRoomProvider.tsx';
import { QUICK_ROOM_REACTIONS, REACTION_LABELS, RoomReactionIcon } from './RoomReactionIcon.tsx';

function formatDockTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function RoomLiveOverlay({ variant = 'full' }: { variant?: 'full' | 'party' }) {
  const { tr } = useT();
  const room = useRoomStore((s) => s.room);
  const membership = useRoomStore((s) => s.membership);
  const realtime = useRoomStore((s) => s.realtime);
  const ctx = useOptionalListenRoom();
  const [chatOpen, setChatOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const seenMessageIds = useRef(new Set<string>());
  const initializedCode = useRef<string | null>(null);

  const messages = (room?.messages ?? []).slice(-18);

  useEffect(() => {
    if (!room) {
      initializedCode.current = null;
      seenMessageIds.current.clear();
      setUnreadCount(0);
      return;
    }
    const all = room.messages ?? [];
    if (initializedCode.current !== room.code) {
      initializedCode.current = room.code;
      seenMessageIds.current = new Set(all.map((m) => m.id));
      setUnreadCount(0);
      return;
    }
    let added = 0;
    for (const m of all) {
      if (seenMessageIds.current.has(m.id)) continue;
      seenMessageIds.current.add(m.id);
      if (!chatOpen && m.memberId !== membership?.memberId) added++;
    }
    if (added > 0) setUnreadCount((c) => c + added);
  }, [chatOpen, membership?.memberId, room]);

  useEffect(() => {
    if (!chatOpen) return;
    setUnreadCount(0);
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatOpen, messages.length]);

  useEffect(() => {
    if (!chatOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        setChatOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [chatOpen]);

  if (!room || !ctx) return null;

  const isHost = ctx.isHost;
  const memberId = membership?.memberId ?? '';
  const djMode = room.djMode ?? 'host';
  const votes = room.skipVotes?.voters ?? [];
  const voted = !!memberId && votes.includes(memberId);
  const threshold = room.members.length <= 2 ? 1 : Math.ceil(room.members.length / 2);
  const freshReactions = (room.reactions ?? []).slice(-3);
  const latestMessage = messages[messages.length - 1];
  const dockReactions = QUICK_ROOM_REACTIONS.slice(0, 5);
  const quickReplies = [
    { emoji: '🔥', label: tr('Огонь', 'Fire') },
    { emoji: '🎧', label: tr('На повтор', 'Run it back') },
    { emoji: '👏', label: tr('В очередь', 'Queue up') },
    { emoji: '⚡', label: tr('Скип', 'Skip') },
  ];

  const sendQuickReply = async (text: string) => {
    if (sending) return;
    setSending(true);
    try {
      await ctx.sendChat(text);
    } finally {
      setSending(false);
    }
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = draft.trim();
    if (!clean || sending) return;
    setSending(true);
    setDraft('');
    try {
      await ctx.sendChat(clean);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={`room-live-overlay ${variant}`} aria-label={tr('Живая панель комнаты', 'Live room overlay')}>
      {!chatOpen && (freshReactions.length > 0 || latestMessage) && (
        <div className="room-dock-stream" aria-live="polite">
          {freshReactions.map((r) => (
            <span key={r.id} className="room-dock-chip">
              <RoomReactionIcon emoji={r.emoji} size={14} />
              <small>{r.from}</small>
            </span>
          ))}
          {latestMessage && (
            <button
              type="button"
              className="room-dock-whisper"
              onClick={() => setChatOpen(true)}
              title={tr('Открыть чат комнаты', 'Open room chat')}
            >
              <strong>{latestMessage.from}:</strong> <span>{latestMessage.text}</span>
            </button>
          )}
        </div>
      )}

      {chatOpen && (
        <div className="room-dock-chat" role="region" aria-label={tr('Мини-чат комнаты', 'Room mini-chat')}>
          <div className="room-dock-chat-head">
            <span><UsersThree size={14} weight="duotone" /> {tr('Чат', 'Chat')} · <strong>{room.code}</strong></span>
            <button type="button" className="icon-btn" onClick={() => setChatOpen(false)} aria-label={tr('Свернуть чат', 'Close chat')}>
              <X size={15} />
            </button>
          </div>
          <div className="room-dock-chat-list" ref={listRef}>
            {messages.length === 0 ? (
              <p className="caption muted" style={{ margin: '8px 0' }}>{tr('Пока нет сообщений — напишите первым!', 'No messages yet — say hi!')}</p>
            ) : (
              messages.map((m) => (
                <div key={m.id} className={`room-dock-chat-msg ${m.memberId === memberId ? 'mine' : ''}`}>
                  <div className="room-dock-chat-msg-head">
                    <strong>{m.from}</strong>
                    <time>{formatDockTime(m.at)}</time>
                  </div>
                  <p>{m.text}</p>
                </div>
              ))
            )}
          </div>
          <div className="room-dock-quick">
            {quickReplies.map((q) => (
              <button
                key={q.label}
                type="button"
                className="room-dock-quick-chip"
                disabled={sending}
                onClick={() => void sendQuickReply(q.label)}
              >
                <RoomReactionIcon emoji={q.emoji} size={12} />
                <span>{q.label}</span>
              </button>
            ))}
          </div>
          <form className="room-dock-chat-form" onSubmit={(e) => void handleSendChat(e)}>
            <input
              type="text"
              className="input"
              maxLength={240}
              placeholder={tr('Написать в комнату…', 'Message room…')}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={sending || !draft.trim()} aria-label={tr('Отправить', 'Send')}>
              <PaperPlaneRight size={15} weight="fill" />
            </button>
          </form>
        </div>
      )}

      <div className="room-dock">
        <a href="#/room" className="room-dock-id" title={tr('Перейти в комнату', 'Open room')}>
          <span className={`room-dock-dot ${realtime ? 'ws' : ''}`} aria-hidden="true" />
          <span className="room-dock-code">{room.code}</span>
          <span className="room-dock-count">· {room.members.length}</span>
        </a>

        <span className="room-dock-sep" aria-hidden="true" />

        <div className="room-dock-emojis" role="group" aria-label={tr('Быстрые реакции', 'Quick reactions')}>
          {dockReactions.map((emoji) => {
            const [ru, en] = REACTION_LABELS[emoji] ?? [emoji, emoji];
            return (
              <button key={emoji} type="button" title={tr(ru, en)} aria-label={tr(ru, en)} onClick={() => void ctx.sendReaction(emoji)}>
                <RoomReactionIcon emoji={emoji} size={18} />
              </button>
            );
          })}
        </div>

        <span className="room-dock-sep" aria-hidden="true" />

        {(isHost || djMode === 'collaborative') ? (
          <button
            type="button"
            className="room-dock-action"
            onClick={() => void ctx.sendCommand('next')}
            title={tr('Переключить следующий трек для всех', 'Skip track for everyone')}
          >
            <SkipForward size={14} weight="fill" />
            <span>{tr('Скип', 'Skip')}</span>
          </button>
        ) : (
          <button
            type="button"
            className={`room-dock-action ${voted ? 'voted' : ''}`}
            disabled={voted}
            onClick={() => void ctx.voteSkip()}
            title={tr('Проголосовать за пропуск трека', 'Vote to skip current track')}
          >
            <ThumbsUp size={14} weight={voted ? 'fill' : 'regular'} />
            <span>{tr('Скип', 'Skip')} {votes.length}/{threshold}</span>
          </button>
        )}

        <button
          type="button"
          className={`room-dock-action ${chatOpen ? 'active' : ''}`}
          onClick={() => setChatOpen((v) => !v)}
          aria-expanded={chatOpen}
          title={tr('Чат комнаты', 'Room chat')}
        >
          <ChatCircleDots size={15} weight={chatOpen ? 'fill' : 'regular'} />
          <span>{messages.length > 0 ? messages.length : tr('Чат', 'Chat')}</span>
          {!chatOpen && unreadCount > 0 && <span className="room-dock-unread">{unreadCount > 9 ? '9+' : unreadCount}</span>}
        </button>
      </div>
    </div>
  );
}
