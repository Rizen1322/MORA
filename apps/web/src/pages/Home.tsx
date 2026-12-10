import { TrackArtists } from '../components/TrackArtists.tsx';
import { useShallow } from 'zustand/react/shallow';
import { useMemo, useState, type ReactNode } from 'react';
import { CustomLayoutBlock } from '../components/CustomLayoutBlock.tsx';
import { blockFrameStyle } from '../lib/responsive-layout.ts';
import { usePlayerCustom, type HomeBlockId } from '../lib/player-custom.ts';
import { PluginWidgets } from '../components/PluginRuntime.tsx';
import { HomeForYou } from '../components/HomeForYou.tsx';
import { useDragScroll } from '../lib/dragScroll.ts';
import { startRadio, useRadio } from '../lib/radio.ts';
import { RadioTuning } from '../components/RadioTuning.tsx';
import { ArrowUpRight, ChartBar, Heart, MagnifyingGlass, Play, Pause, Radio, SlidersHorizontal, Stack, Books } from '@phosphor-icons/react';
import type { Track } from '../lib/api.ts';
import { albumHref } from '../lib/router.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Cover, useReducedMotion } from '../components/common.tsx';
import SpotlightCard from '../components/react-bits/SpotlightCard.tsx';
import { ListeningArtwork } from '../components/ListeningArtwork.tsx';
import { fmtTime, tracksWord } from '../lib/format.ts';
import { ImportActions } from '../components/ImportActions.tsx';
import { YandexWaveTuning } from '../components/YandexWaveTuning.tsx';
import { useT } from '../i18n/index.ts';
import { useWaveSource } from '../lib/wave-source.ts';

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
  const reduced = useReducedMotion();
  const p = useApp(useShallow((s) => ({ context: s.player.context, status: s.player.status, waveLoading: s.player.waveLoading, error: s.player.error })));
  const tracks = useApp((s) => s.order.length);
  const providers = useApp((s) => s.providers);
  const connected = providers.some((v) => v.id === 'yandex' && (v.status === 'connected' || v.hasSecret && v.status === 'error'));
  const [source, setSource] = useWaveSource();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tuning, setTuning] = useState(false);
  const selectedActive = source === 'online' ? radio.active || p.context?.type === 'online-radio'
    : p.context?.type === (source === 'yandex' ? 'yandex-wave' : 'wave');
  const playing = selectedActive && (p.status === 'playing' || p.status === 'buffering');
  const busy = source === 'online' ? radio.loading : p.waveLoading;
  const playLabel = busy ? tr('Подбираю…', 'Picking tracks…') : playing ? tr('Пауза', 'Pause') : selectedActive ? tr('Продолжить', 'Resume') : tr('Слушать волну', 'Play My Wave');
  const sourceLabel = source === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music') : source === 'online' ? tr('Онлайн-радио', 'Online radio') : tr('Моя коллекция', 'My library');
  return (
    <SpotlightCard className="wave-hero" role="region" aria-label={t('nav.wave')}
      spotlightColor="color-mix(in srgb, rgb(var(--art)), var(--accent) 45%)"
      intensity={0.14} borderGlow={0.34} proximity={0} flare={false} disabled={reduced}>
      <div className="wave-hero-copy">
        <div className="home-wave-heading">
          <div>
            <h2 className="wave-hero-title"><a href="#/wave">{t('nav.wave')}</a></h2>
            <p>{sourceLabel}</p>
          </div>
          <Radio size={20} aria-hidden="true" />
        </div>
        <div className="hero-actions">
          <button className="home-play-button" aria-label={playLabel} title={playLabel}
            disabled={busy || (!selectedActive && (source === 'own' ? !tracks : source === 'yandex' && !connected))}
            onClick={() => selectedActive ? controller.toggle() : source === 'online' ? void startRadio() : void controller.startWave(source)}>
            {playing ? <Pause size={14} weight="fill" /> : <Play size={14} weight="fill" />}
          </button>
          <button className="icon-btn home-wave-settings" aria-label={tr('Настройки волны', 'Wave settings')} title={tr('Настройки волны', 'Wave settings')} aria-expanded={settingsOpen} aria-controls="home-wave-settings" onClick={() => setSettingsOpen((v) => !v)}><SlidersHorizontal size={17} /></button>
        </div>
        {selectedActive && p.error && <p className="ws-error" role="alert">{p.error}</p>}
      </div>
      {settingsOpen && <div className="home-wave-tuning" id="home-wave-settings">
        <div className="home-wave-source" role="group" aria-label={tr('Источник волны', 'Wave source')}>
          <button aria-pressed={source === 'own'} onClick={() => { setSource('own'); setTuning(false); }}>{tr('Моя коллекция', 'My library')}</button>
          <button aria-pressed={source === 'online'} onClick={() => { setSource('online'); setTuning(false); }}>{tr('Онлайн-радио', 'Online radio')}</button>
          {connected && <button aria-pressed={source === 'yandex'} onClick={() => { setSource('yandex'); setTuning(false); }}>{tr('Яндекс Музыка', 'Yandex Music')}</button>}
        </div>
        {source === 'own' ? <a className="btn btn-ghost" href="#/wave">{tr('Настроить волну', 'Tune wave')} <ArrowUpRight size={15} aria-hidden="true" /></a> : <button className="btn btn-ghost" aria-expanded={tuning} onClick={() => setTuning((v) => !v)}>{tr('Настроить волну', 'Tune wave')}</button>}
        {source === 'yandex' && tuning && <YandexWaveTuning />}
        {source === 'online' && tuning && <RadioTuning />}
      </div>}
    </SpotlightCard>
  );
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
  const listeningHistory = useMemo(() => all.filter((track) => track.status === 'ok' && track.lastPlayedAt)
    .sort((a, b) => (b.lastPlayedAt ?? 0) - (a.lastPlayedAt ?? 0)).slice(0, 16), [all]);
  const recent = listeningHistory.length ? listeningHistory : all.filter((track) => track.status === 'ok').slice(0, 16);
  const recentLabel = listeningHistory.length ? tr('Недавно слушали', 'Recently played') : tr('Недавно добавленные', 'Recently added');
  const featured = current ?? recent[0];
  const featuredLabel = current || listeningHistory.length ? tr('Продолжить прослушивание', 'Continue listening') : tr('Из медиатеки', 'From your library');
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
          <p className="eyebrow">{greeting(language === 'en')}</p>
          <h1 className="page-title home-greeting">{t('nav.home')}</h1>
        </div>
        <a className="btn btn-ghost home-search-link" href="#/search" aria-label={t('titlebar.search')}><MagnifyingGlass size={18} /> {t('titlebar.search')}</a>
      </header>
    ),
    featured: (
      <section className="home-lead" aria-label={featuredLabel}>
       {featured && <h2 className="section-title home-lead-title">{featuredLabel}</h2>}
       <div className="home-featured">
        {featured ? (
          <section className="home-session" aria-label={current ? tr('Текущее прослушивание', 'Now playing') : tr('Трек из медиатеки', 'A track from your library')}>
            <div className="home-session-track">
              <ListeningArtwork track={featured} compact />
              <div className="home-session-info">
                <h3 className="home-session-title">{featured.title}</h3>
                <p className="home-session-artist"><TrackArtists track={featured} /></p>
                <div className="home-session-footer">
                  <button className="home-play-button" type="button" aria-label={current && playing ? tr('Пауза', 'Pause') : tr('Слушать', 'Play')} onClick={() => current
                    ? controller.toggle()
                    : void controller.playTracks(recent.map((track) => track.id), 0, { type: 'library', label: recentLabel })}>
                    {current && playing ? <Pause size={14} weight="fill" /> : <Play size={14} weight="fill" />}
                  </button>
                  {current && <HomeSessionTime />}
                </div>
              </div>
              {current && <button className="icon-btn home-session-open" type="button" aria-label={tr('Открыть плеер', 'Open player')} title={tr('Открыть плеер', 'Open player')} onClick={() => setFull(true)}><ArrowUpRight size={17} /></button>}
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
      </section>
    ),
    shortcuts: all.length > 0 && <nav className="home-shortcuts" aria-label={t('nav.yourMusic')}><a href="#/library"><Books size={19} /> {t('nav.library')} <span>{tracksWord(all.length)}</span><ArrowUpRight size={15} aria-hidden="true" /></a><a href="#/liked"><Heart size={19} aria-hidden="true" /> {t('nav.liked')} <span>{all.filter((track) => track.reaction > 0).length}</span><ArrowUpRight size={15} aria-hidden="true" /></a><a href="#/library/playlists"><Stack size={19} /> {t('playlists.title')} <span>{playlists.length}</span><ArrowUpRight size={15} /></a><a href="#/stats"><ChartBar size={19} aria-hidden="true" /> {t('nav.stats')}<ArrowUpRight size={15} aria-hidden="true" /></a></nav>,
    recent: recent.length > 0 && (
        <Rail title={recentLabel} href={listeningHistory.length ? '#/stats' : '#/library'}>
          {recent.map((track, i) => (
            <TrackCard key={track.id} t={track} list={recent} index={i} label={recentLabel} />
          ))}
        </Rail>
      ),
    forYou: <HomeForYou />,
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
        <div className="empty home-library-empty">
            <h2>{tr('Добавьте свою музыку', 'Add your music')}</h2>
          <p>{tr('Перетащите сюда аудиофайлы или добавьте папку, чтобы слушать свою коллекцию и сводить треки с AutoMix.', 'Drop audio files here or add a folder to listen to your collection and mix tracks with AutoMix.')}</p>
            <ImportActions />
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
      <div className="layout-responsive-grid" data-layout-area="home" data-custom-grid={!!custom.frames?.home || undefined}>
        {custom.home.order.filter(id => !custom.home.hidden.includes(id)).map(id => {
          const block = custom.blocks.find(entry => entry.id === id);
          const content = block ? <CustomLayoutBlock block={block} /> : blocks[id as HomeBlockId];
          return content ? <div key={id} className="home-custom-section" data-home-block={id} data-layout-item style={blockFrameStyle(custom.frames?.home?.[id])}>{content}</div> : null;
        })}
      </div>
      <PluginWidgets slot="home" />
    </div>
  );
}
