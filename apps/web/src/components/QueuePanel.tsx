import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { DotsSixVertical, X, Trash, Sparkle, Headphones, Stop, CircleNotch } from '@phosphor-icons/react';
import { fmtTime, methodShort, tracksWord } from '../lib/format.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Cover, Equalizer } from './common.tsx';
import { togglePreview, usePreview } from '../lib/transition-preview.ts';
import { desktop } from '../lib/desktop.ts';
import { actionFor, comboLabel, comboOf, hotkeys } from '../lib/hotkeys.ts';
import { api, type ListeningReadiness } from '../lib/api.ts';
import { useT } from '../i18n/index.ts';

/** Plays the rendered blend from the current track into `to`; again stops it. */
function PreviewButton({ from, to, title }: { from: string; to: string; title: string }) {
  const { tr } = useT();
  const preview = usePreview(), key = `${from}>${to}`;
  const on = preview.playing === key, wait = preview.loading === key;
  return (
    <button className="icon-btn" aria-pressed={on} aria-label={on ? tr('Остановить прослушивание перехода', 'Stop transition preview') : tr(`Послушать переход в «${title}»`, `Preview transition to "${title}"`)} title={tr('Послушать переход', 'Preview transition')} onClick={() => void togglePreview(from, to)}>
      {wait ? <CircleNotch size={16} className="spin" /> : on ? <Stop size={16} weight="fill" /> : <Headphones size={16} />}
    </button>
  );
}

export function QueuePanel({ onClose, className = '' }: { onClose?: () => void; className?: string } = {}) {
  const { tr } = useT();
  // Only what the panel shows: position ticks must not re-render the whole queue.
  const p = useApp(useShallow((s) => ({
    queue: s.player.queue, index: s.player.index, status: s.player.status, context: s.player.context,
    nextPlan: s.player.nextPlan, transitionActive: !!s.player.transition?.active, waveLoading: s.player.waveLoading,
    continuation: s.player.continuation,
    canUndoQueue: s.player.canUndoQueue,
  })));
  const setOpen = useApp((s) => s.setQueueOpen);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const cur = p.queue[p.index];
  const curT = trackOf(cur?.trackId);
  const upcoming = p.queue.map((e, i) => ({ e, i })).filter(({ i }) => i > p.index);
  const playing = p.status === 'playing' || p.status === 'buffering';
  const wave = p.context?.type === 'wave' || p.context?.type === 'yandex-wave';
  const [readiness, setReadiness] = useState<ListeningReadiness[]>([]);
  const readinessIds = upcoming.slice(0, 40).map(({ e }) => e.trackId).join('\n');
  useEffect(() => {
    if (!desktop || !readinessIds) { setReadiness([]); return; }
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try { const r = await api.listeningReadiness(readinessIds.split('\n')); if (alive) setReadiness(r.tracks); }
      catch { if (alive) setReadiness([]); }
      if (alive) timer = setTimeout(() => void refresh(), 3000);
    };
    void refresh();
    return () => { alive = false; clearTimeout(timer); };
  }, [readinessIds]);

  // Rows outside the scrolled view are replaced by spacers, as in TrackList.
  const scrollRef = useRef<HTMLDivElement>(null), listRef = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<[number, number, number]>([0, 40, 64]);
  const [scrollTick, rerender] = useState(0);
  const raf = useRef(0);
  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    const ro = new ResizeObserver(() => rerender((x) => x + 1));
    ro.observe(box);
    return () => { ro.disconnect(); cancelAnimationFrame(raf.current); };
  }, []);
  useLayoutEffect(() => {
    const box = scrollRef.current, list = listRef.current;
    if (!box || !list) return;
    const row = (list.querySelector('.q-item') as HTMLElement | null)?.offsetHeight || range[2];
    const scrolled = box.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const start = Math.max(0, Math.floor(scrolled / row) - 10);
    const end = Math.min(upcoming.length, start + Math.ceil(box.clientHeight / row) + 20);
    if (start !== range[0] || end !== range[1] || row !== range[2]) setRange([start, end, row]);
  }, [upcoming.length, scrollTick]);
  const onScroll = () => { cancelAnimationFrame(raf.current); raf.current = requestAnimationFrame(() => rerender((x) => x + 1)); };
  const [a, b, rowH] = range;

  return (
    <aside className={`queue-panel ${className}`} aria-label={tr('Очередь', 'Queue')}>
      <div className="queue-head">
        <div><h2 className="section-title">{tr('Очередь', 'Queue')}</h2><p className="caption dim queue-subtitle">{upcoming.length ? tr(`${tracksWord(upcoming.length)} впереди`, `${tracksWord(upcoming.length)} up next`) : tr('Всё, что звучит дальше', 'Everything playing next')}</p></div>
        <div style={{ display: 'flex', gap: 4 }}>
          {desktop && p.canUndoQueue && <button className="btn btn-ghost btn-sm" onClick={() => controller.undoQueue()} title={tr('Вернуть последнее изменение очереди; история прослушиваний не меняется', 'Undo last queue edit; playback history stays unchanged')}>{tr('Отменить', 'Undo')}</button>}
          {upcoming.length > 0 && (
            <button className="btn btn-ghost btn-sm" onClick={() => controller.clearUpcoming()} aria-label={tr('Очистить очередь', 'Clear queue')}>
              <Trash size={16} /> {tr('Очистить', 'Clear')}
            </button>
          )}
          <button className="icon-btn" aria-label={tr('Закрыть очередь', 'Close queue')} onClick={() => (onClose ? onClose() : setOpen(false))}>
            <X size={20} />
          </button>
        </div>
      </div>
      <div className="queue-scroll" ref={scrollRef} onScroll={onScroll}>
        {curT ? (
          <>
            <div className="queue-label">{tr('Сейчас играет', 'Now playing')}</div>
            <div className="q-item current" aria-current="true">
              <span>
                <Equalizer playing={playing} />
              </span>
              <Cover url={curT.coverUrl} seed={curT.album || curT.id} size={40} />
              <div style={{ minWidth: 0 }}>
                <div className="t-title ellipsis" style={{ fontSize: 14 }}>
                  {curT.title}
                </div>
                <div className="caption muted ellipsis">{curT.artist}</div>
              </div>
            </div>
            {p.nextPlan && (
              <div className="mix-link" title={p.nextPlan.reasons.join('\n')}>
                <Sparkle size={12} weight="fill" /> {p.transitionActive ? tr('Сейчас: ', 'Now: ') : ''}
                <span><strong>{methodShort(p.nextPlan)}</strong><span className="mix-link-cue">{tr(`Вход следующего с ${fmtTime(p.nextPlan.bEntry)} · ${p.nextPlan.vocalA || p.nextPlan.vocalB || p.nextPlan.voiceEcho ? 'отдельный вокал' : 'исходный звук'}`, `Next entry at ${fmtTime(p.nextPlan.bEntry)} · ${p.nextPlan.vocalA || p.nextPlan.vocalB || p.nextPlan.voiceEcho ? 'isolated vocals' : 'full mix'}`)}</span></span>
              </div>
            )}
          </>
        ) : (
          <div className="queue-empty"><Sparkle size={28} aria-hidden="true" /><h3>{tr('Здесь будет продолжение', 'Your queue starts here')}</h3><p>{tr('Включите альбом или добавьте треки из поиска.', 'Play an album or add tracks from search.')}</p><a className="btn btn-secondary btn-sm" href="#/search" onClick={() => (onClose ? onClose() : setOpen(false))}>{tr('Найти музыку', 'Find music')}</a></div>
        )}
        {upcoming.length > 0 && <div className="queue-label">{wave ? tr('Дальше в «Моей волне»', 'Up next in My Wave') : `${tr('Далее', 'Up next')} · ${p.context?.label ?? tr('очередь', 'queue')}`}</div>}
        <div ref={listRef}>
        <div style={{ height: a * rowH }} />
        {upcoming.slice(a, b).map(({ e, i }) => {
          const t = trackOf(e.trackId);
          if (!t) return null;
          const ready = readiness.find(r => r.trackId === e.trackId);
          return (
            <div
              key={e.entryId}
              className={`q-item ${drag === i ? 'dragging' : ''} ${over === i ? 'drag-over' : ''}`}
              draggable
              onDragStart={(ev) => {
                setDrag(i);
                ev.dataTransfer.effectAllowed = 'move';
                ev.dataTransfer.setData('text/plain', String(i));
              }}
              onDragOver={(ev) => {
                ev.preventDefault();
                setOver(i);
              }}
              onDragLeave={() => setOver(null)}
              onDrop={(ev) => {
                ev.preventDefault();
                if (drag !== null) controller.move(drag, i);
                setDrag(null);
                setOver(null);
              }}
              onDragEnd={() => {
                setDrag(null);
                setOver(null);
              }}
              onDoubleClick={() => controller.jumpTo(i)}
              onKeyDown={(ev) => {
                const combo = comboOf(ev.nativeEvent), action = combo && actionFor(combo);
                if (action === 'queueUp' && i > p.index + 1) {
                  ev.preventDefault();
                  controller.move(i, i - 1);
                } else if (action === 'queueDown' && i < p.queue.length - 1) {
                  ev.preventDefault();
                  controller.move(i, i + 1);
                }
              }}
            >
              <span className="grip" aria-hidden="true">
                <DotsSixVertical size={16} weight="bold" />
              </span>
              <Cover url={t.coverUrl} seed={t.album || t.id} size={40} />
              <button style={{ minWidth: 0, textAlign: 'left' }} onClick={() => controller.jumpTo(i)} aria-label={`${tr('Играть', 'Play')}: ${t.title}. ${comboLabel(hotkeys().queueUp)} & ${comboLabel(hotkeys().queueDown)} ${tr('меняют порядок', 'reorder')}`}>
                <div className="t-title ellipsis" style={{ fontSize: 14 }}>
                  {t.title}
                </div>
                <div className="caption muted ellipsis">
                  {t.artist}
                </div>
                {desktop && ready && <div className={`caption queue-readiness ${ready.state}`} title={ready.message}>{ready.state === 'ready' ? tr('Готов', 'Ready') : ready.state === 'unavailable' ? tr('Недоступен', 'Unavailable') : ready.message}</div>}
              </button>
              <span className="q-actions">
                {desktop && ready?.state === 'loading' && ['Нужно загрузить', 'Загрузка приостановлена', 'Ожидает подключения'].includes(ready.message) && <button className="btn btn-ghost btn-sm" onClick={() => void (ready.jobId ? api.downloadAction(ready.jobId, 'resume') : api.download({ trackId: t.id })).catch(e => useApp.getState().toast((e as Error).message, 'error'))}>{ready.jobId ? tr('Продолжить', 'Resume') : tr('Скачать', 'Download')}</button>}
                {desktop && ready?.state === 'unavailable' && ready.jobId && <button className="btn btn-ghost btn-sm" onClick={() => void api.downloadAction(ready.jobId!, 'retry').catch(e => useApp.getState().toast((e as Error).message, 'error'))}>{tr('Повторить', 'Retry')}</button>}
                {curT && t.mixingAllowed !== false && curT.mixingAllowed !== false && <PreviewButton from={curT.id} to={t.id} title={t.title} />}
                <button className="icon-btn" aria-label={`${tr('Убрать из очереди', 'Remove from queue')}: ${t.title}`} onClick={() => controller.removeAt(i)}>
                  <X size={16} />
                </button>
              </span>
            </div>
          );
        })}
        <div style={{ height: Math.max(0, upcoming.length - b) * rowH }} />
        </div>
        {wave && p.waveLoading && <p className="caption dim" style={{ padding: 8 }}>{tr('Подбираю следующие треки…', 'Picking next tracks…')}</p>}
        {p.continuation && <><div className="queue-label">{tr('Далее', 'Up next')} · {p.continuation}</div><p className="caption dim" style={{ padding: 8 }}>{tr('Очередь заканчивается — подбираю похожую музыку, она начнётся без паузы.', 'Queue is ending — picking similar music to continue seamlessly.')}</p></>}
      </div>
    </aside>
  );
}
