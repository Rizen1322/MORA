import { useEffect, useRef, useState } from 'react';
import { ChatCircleDots, PaperPlaneRight, SkipForward, ThumbsUp, UsersThree, X } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { useRoomStore } from '../store/room.ts';
import { useOptionalListenRoom } from './ListenRoomProvider.tsx';

const QUICK_REACTIONS = ['🔥', '❤️', '👏', '🤯', '🎧', '⚡'] as const;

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
  const freshReactions = (room.reactions ?? []).slice(-4);
  const latestMessage = messages[messages.length - 1];
  const quickReplies = [
    tr('Огонь 🔥', 'Fire 🔥'),
    tr('На повтор 🔁', 'Run it back 🔁'),
    tr('В очередь!', 'Queue up!'),
    tr('Скип 😅', 'Skip 😅'),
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
        <div className="room-live-stream" aria-live="polite">
          {freshReactions.map((r) => (
            <span key={r.id} className="room-live-chip">
              {r.emoji} <small>{r.from}</small>
            </span>
          ))}
          {latestMessage && (
            <button
              type="button"
              className="room-live-chat-peek"
              onClick={() => setChatOpen(true)}
              title={tr('Открыть чат комнаты', 'Open room chat')}
            >
              <strong>{latestMessage.from}:</strong> <span>{latestMessage.text}</span>
            </button>
          )}
        </div>
      )}

      {chatOpen && (
        <div className="room-live-chat-drawer" role="region" aria-label={tr('Мини-чат комнаты', 'Room mini-chat')}>
          <div className="room-live-chat-head">
            <span><UsersThree size={14} /> {tr('Чат комнаты', 'Room chat')} · {room.code}</span>
            <button type="button" className="icon-btn" onClick={() => setChatOpen(false)} aria-label={tr('Свернуть чат', 'Close chat')}>
              <X size={15} />
            </button>
          </div>
          <div className="room-live-chat-list" ref={listRef}>
            {messages.length === 0 ? (
              <p className="caption muted" style={{ margin: '8px 0' }}>{tr('Пока нет сообщений — напишите первым!', 'No messages yet — say hi!')}</p>
            ) : (
              messages.map((m) => (
                <div key={m.id} className={`room-live-chat-msg ${m.memberId === memberId ? 'mine' : ''}`}>
                  <strong>{m.from}</strong>
                  <span>{m.text}</span>
                </div>
              ))
            )}
          </div>
          <div className="room-live-quick-replies">
            {quickReplies.map((text) => (
              <button key={text} type="button" className="room-live-quick-chip" disabled={sending} onClick={() => void sendQuickReply(text)}>
                {text}
              </button>
            ))}
          </div>
          <form className="room-live-chat-form" onSubmit={(e) => void handleSendChat(e)}>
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

      <div className="room-live-bar">
        <a href="#/room" className="room-live-badge" title={tr('Перейти в комнату', 'Open room')}>
          <i className={realtime ? 'ws' : ''} />
          <span>{room.code}</span>
          <small>· {room.members.length}</small>
        </a>

        <div className="room-live-emojis" role="group" aria-label={tr('Быстрые реакции', 'Quick reactions')}>
          {QUICK_REACTIONS.map((emoji) => (
            <button key={emoji} type="button" onClick={() => void ctx.sendReaction(emoji)}>
              {emoji}
            </button>
          ))}
        </div>

        {(isHost || djMode === 'collaborative') ? (
          <button
            type="button"
            className="room-live-btn"
            onClick={() => void ctx.sendCommand('next')}
            title={tr('Переключить следующий трек для всех', 'Skip track for everyone')}
          >
            <SkipForward size={15} weight="fill" />
            <span>{tr('Скип', 'Skip')}</span>
          </button>
        ) : (
          <button
            type="button"
            className={`room-live-btn ${voted ? 'voted' : ''}`}
            disabled={voted}
            onClick={() => void ctx.voteSkip()}
            title={tr('Проголосовать за пропуск трека', 'Vote to skip current track')}
          >
            <ThumbsUp size={15} weight={voted ? 'fill' : 'regular'} />
            <span>{tr('Скип', 'Skip')} {votes.length}/{threshold}</span>
          </button>
        )}

        <button
          type="button"
          className={`room-live-btn ${chatOpen ? 'active' : ''}`}
          onClick={() => setChatOpen((v) => !v)}
          aria-expanded={chatOpen}
          title={tr('Чат комнаты', 'Room chat')}
        >
          <ChatCircleDots size={15} />
          <span>{messages.length > 0 ? messages.length : tr('Чат', 'Chat')}</span>
          {!chatOpen && unreadCount > 0 && <span className="room-live-unread">{unreadCount > 9 ? '9+' : unreadCount}</span>}
        </button>
      </div>
    </div>
  );
}
