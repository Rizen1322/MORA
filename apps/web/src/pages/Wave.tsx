import { cloneElement, useMemo, useState, type HTMLAttributes, type ReactElement } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Play, Pause, Waveform, SkipForward, HeartBreak, Heart, ArrowUpRight, SlidersHorizontal, MusicNotes, Lightning, SpotifyLogo } from '@phosphor-icons/react';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Cover, Swap } from '../components/common.tsx';
import { CustomLayoutBlock } from '../components/CustomLayoutBlock.tsx';
import { DEFAULT_PLAYER_CUSTOM, usePlayerCustom, type WaveBlockId } from '../lib/player-custom.ts';
import { blockFrameStyle, resolveBlockGrid } from '../lib/responsive-layout.ts';
import { ListeningSpotlight } from '../components/ListeningSpotlight.tsx';
import { TrackArtists } from '../components/TrackArtists.tsx';
import { trackDetailsHref } from '../lib/router.ts';
import { ListeningArtwork } from '../components/ListeningArtwork.tsx';
import { YandexWaveTuning } from '../components/YandexWaveTuning.tsx';
import { RadioTuning } from '../components/RadioTuning.tsx';
import { startRadio, useRadio } from '../lib/radio.ts';
import { WaveFocus } from '../components/WaveFocus.tsx';
import { useWaveSource, yandexWaveAvailable, type MoraWaveSource, type WaveSource } from '../lib/wave-source.ts';
import { desktop } from '../lib/desktop.ts';
import { useSpotifyConnected } from '../lib/spotify-connection.ts';
import { SpotifyWave } from '../components/SpotifyDiscovery.tsx';
import { react } from '../components/TrackList.tsx';
import { fmtTime, methodShort, tracksWord } from '../lib/format.ts';
import { useT } from '../i18n/index.ts';
import './Wave.css';

const MOODS = [
  { id: 'calm', label: 'Спокойнее', enLabel: 'Calmer', caption: 'Выдохнуть и замедлиться', enCaption: 'Unwind and slow down' },
  { id: 'normal', label: 'В моём ритме', enLabel: 'In my rhythm', caption: 'Знакомый ритм вашего дня', enCaption: 'The familiar pace of your day' },
  { id: 'energetic', label: 'Бодрее', enLabel: 'Energetic', caption: 'Добавить движения', enCaption: 'Pick up the energy' },
] as const;
const DIVERSITY = [
  { id: 'familiar', label: 'Любимое', enLabel: 'Familiar' },
  { id: 'balanced', label: 'Вперемешку', enLabel: 'Balanced' },
  { id: 'discover', label: 'Открытия', enLabel: 'Discover' },
] as const;

function WaveTrackProgress() {
  const { position, duration } = useApp(useShallow(({ player }) => ({ position: player.position, duration: player.duration })));
  const progress = duration > 0 ? Math.max(0, Math.min(1, position / duration)) : 0;
  return <div className="ws-track-progress">
    <i aria-hidden="true"><span style={{ width: `${progress * 100}%` }} /></i>
    <div><span>{fmtTime(position)}</span><span>{fmtTime(duration)}</span></div>
  </div>;
}

export function WavePage() {
  const [source, setSource] = useWaveSource();
  const { t } = useT();
  return source === 'spotify'
    ? <div className="main-inner wave-studio"><header className="ws-header"><h1>{t('nav.wave')}</h1></header>
      <ListeningSpotlight as="section" className="ws-console"><WaveSources source={source} setSource={setSource} /><SpotifyWave /></ListeningSpotlight></div>
    : <MoraWavePage source={source} setSource={setSource} />;
}

function WaveSources({ source, setSource }: { source: WaveSource; setSource: (source: WaveSource) => void }) {
  const { tr } = useT();
  const yandex = useApp(yandexWaveAvailable);
  const spotify = useSpotifyConnected();
  return <div className="ws-source" role="group" aria-label={tr('Источник музыки', 'Music source')}>
    <button aria-pressed={source === 'own'} onClick={() => setSource('own')}><MusicNotes size={16} /> {tr('Моя коллекция', 'My library')}</button>
    <button aria-pressed={source === 'online'} onClick={() => setSource('online')}><Waveform size={16} /> {tr('Онлайн-радио', 'Online radio')}</button>
    {(!desktop || yandex) && <button aria-pressed={source === 'yandex'} disabled={!yandex} title={!yandex ? tr('Подключите Яндекс Музыку в источниках', 'Connect Yandex Music in Sources') : undefined} onClick={() => setSource('yandex')}>{tr('Яндекс Музыка', 'Yandex Music')} <ArrowUpRight size={14} /></button>}
    {spotify && <button aria-pressed={source === 'spotify'} onClick={() => setSource('spotify')}><SpotifyLogo size={16} /> Spotify</button>}
  </div>;
}

function MoraWavePage({ source, setSource }: { source: MoraWaveSource; setSource: (source: WaveSource) => void }) {
  const { t: tx, tr, language } = useT();
  const { wave, blocks, frames } = usePlayerCustom();
  const isEn = language === 'en';
  const radio = useRadio();
  const p = useApp(useShallow((s) => ({
    context: s.player.context, error: s.player.error, index: s.player.index, nextPlan: s.player.nextPlan, queue: s.player.queue,
    status: s.player.status, waveLoading: s.player.waveLoading, waveLoadingSource: s.player.waveLoadingSource, waveRefillError: s.player.waveRefillError,
  })));
  const settings = useApp((s) => s.settings);
  const save = useApp((s) => s.saveSettings);
  const yandexConnected = useApp(yandexWaveAvailable);
  const order = useApp((s) => s.order);
  const count = order.length;
  const tracks = useApp((s) => s.tracks);
  const canResume = useApp(s => !!s.player.resumableWaveSources?.includes(source));
  const [saving, setSaving] = useState(false);
  const unavailableYandexWave = !!desktop && !yandexConnected && p.context?.type === 'yandex-wave';
  const activeSource = p.context?.type === 'online-radio' ? 'online' : p.context?.type === 'yandex-wave' && !unavailableYandexWave ? 'yandex' : p.context?.type === 'wave' ? 'own' : null;
  const waveOn = activeSource !== null;
  const selectedActive = waveOn && activeSource === source;
  const playing = selectedActive && (p.status === 'playing' || p.status === 'buffering');
  const cur = waveOn ? trackOf(p.queue[p.index]?.trackId) : undefined;
  const upcoming = waveOn ? p.queue.slice(p.index + 1, p.index + 6) : [];
  const upcomingCount = waveOn ? Math.max(0, p.queue.length - p.index - 1) : 0;
  const librarySample = useMemo(() => order.slice(0, 3).flatMap(id => {
    const track = tracks.get(id);
    return track ? [track] : [];
  }), [order, tracks]);
  const mood = settings?.wave.mood ?? 'normal';
  const diversity = settings?.wave.diversity ?? 'balanced';
  const mode = settings?.wave.mode ?? 'normal';
  const moodIndex = Math.max(0, MOODS.findIndex((m) => m.id === mood));
  const unavailable = source === 'own' ? !count : source === 'yandex' ? !yandexConnected : false;
  const loadingSelected = source === 'online'
    ? (p.waveLoading && (!p.waveLoadingSource || p.waveLoadingSource === 'online')) || (!controller.autonomousRadio && radio.loading)
    : p.waveLoading && (!p.waveLoadingSource || p.waveLoadingSource === source);
  const update = async (patch: Partial<NonNullable<typeof settings>['wave']>) => {
    setSaving(true);
    try {
      await save({ wave: { mood, diversity, mode, ...patch } });
      if (activeSource === 'own') await controller.startWave('own');
      else if (activeSource === 'online') await startRadio();
    }
    finally { setSaving(false); }
  };

  const builtIn: Record<WaveBlockId, ReactElement> = {
    source: (
    <section className="ws-stage" aria-labelledby="wave-station">
      <h2 id="wave-station">{tr('Источник', 'Source')}</h2>
      <WaveSources source={source} setSource={setSource} />
      {selectedActive && <WaveFocus context={p.context} busy={loadingSelected} />}
      <div className="ws-launch-row">
        <button className="ws-launch" disabled={!selectedActive && (loadingSelected || unavailable)} onClick={() => selectedActive ? controller.toggle() : source === 'online' ? void startRadio() : void controller.startWave(source)}>
          {playing ? <Pause size={22} weight="fill" /> : <Play size={22} weight="fill" />}
          {selectedActive ? playing ? tr('Пауза', 'Pause') : tr('Продолжить', 'Resume') : loadingSelected ? tr('Подбираю музыку…', 'Picking music…') : canResume ? tr('Продолжить волну', 'Resume My Wave') : source === 'online' ? tr('Включить радио', 'Start radio') : tr('Поймать волну', 'Start My Wave')}
        </button>
        {selectedActive && <button className="ws-skip" aria-label={tr('Другой трек', 'Skip track')} onClick={() => void controller.nextTrack()}><SkipForward size={22} weight="fill" /></button>}
      </div>
      {unavailable && !selectedActive && <p className="ws-help">{source === 'own' ? <>{tr('Добавьте музыку в ', 'Add music to ')}<a href="#/library">{tr('медиатеку', 'your library')}</a>{tr(', чтобы начать.', ' to start.')}</> : <>{tr('Подключите Яндекс Музыку в ', 'Connect Yandex Music in ')}<a href="#/sources">{tr('источниках', 'Sources')}</a>.</>}</p>}
      {!unavailableYandexWave && p.error && <p className="ws-error" role="alert">{p.error}</p>}
    </section>
    ),
    tuning: (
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
    ),
    onAir: (
    <section className="ws-now" aria-labelledby="wave-now">
      <div className="ws-section-heading">
        <h2 id="wave-now">{tr('В эфире', 'On air')}</h2>
        <p className="ws-station-status" role="status" data-playing={p.status === 'playing' && waveOn}>
          <i aria-hidden="true" />
          {p.waveLoading || radio.loading ? tr('Подбираю музыку…', 'Picking music…')
            : waveOn && p.status === 'buffering' ? tr('Загружаю трек…', 'Loading track…')
            : waveOn && p.status === 'playing' ? tr('Играет', 'Playing')
            : waveOn && p.status === 'paused' ? tr('На паузе', 'Paused')
            : tr('В ожидании запуска', 'Ready to start')}
        </p>
      </div>
      {cur ? <>
        <div className="ws-now-track">
          <ListeningArtwork key={cur.id} track={cur} compact />
          <div className="ws-track-copy">
            <Swap k={cur.id}><h3><a className="fp-link" href={trackDetailsHref(cur)}>{cur.title}</a></h3><p><TrackArtists track={cur} className="fp-link" /></p></Swap>
            <span className="ws-current-source">{activeSource === 'online' ? tr('Онлайн-радио', 'Online radio') : activeSource === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music') : tr('Моя коллекция', 'My library')}</span>
            <div className="ws-reactions"><button className={`icon-btn ${cur.reaction > 0 ? 'liked' : ''}`} aria-pressed={cur.reaction > 0} aria-label={tr('Нравится', 'Like')} onClick={() => void react(cur, cur.reaction > 0 ? 0 : 1)}><Heart size={21} weight={cur.reaction > 0 ? 'fill' : 'regular'} /></button><button className="icon-btn" aria-label={tr('Не нравится, убрать из волны', 'Dislike and remove from wave')} onClick={() => void react(cur, -1)}><HeartBreak size={21} /></button></div>
          </div>
        </div>
        <WaveTrackProgress />
        {p.nextPlan && <div className="ws-transition"><span /> {tr('Следующий переход', 'Next transition')}: {methodShort(p.nextPlan)}</div>}
      </> : (
        <div className="ws-idle">
          {source === 'own' && librarySample.length > 0
            ? <div className="ws-library-sleeves">{librarySample.map(track => <ListeningArtwork key={track.id} track={track} compact />)}</div>
            : <div className="ws-idle-icon" aria-hidden="true">{source === 'own' ? <MusicNotes size={26} /> : <Waveform size={26} />}</div>}
          <div>
            <h3>{source === 'online' ? tr('Онлайн-радио', 'Online radio') : source === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music') : tr('Моя коллекция', 'My library')}</h3>
            <p>{source === 'own' && count ? tracksWord(count) : source === 'yandex' ? tr('Рекомендации вашего аккаунта', 'Recommendations from your account') : source === 'online' ? tr('Подборка по вашему вкусу', 'A mix based on your taste') : tr('Добавьте музыку в медиатеку', 'Add music to your library')}</p>
          </div>
        </div>
      )}
    </section>
    ),
    upNext: (
    <section className="ws-next" aria-labelledby="wave-next">
      <div className="ws-section-heading"><h2 id="wave-next">{tr('На подходе', 'Up next')}</h2><span aria-live="polite">{p.waveLoading ? tr('Готовим продолжение…', 'Preparing next tracks…') : upcomingCount > 0 ? tracksWord(upcomingCount) : null}</span></div>
      {!unavailableYandexWave && p.waveRefillError && <p className="ws-help" role="status">{p.waveRefillError}</p>}
      {upcoming.length > 0 ? <div className="ws-queue">{upcoming.map((entry, index) => {
        const t = trackOf(entry.trackId);
        if (!t) return null;
        return <button key={entry.entryId} onClick={() => controller.jumpTo(p.index + 1 + index)} aria-label={`${tr('Слушать', 'Play')} ${t.title}, ${t.artist}`}><span className="ws-queue-number">{String(index + 1).padStart(2, '0')}</span><Cover url={t.coverUrl} seed={t.album || t.id} size={44} /><span className="ws-queue-copy"><strong>{t.title}</strong><span>{t.artist}</span></span><Play size={17} weight="fill" className="ws-queue-play" /></button>;
      })}</div> : <div className="ws-queue-empty"><p>{tr('Запустите волну, чтобы увидеть следующие треки.', 'Start My Wave to see upcoming tracks.')}</p></div>}
      {upcomingCount > upcoming.length && <button className="btn btn-ghost ws-queue-all" onClick={() => useApp.getState().setQueueOpen(true)}>{tr('Вся очередь', 'Full queue')} <ArrowUpRight size={15} /></button>}
    </section>
    ),
    about: (
    <details className="ws-about"><summary>{tr('Как собирается подборка?', 'How are tracks picked?')}</summary><p>
      {tr('Лайки, дослушивания и пропуски влияют на следующие треки.', 'Likes, completions, and skips shape what comes next.')}
      {(!desktop || yandexConnected) && <> {tr('Яндекс Музыка использует рекомендации вашего аккаунта.', 'Yandex Music uses recommendations from your account.')}</>}
    </p></details>
    ),
  };
  const visibleOrder = wave.order.filter(id => !wave.hidden.includes(id));
  const arranged = !!frames?.wave || wave.hidden.length > 0 || wave.order.length !== DEFAULT_PLAYER_CUSTOM.wave.order.length
    || wave.order.some((id, index) => id !== DEFAULT_PLAYER_CUSTOM.wave.order[index]);
  const positions = arranged ? resolveBlockGrid('wave', visibleOrder, frames?.wave) : undefined;
  const mark = (id: WaveBlockId) => cloneElement(builtIn[id], { 'data-wave-block': id } as HTMLAttributes<HTMLElement>);

  return (
    <div className="main-inner wave-studio">
      <header className="ws-header">
        <h1>{tx('nav.wave')}</h1>
        <a href="#/library" className="ws-library">{tx('nav.library')} <ArrowUpRight size={15} aria-hidden="true" /></a>
      </header>
      {arranged ? (
        <div className="ws-custom-layout layout-responsive-grid" data-layout-area="wave" data-custom-grid>
          {visibleOrder.map(id => {
            const custom = blocks.find(block => block.id === id);
            const position = positions?.[id];
            return <div key={id} className="ws-custom-slot" data-wave-block={id} data-layout-item
              data-layout-row={position?.row} data-layout-column={position?.column} data-layout-span={position?.span} style={blockFrameStyle(position)}>
              {custom ? <CustomLayoutBlock block={custom} /> : <ListeningSpotlight className="ws-custom-card">{builtIn[id as WaveBlockId]}</ListeningSpotlight>}
            </div>;
          })}
        </div>
      ) : (
        <div className="ws-dashboard" data-layout-area="wave">
          <ListeningSpotlight className="ws-console">{mark('source')}{mark('tuning')}</ListeningSpotlight>
          <ListeningSpotlight className="ws-program">{mark('onAir')}{mark('upNext')}{mark('about')}</ListeningSpotlight>
        </div>
      )}
    </div>
  );
}
