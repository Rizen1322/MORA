import { useEffect, useState, type CSSProperties } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Play, Pause, Waveform, SkipForward, HeartBreak, Heart, ArrowUpRight, SlidersHorizontal, MusicNotes, Sparkle, Lightning } from '@phosphor-icons/react';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Cover, Swap } from '../components/common.tsx';
import { YandexWaveTuning } from '../components/YandexWaveTuning.tsx';
import { RadioTuning } from '../components/RadioTuning.tsx';
import { startRadio, useRadio } from '../lib/radio.ts';
import { react } from '../components/TrackList.tsx';
import { methodShort, tracksWord } from '../lib/format.ts';
import { useT } from '../i18n/index.ts';
import './Wave.css';

const MOODS = [
  { id: 'calm', label: 'Спокойнее', enLabel: 'Calmer', caption: 'Выдохнуть и замедлиться', enCaption: 'Unwind and slow down' },
  { id: 'normal', label: 'В моём ритме', enLabel: 'In my rhythm', caption: 'Знакомый ритм вашего дня', enCaption: 'The familiar pace of your day' },
  { id: 'energetic', label: 'Бодрее', enLabel: 'Energetic', caption: 'Добавить движения', enCaption: 'Pick up the energy' },
] as const;
const SIGNAL_BARS = [9, 14, 11, 24, 41, 28, 54, 46, 22, 38, 63, 81, 57, 91, 67, 45, 98, 76, 52, 33, 54, 39, 67, 44, 29, 34, 20, 27, 16, 11, 7];
const DIVERSITY = [
  { id: 'familiar', label: 'Любимое', enLabel: 'Familiar' },
  { id: 'balanced', label: 'Вперемешку', enLabel: 'Balanced' },
  { id: 'discover', label: 'Открытия', enLabel: 'Discover' },
] as const;

export function WavePage() {
  const { t: tx, tr, language } = useT();
  const isEn = language === 'en';
  const radio = useRadio();
  const p = useApp(useShallow((s) => ({
    context: s.player.context, error: s.player.error, index: s.player.index, nextPlan: s.player.nextPlan, queue: s.player.queue,
    status: s.player.status, waveLoading: s.player.waveLoading, waveRefillError: s.player.waveRefillError,
  })));
  const settings = useApp((s) => s.settings);
  const save = useApp((s) => s.saveSettings);
  const providers = useApp((s) => s.providers);
  const count = useApp((s) => s.order.length);
  const tracks = useApp((s) => s.tracks);
  const [source, setSource] = useState<'own' | 'yandex' | 'online'>(p.context?.type === 'online-radio' ? 'online' : p.context?.type === 'yandex-wave' ? 'yandex' : 'own');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (p.context?.type === 'online-radio') setSource('online');
    else if (p.context?.type === 'wave' || p.context?.type === 'yandex-wave') setSource(p.context.type === 'yandex-wave' ? 'yandex' : 'own');
  }, [p.context?.type]);
  const yandexConnected = providers.some((x) => x.id === 'yandex' && (x.status === 'connected' || x.hasSecret && x.status === 'error'));
  const activeSource = p.context?.type === 'online-radio' ? 'online' : p.context?.type === 'yandex-wave' ? 'yandex' : p.context?.type === 'wave' ? 'own' : null;
  const waveOn = activeSource !== null;
  const selectedActive = waveOn && activeSource === source;
  const playing = selectedActive && (p.status === 'playing' || p.status === 'buffering');
  const cur = waveOn ? trackOf(p.queue[p.index]?.trackId) : undefined;
  const upcoming = waveOn ? p.queue.slice(p.index + 1, p.index + 6) : [];
  const upcomingCount = waveOn ? Math.max(0, p.queue.length - p.index - 1) : 0;
  const likes = [...tracks.values()].filter((t) => t.reaction > 0).length;
  const mood = settings?.wave.mood ?? 'normal';
  const diversity = settings?.wave.diversity ?? 'balanced';
  const mode = settings?.wave.mode ?? 'normal';
  const moodIndex = Math.max(0, MOODS.findIndex((m) => m.id === mood));
  const unavailable = source === 'own' ? !count : source === 'yandex' ? !yandexConnected : false;
  const update = async (patch: Partial<NonNullable<typeof settings>['wave']>) => {
    setSaving(true);
    try { await save({ wave: { mood, diversity, mode, ...patch } }); }
    finally { setSaving(false); }
  };

  return (
    <div className="main-inner wave-studio">
      <header className="ws-header">
        <a href="#/library" className="ws-library">{tx('nav.library')} <ArrowUpRight size={16} /></a>
      </header>
      <section className="ws-stage" aria-labelledby="wave-heading">
        <div className="ws-stage-copy">
          <h1 id="wave-heading">{tx('nav.wave')}</h1>
          <p className="ws-intro">{tr('Выберите источник и настройте, что будет играть дальше.', 'Choose a source and tune what plays next.')}</p>
          <div className="ws-source" role="group" aria-label={tr('Источник музыки', 'Music source')}>
            <button aria-pressed={source === 'own'} onClick={() => setSource('own')}><MusicNotes size={16} /> {tr('Моя коллекция', 'My library')}</button>
            <button aria-pressed={source === 'online'} onClick={() => setSource('online')}><Waveform size={16}/> {tr('Онлайн-радио', 'Online radio')}</button>
            <button aria-pressed={source === 'yandex'} disabled={!yandexConnected} title={!yandexConnected ? tr('Подключите Яндекс Музыку в настройках', 'Connect Yandex Music in Sources') : undefined} onClick={() => setSource('yandex')}>{tr('Яндекс Музыка', 'Yandex Music')} <ArrowUpRight size={14} /></button>
          </div>
          <div className="ws-launch-row">
            <button className="ws-launch" disabled={!selectedActive && (p.waveLoading || radio.loading || unavailable)} onClick={() => selectedActive ? controller.toggle() : source === 'online' ? void startRadio() : void controller.startWave(source)}>
              {playing ? <Pause size={22} weight="fill" /> : <Play size={22} weight="fill" />}
              {selectedActive ? playing ? tr('Пауза', 'Pause') : tr('Продолжить', 'Resume') : p.waveLoading || radio.loading ? tr('Подбираю музыку…', 'Picking music…') : source === 'online' ? tr('Включить радио', 'Start radio') : tr('Поймать волну', 'Start My Wave')}
            </button>
            {selectedActive && <button className="ws-skip" aria-label={tr('Другой трек', 'Skip track')} onClick={() => void controller.nextTrack()}><SkipForward size={22} weight="fill" /></button>}
          </div>
          {unavailable && !selectedActive && <p className="ws-help">{source === 'own' ? <>{tr('Добавьте музыку в ', 'Add music to ')}<a href="#/library">{tr('медиатеку', 'your library')}</a>{tr(', чтобы начать.', ' to start.')}</> : <>{tr('Подключите Яндекс Музыку в ', 'Connect Yandex Music in ')}<a href="#/sources">{tr('источниках', 'Sources')}</a>.</>}</p>}
          {p.error && <p className="ws-error" role="alert">{p.error}</p>}
        </div>
        <div className="ws-signal-panel" data-playing={playing}>
          <div className="ws-signal" aria-hidden="true">
            {SIGNAL_BARS.map((height, index) => <i key={index} style={{ '--signal-height': `${height}%`, '--signal-delay': `${index * -93}ms` } as CSSProperties} />)}
          </div>
          <p className="ws-station-status" role="status"><i aria-hidden="true" />{p.waveLoading || radio.loading
            ? tr('Подбираю музыку…', 'Picking music…')
            : p.status === 'buffering' && selectedActive
              ? tr('Загружаю трек…', 'Loading track…')
              : playing
                ? tr('В эфире', 'On air')
                : selectedActive && p.status === 'paused'
                  ? tr('На паузе', 'Paused')
                  : tr('В ожидании запуска', 'Ready to start')}</p>
        </div>
      </section>
      <div className="ws-dashboard">
        <section className="ws-tuning" aria-labelledby="wave-tuning">
          <div className="ws-section-heading"><h2 id="wave-tuning"><SlidersHorizontal size={19} /> {tr('Настроить звучание', 'Tune the stream')}</h2><span aria-live="polite">{saving ? tr('Сохраняю…', 'Saving…') : tr('Для следующих треков', 'Applies to next tracks')}</span></div>
          {source === 'online' ? <RadioTuning /> : source === 'yandex' ? <YandexWaveTuning /> : <div className="ws-tuning-grid">
            <fieldset className="ws-control" disabled={!settings || saving}>
              <legend>{tr('Энергия', 'Energy')}</legend>
              <div className="ws-segments ws-moods">{MOODS.map((m, i) => <button key={m.id} aria-pressed={mood === m.id} onClick={() => void update({ mood: m.id })}><span className={`ws-energy-bars bars-${i}`} aria-hidden="true"><i /><i /><i /></span>{isEn ? m.enLabel : m.label}</button>)}</div>
              <p>{isEn ? MOODS[moodIndex].enCaption : MOODS[moodIndex].caption}</p>
            </fieldset>
            <fieldset className="ws-control" disabled={!settings || saving}>
              <legend>{tr('Характер', 'Character')}</legend>
              <div className="ws-segments">{DIVERSITY.map((d) => <button key={d.id} aria-pressed={diversity === d.id} onClick={() => void update({ diversity: d.id })}>{isEn ? d.enLabel : d.label}</button>)}</div>
              <p>{diversity === 'discover' ? tr('Больше музыки, которую вы ещё не слышали', 'More music you have not heard yet') : diversity === 'familiar' ? tr('Ближе к тому, что уже нравится', 'Closer to what you already love') : tr('Знакомые треки и новые находки', 'Familiar tracks mixed with new discoveries')}</p>
            </fieldset>
            <fieldset className="ws-control ws-mix-control" disabled={!settings || saving}>
              <legend>{tr('Подбор для сведения', 'Mix-friendly')}</legend>
              <button className="ws-mix-toggle" role="switch" aria-checked={mode === 'mix'} onClick={() => void update({ mode: mode === 'mix' ? 'normal' : 'mix' })}><span><Lightning size={19} weight={mode === 'mix' ? 'fill' : 'regular'} /> {tr('Для микса', 'For AutoMix')}</span><span className="ws-toggle-track"><i /></span></button>
              <p>{mode === 'mix' ? tr('Больше совместимых по ритму треков', 'Prioritize tempo- and beat-compatible tracks') : tr('Подбор прежде всего по вашему вкусу', 'Prioritize your listening taste')}</p>
            </fieldset>
          </div>}
        </section>
        <div className="ws-bottom-grid">
          <section className="ws-now" aria-labelledby="wave-now">
            <div className="ws-section-heading"><h2 id="wave-now">{tr('Текущий трек', 'Current track')}</h2><Waveform size={19} className="ws-muted" /></div>
            {cur ? <>
              <div className="ws-now-track">
                <Swap k={cur.id}><Cover url={cur.coverUrl} seed={cur.album || cur.id} size={88} /></Swap>
                <div className="ws-track-copy"><Swap k={cur.id}><h3>{cur.title}</h3><p>{cur.artist}</p></Swap><span className="ws-current-source">{activeSource === 'online' ? tr('Онлайн-радио', 'Online radio') : activeSource === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music') : tr('Моя коллекция', 'My library')}</span></div>
                <div className="ws-reactions"><button className={`icon-btn ${cur.reaction > 0 ? 'liked' : ''}`} aria-pressed={cur.reaction > 0} aria-label={tr('Нравится', 'Like')} onClick={() => void react(cur, cur.reaction > 0 ? 0 : 1)}><Heart size={23} weight={cur.reaction > 0 ? 'fill' : 'regular'} /></button><button className="icon-btn" aria-label={tr('Не нравится, убрать из волны', 'Dislike and remove from wave')} onClick={() => void react(cur, -1)}><HeartBreak size={22} /></button></div>
              </div>
              {p.nextPlan && <div className="ws-transition"><span /> {tr('Следующий переход', 'Next transition')}: {methodShort(p.nextPlan)}</div>}
            </> : <div className="ws-idle"><div className="ws-idle-mark"><Waveform size={32} /></div><h3>{tr('Пока ничего не играет', 'No track is playing')}</h3><p>{isEn ? <>Like what moves you.<br />My Wave adapts to your taste.</> : <>Лайкайте то, что цепляет.<br />Волна подстроится под ваш вкус.</>}</p><span>{likes > 0 ? tr(`${tracksWord(likes)} в любимом`, `${tracksWord(likes)} liked`) : tr('Первый лайк — начало знакомства', 'Your first like starts personalization')}</span></div>}
            <details className="ws-about"><summary>{tr('Как волна узнаёт мой вкус?', 'How does My Wave learn my taste?')}</summary><p>{tr('Учитываем лайки, дослушивания и пропуски. «Не нравится» исключает трек из подборки. Ваша коллекция использует рекомендации приложения; источник «Яндекс Музыка» — рекомендации вашего аккаунта.', 'Likes, completions, and skips shape what plays next. Disliking removes a track from rotation. My library uses local recommendations; Yandex Music uses your account feed.')}</p></details>
          </section>
          <section className="ws-next" aria-labelledby="wave-next">
            <div className="ws-section-heading"><h2 id="wave-next">{tr('На подходе', 'Up next')}</h2><span aria-live="polite">{p.waveLoading ? tr('Готовим продолжение…', 'Preparing next tracks…') : upcomingCount > 0 ? tracksWord(upcomingCount) : null}</span></div>
            {p.waveRefillError && <p className="ws-help" role="status">{p.waveRefillError}</p>}
            {upcoming.length > 0 ? <div className="ws-queue">{upcoming.map((entry, index) => {
              const t = trackOf(entry.trackId);
              if (!t) return null;
              return <button key={entry.entryId} onClick={() => controller.jumpTo(p.index + 1 + index)} aria-label={`${tr('Слушать', 'Play')} ${t.title}, ${t.artist}`}><span className="ws-queue-number">{String(index + 1).padStart(2, '0')}</span><Cover url={t.coverUrl} seed={t.album || t.id} size={44} /><span className="ws-queue-copy"><strong>{t.title}</strong><span>{t.artist}</span></span><Play size={17} weight="fill" className="ws-queue-play" /></button>;
            })}</div> : <div className="ws-queue-empty"><Sparkle size={27} weight="duotone" /><p>{tr('Запустите волну, чтобы увидеть следующие треки.', 'Start My Wave to see upcoming tracks.')}</p></div>}
            {upcomingCount > upcoming.length && <button className="btn btn-ghost" onClick={() => useApp.getState().setQueueOpen(true)}>{tr('Вся очередь', 'Full queue')} <ArrowUpRight size={15} /></button>}
          </section>
        </div>
      </div>
    </div>
  );
}
