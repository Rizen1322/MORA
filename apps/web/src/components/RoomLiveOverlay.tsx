import { useState } from 'react';
import { ChatCircleDots, PaperPlaneRight, SkipForward, ThumbsUp, UsersThree, X } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { useRoomStore } from '../store/room.ts';
import { useOptionalListenRoom } from './ListenRoomProvider.tsx';

const QUICK_REACTIONS = ['🔥', '❤️', '👏', '🤯', '🎧'] as const;

export function RoomLiveOverlay({ variant = 'full' }: { variant?: 'full' | 'party' }) {
  const { tr } = useT();
  const room = useRoomStore((s) => s.room);
  const membership = useRoomStore((s) => s.membership);
  const realtime = useRoomStore((s) => s.realtime);
  const ctx = useOptionalListenRoom();
  const [chatOpen, setChatOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  if (!room || !ctx) return null;

  const isHost = ctx.isHost;
  const memberId = membership?.memberId ?? '';
  const djMode = room.djMode ?? 'host';
  const votes = room.skipVotes?.voters ?? [];
  const voted = !!memberId && votes.includes(memberId);
  const threshold = room.members.length <= 2 ? 1 : Math.ceil(room.members.length / 2);
  const freshReactions = (room.reactions ?? []).slice(-4);
  const messages = (room.messages ?? []).slice(-18);
  const latestMessage = messages[messages.length - 1];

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
      {(freshReactions.length > 0 || (!chatOpen && latestMessage)) && (
        <div className="room-live-stream" aria-live="polite">
          {freshReactions.map((r) => (
            <span key={r.id} className="room-live-chip">
              {r.emoji} <small>{r.from}</small>
            </span>
          ))}
          {!chatOpen && latestMessage && (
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
          <div className="room-live-chat-list">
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
        </button>
      </div>
    </div>
  );
}
