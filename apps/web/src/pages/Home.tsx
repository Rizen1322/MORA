import { TrackArtists } from '../components/TrackArtists.tsx';
import { useShallow } from 'zustand/react/shallow';
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { CustomLayoutBlock } from '../components/CustomLayoutBlock.tsx';
import { usePlayerCustom, type HomeBlockId } from '../lib/player-custom.ts';
import { PluginWidgets } from '../components/PluginRuntime.tsx';
import { useDragScroll } from '../lib/dragScroll.ts';
import { startRadio, useRadio } from '../lib/radio.ts';
import { RadioTuning } from '../components/RadioTuning.tsx';
import { ArrowUpRight, ChartBar, Heart, MagnifyingGlass, Play, Pause, Waveform, Stack, Books } from '@phosphor-icons/react';
import type { Track } from '../lib/api.ts';
import { albumHref } from '../lib/router.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Cover, Swap } from '../components/common.tsx';
import { ListeningArtwork } from '../components/ListeningArtwork.tsx';
import { fmtTime, tracksWord } from '../lib/format.ts';
import { ImportActions } from '../components/ImportActions.tsx';
import { YandexWaveTuning } from '../components/YandexWaveTuning.tsx';
import { useT } from '../i18n/index.ts';

function greeting(en: boolean): string {
  const h = new Date().getHours();
  if (h < 5) return en ? 'Good night' : 'Доброй ночи';
  if (h < 12) return en ? 'Good morning' : 'Доброе утро';
  if (h < 18) return en ? 'Good afternoon' : 'Добрый день';
  return en ? 'Good evening' : 'Добрый вечер';
}

export function TrackCard({ t, list, index, label }: { t: Track; list: Track[]; index: number; label: string }) {
  const { tr } = useT();
  return (
    <div className="card">
      <button className="art-wrap" aria-label={`${tr('Играть', 'Play')}: ${t.title}`} onClick={() => void controller.playTracks(list.map((x) => x.id), index, { type: 'library', label })}>
        <Cover url={t.coverUrl} seed={t.album || t.id} alt="" />
        <span className="play-circle" aria-hidden="true">
          <Play size={20} weight="fill" />
        </span>
      </button>
      <div style={{ minWidth: 0 }}>
        <div className="card-title ellipsis">{t.title}</div>
        <div className="card-sub ellipsis"><TrackArtists track={t} /></div>
      </div>
    </div>
  );
}

export function Rail({ title, href, children }: { title: string; href?: string; children: React.ReactNode }) {
  const { tr } = useT();
  const rail = useDragScroll<HTMLDivElement>();
  return (
    <section className="section">
      <div className="section-head">
        <h2 className="section-title">{title}</h2>
        {href && <a href={href}>{tr('Показать все', 'Show all')}</a>}
      </div>
      <div className="rail" ref={rail}>{children}</div>
    </section>
  );
}

export function WaveHero() {
  const { t, tr } = useT();
  const radio = useRadio();
  const p = useApp(useShallow((s) => ({ context: s.player.context, status: s.player.status, waveLoading: s.player.waveLoading, error: s.player.error })));
  const tracks = useApp((s) => s.order.length);
  const providers = useApp((s) => s.providers);
  const connected = providers.some((v) => v.id === 'yandex' && (v.status === 'connected' || v.hasSecret && v.status === 'error'));
  const [source, setSource] = useState<'own' | 'yandex' | 'online'>(radio.active || p.context?.type === 'online-radio' ? 'online' : p.context?.type === 'yandex-wave' ? 'yandex' : tracks ? 'own' : 'online');
  const [tuning, setTuning] = useState(false);
  useEffect(() => {
    if (radio.active || p.context?.type === 'online-radio') setSource('online');
    else if (p.context?.type === 'yandex-wave') setSource('yandex');
    else if (p.context?.type === 'wave') setSource('own');
    else if (connected) setSource('yandex');
    else if (!tracks) setSource('online');
  }, [connected, p.context?.type, tracks, radio.active]);
  // Personal radio uses distinct liked artists; an empty profile starts with search.
  const startOnline = () => {
    void startRadio();
  };
  const waveOn = p.context?.type === 'wave' || p.context?.type === 'yandex-wave';
  const selectedActive = source === 'online' ? radio.active || p.context?.type === 'online-radio' : waveOn && (p.context?.type === 'yandex-wave' ? 'yandex' : 'own') === source;
  const playing = selectedActive && (p.status === 'playing' || p.status === 'buffering');
  return (
    <section className="wave-hero" aria-label={t('nav.wave')}>
      <div className="wave-hero-copy">
        <div className="home-wave-heading">
          <span className="home-wave-icon"><Waveform size={24} aria-hidden="true" /></span>
          <h2 className="wave-hero-title">{t('nav.wave')}</h2>
        </div>
        <div className="home-wave-source" role="group" aria-label={tr('Источник волны', 'Wave source')}>
          <button aria-pressed={source === 'own'} onClick={() => { setSource('own'); setTuning(false); }}>{tr('Моя коллекция', 'My library')}</button>
          <button aria-pressed={source === 'online'} onClick={() => { setSource('online'); setTuning(false); }} title={tr('Радио YouTube Music без аккаунта', 'YouTube Music radio without an account')}>{tr('Онлайн-радио', 'Online radio')}</button>
          {connected && <button aria-pressed={source === 'yandex'} onClick={() => setSource('yandex')}>{tr('Яндекс Музыка', 'Yandex Music')}</button>}
        </div>
        <div className="hero-actions">
          {source === 'online' ? (
            <button className="btn btn-primary" disabled={radio.loading} onClick={() => selectedActive ? controller.toggle() : startOnline()}>{playing ? <Pause size={18} weight="fill"/> : <Waveform size={18} weight="bold" />} {radio.loading ? tr('Подбираю…', 'Picking tracks…') : selectedActive ? playing ? tr('Пауза', 'Pause') : tr('Продолжить', 'Resume') : tr('Включить радио', 'Start radio')}</button>
          ) : selectedActive ? (
            <button className="btn btn-primary" onClick={() => controller.toggle()}>
              {playing ? <Pause size={18} weight="fill" /> : <Play size={18} weight="fill" />} {playing ? tr('Пауза', 'Pause') : tr('Продолжить', 'Resume')}
            </button>
          ) : (
            <button className="btn btn-primary" disabled={(source === 'own' ? !tracks : !connected) || p.waveLoading} onClick={() => void controller.startWave(source as 'own' | 'yandex')}>
              <Waveform size={18} weight="bold" /> {p.waveLoading ? tr('Подбираю…', 'Picking tracks…') : tr('Слушать волну', 'Play My Wave')}
            </button>
          )}
          {source === 'online' || source === 'yandex' ? <button className="btn btn-ghost" aria-expanded={tuning} aria-controls="home-wave-tuning" onClick={() => setTuning((v) => !v)}>{tr('Настроить волну', 'Tune wave')}</button> : <a className="btn btn-ghost" href="#/wave">{tr('Настроить волну', 'Tune wave')} <ArrowUpRight size={15} aria-hidden="true" /></a>}
        </div>
        {p.error && <p className="ws-error" role="alert">{p.error}</p>}
      </div>
      {source === 'yandex' && tuning && <section className="home-wave-tuning" id="home-wave-tuning" aria-label={tr('Настройки Яндекс-волны', 'Yandex Wave settings')}><YandexWaveTuning /></section>}
      {source === 'online' && tuning && <section className="home-wave-tuning" id="home-wave-tuning" aria-label={tr('Настройки онлайн-радио', 'Online radio settings')}><RadioTuning /></section>}
    </section>
  );
}

function HomeSessionProgress() {
  const progress = useApp(({ player }) => player.duration ? player.position / player.duration : 0);
  return <div className="home-session-progress" aria-hidden="true"><i style={{ width: `${Math.min(100, Math.max(0, progress * 100))}%` }} /></div>;
}

function HomeSessionTime() {
  const time = useApp(({ player }) => `${fmtTime(player.position)} / ${fmtTime(player.duration)}`);
  return <span className="caption dim tnum">{time}</span>;
}

export function HomePage() {
  const { t, tr, language } = useT();
  const custom = usePlayerCustom();
  const order = useApp((s) => s.order);
  const tracksMap = useApp((s) => s.tracks);
  const playlists = useApp((s) => s.playlists);
  const loaded = useApp((s) => s.loaded);
  const player = useApp(useShallow((s) => ({
    trackId: s.player.queue[s.player.index]?.trackId, status: s.player.status, context: s.player.context,
  })));
  const current = trackOf(player.trackId);
  const setFull = useApp((s) => s.setFullPlayer);
  const playing = player.status === 'playing' || player.status === 'buffering';
  const all = useMemo(() => order.map((id) => tracksMap.get(id)!).filter(Boolean), [order, tracksMap]);
  const recent = all.slice(0, 16);
  const playableRecent = recent.filter((track) => track.status === 'ok');
  const featured = current ?? playableRecent[0];
  const liked = useMemo(() => all.filter((t) => t.reaction > 0).slice(0, 16), [all]);
  const forgotten = useMemo(
    () =>
      all
        .filter((t) => t.playCount > 0 && t.lastPlayedAt && Date.now() - t.lastPlayedAt > 3 * 86400000)
        .sort((a, b) => (a.lastPlayedAt ?? 0) - (b.lastPlayedAt ?? 0))
        .slice(0, 16),
    [all],
  );
  const albums = useMemo(() => {
    const m = new Map<string, Track[]>();
    for (const t of all) if (t.album) m.set(`${t.albumArtist || t.artist}\u0000${t.album}`, [...(m.get(`${t.albumArtist || t.artist}\u0000${t.album}`) ?? []), t]);
    return [...m.values()].slice(0, 16);
  }, [all]);

  const blocks: Record<HomeBlockId, ReactNode> = {
    greeting: (
      <header className="home-heading">
        <div>
          <p className="eyebrow">{new Date().toLocaleDateString(language === 'en' ? 'en-US' : 'ru-RU', { weekday: 'long', day: 'numeric', month: 'long' })}</p>
          <h1 className="page-title home-greeting">{greeting(language === 'en')}</h1>
        </div>
        <a className="btn btn-ghost home-search-link" href="#/search" aria-label={t('titlebar.search')}><MagnifyingGlass size={18} /> {t('titlebar.search')}</a>
      </header>
    ),
    featured: (
      <div className="home-featured">
        {featured ? (
          <section className="home-session" aria-label={current ? tr('Текущее прослушивание', 'Now playing') : tr('Трек из медиатеки', 'A track from your library')}>
            <div className="home-session-track">
              <ListeningArtwork track={featured} />
              <div className="home-session-info">
                <div className="home-session-heading"><span className="session-dot" data-playing={!!current && playing} aria-hidden="true" />{current ? playing ? tr('Сейчас играет', 'Now playing') : tr('Продолжить слушать', 'Continue listening') : tr('Из медиатеки', 'From your library')}</div>
                <h2 className="home-session-title">{featured.title}</h2>
                <p className="home-session-artist"><TrackArtists track={featured} /></p>
                {featured.album && <p className="home-session-album">{featured.album}</p>}
                {current && <HomeSessionProgress />}
                <div className="home-session-footer">
                  <button className="btn btn-primary home-session-play" type="button" onClick={() => current
                    ? controller.toggle()
                    : void controller.playTracks(playableRecent.map((track) => track.id), playableRecent.indexOf(featured), { type: 'library', label: tr('Недавно добавленные', 'Recently added') })}>
                    {current && playing ? <Pause size={18} weight="fill" /> : <Play size={18} weight="fill" />}
                    {current ? playing ? tr('Пауза', 'Pause') : tr('Продолжить', 'Resume') : tr('Слушать', 'Play')}
                  </button>
                  {current && <button className="btn btn-ghost home-session-open" type="button" onClick={() => setFull(true)}>{tr('Открыть плеер', 'Open player')} <ArrowUpRight size={14} /></button>}
                  {current && <HomeSessionTime />}
                </div>
              </div>
            </div>
          </section>
        ) : (
          <a className="home-discover" href="#/search">
            <MagnifyingGlass size={25} aria-hidden="true" />
            <div><h2>{tr('Поиск музыки', 'Find music')}</h2><p>{tr('Артисты, альбомы и песни из каталога.', 'Artists, albums, and songs across the catalog.')}</p></div>
            <ArrowUpRight size={20} aria-hidden="true" />
          </a>
        )}
        <WaveHero />
      </div>
    ),
    shortcuts: all.length > 0 && <nav className="home-shortcuts" aria-label={t('nav.yourMusic')}><a href="#/library"><Books size={19} /> {t('nav.library')} <span>{tracksWord(all.length)}</span><ArrowUpRight size={15} aria-hidden="true" /></a><a href="#/liked"><Heart size={19} aria-hidden="true" /> {t('nav.liked')} <span>{all.filter((track) => track.reaction > 0).length}</span><ArrowUpRight size={15} aria-hidden="true" /></a><a href="#/library/playlists"><Stack size={19} /> {t('playlists.title')} <span>{playlists.length}</span><ArrowUpRight size={15} /></a><a href="#/stats"><ChartBar size={19} aria-hidden="true" /> {t('nav.stats')}<ArrowUpRight size={15} aria-hidden="true" /></a></nav>,
    recent: recent.length > 0 && (
        <Rail title={tr('Недавно добавленные', 'Recently added')} href="#/library">
          {recent.map((track, i) => (
            <TrackCard key={track.id} t={track} list={recent} index={i} label={tr('Недавно добавленные', 'Recently added')} />
          ))}
        </Rail>
      ),
    liked: liked.length > 0 && (
        <Rail title={t('nav.liked')} href="#/liked">
          {liked.map((track, i) => (
            <TrackCard key={track.id} t={track} list={liked} index={i} label={t('nav.liked')} />
          ))}
        </Rail>
      ),
    playlists: playlists.length > 0 && (
        <Rail title={t('playlists.title')}>
          {playlists.map((p) => (
            <a key={p.id} className="card" href={`#/playlist/${p.id}`}>
              <Cover url={p.coverUrl} seed={p.id} />
              <div>
                <div className="card-title ellipsis">{p.name}</div>
                <div className="card-sub">{tr(`${p.count} в плейлисте`, `${p.count} in playlist`)}</div>
              </div>
            </a>
          ))}
        </Rail>
      ),
    albums: albums.length > 0 && (
        <Rail title={tr('Альбомы', 'Albums')} href="#/library/albums">
          {albums.map((list) => {
            const t = list[0];
            return (
              <a key={`${t.albumArtist}${t.album}`} className="card" href={albumHref(t.albumArtist || t.artist, t.album)}>
                <Cover url={t.coverUrl} seed={t.album} />
                <div style={{ minWidth: 0 }}>
                  <div className="card-title ellipsis">{t.album}</div>
                  <div className="card-sub ellipsis">{t.albumArtist || t.artist}</div>
                </div>
              </a>
            );
          })}
        </Rail>
      ),
    forgotten: forgotten.length > 0 && (
        <Rail title={tr('Давно не звучали', 'Not played in a while')}>
          {forgotten.map((t, i) => (
            <TrackCard key={t.id} t={t} list={forgotten} index={i} label={tr('Давно не звучали', 'Not played in a while')} />
          ))}
        </Rail>
      ),
    import: loaded && all.length === 0 ? (
      <section className="section">
          <div className="empty">
            <h2>{tr('Добавьте свою музыку', 'Add your music')}</h2>
            <p>{tr('Перетащите файлы или целую папку в это окно либо выберите их вручную. Приложение прочитает теги и обложки, проанализирует темп, тональность и структуру треков, чтобы сводить их между собой.', 'Drag and drop files or folders here, or select them manually. MORA will read tags and artwork and analyze tempo, key, and structure for seamless AutoMix.')}</p>
            <ImportActions />
            <p className="caption dim">{tr('Не знаете, с чего начать? В папке проекта examples/library есть демонстрационные треки, синтезированные самим приложением.', 'Not sure where to start? The examples/library folder contains synthesized demo tracks ready to test.')}</p>
          </div>
      </section>
    ) : all.length > 0 && (
        <section className="section">
          <div className="section-head">
            <h2 className="section-title">{tr('Добавить ещё', 'Add more')}</h2>
          </div>
          <ImportActions compact />
        </section>
      ),
  };
  return (
    <div className="main-inner home-page">
      {custom.home.hidden.includes('greeting') && <h1 className="sr-only">{t('nav.home')}</h1>}
      {custom.home.order.filter((id) => !custom.home.hidden.includes(id)).map((id) => {
        if (id in blocks) return <Fragment key={id}>{blocks[id as HomeBlockId]}</Fragment>;
        const block = custom.blocks.find((entry) => entry.id === id);
        return block ? <CustomLayoutBlock key={id} block={block} /> : null;
      })}
      <PluginWidgets slot="home" />
    </div>
  );
}
