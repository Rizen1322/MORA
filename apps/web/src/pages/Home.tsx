import { TrackArtists } from '../components/TrackArtists.tsx';
import { useShallow } from 'zustand/react/shallow';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { CustomLayoutBlock } from '../components/CustomLayoutBlock.tsx';
import { blockFrameStyle, resolveBlockGrid } from '../lib/responsive-layout.ts';
import { usePlayerCustom, type HomeBlockId } from '../lib/player-custom.ts';
import { PluginWidgets } from '../components/PluginRuntime.tsx';
import { HomeForYou } from '../components/HomeForYou.tsx';
import { useDragScroll } from '../lib/dragScroll.ts';
import { startRadio, useRadio } from '../lib/radio.ts';
import { ArrowUpRight, ChartBar, Heart, MagnifyingGlass, Play, Pause, Radio, SlidersHorizontal, Stack, Books } from '@phosphor-icons/react';
import { api, type Track } from '../lib/api.ts';
import { albumHref, catalogAlbumHref, publicAlbumHref } from '../lib/router.ts';
import { asCatalog } from '../lib/public-tracks.ts';
import { playSpotify } from '../lib/spotify-player.ts';
import { catalogPlayer, publicPlayer } from '../store/catalog.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Cover } from '../components/common.tsx';
import { ListeningSpotlight } from '../components/ListeningSpotlight.tsx';
import { ListeningArtwork } from '../components/ListeningArtwork.tsx';
import { fmtTime, tracksWord } from '../lib/format.ts';
import { ImportActions } from '../components/ImportActions.tsx';
import { useT } from '../i18n/index.ts';
import { WaveFocus } from '../components/WaveFocus.tsx';
import { useWaveSource, yandexWaveAvailable, type MoraWaveSource } from '../lib/wave-source.ts';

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
  const [source] = useWaveSource();
  const { t } = useT();
  return source === 'spotify' ? <ListeningSpotlight as="section" className="wave-hero">
    <div className="wave-hero-copy home-wave-heading"><div><h2 className="wave-hero-title"><a href="#/wave">{t('nav.wave')}</a></h2><p>Spotify</p></div><Radio size={20} aria-hidden="true" /></div>
  </ListeningSpotlight> : <MoraWaveHero source={source} />;
}

function MoraWaveHero({ source }: { source: MoraWaveSource }) {
  const { t, tr } = useT();
  const radio = useRadio();
  const p = useApp(useShallow((s) => ({ context: s.player.context, status: s.player.status, waveLoading: s.player.waveLoading, waveLoadingSource: s.player.waveLoadingSource, error: s.player.error })));
  const tracks = useApp((s) => s.order.length);
  const connected = useApp(yandexWaveAvailable);
  const canResume = useApp(s => !!s.player.resumableWaveSources?.includes(source));
  const selectedActive = source === 'online' ? radio.active || p.context?.type === 'online-radio'
    : p.context?.type === (source === 'yandex' ? 'yandex-wave' : 'wave');
  const playing = selectedActive && (p.status === 'playing' || p.status === 'buffering');
  const busy = source === 'online'
    ? (p.waveLoading && (!p.waveLoadingSource || p.waveLoadingSource === 'online')) || (!controller.autonomousRadio && radio.loading)
    : p.waveLoading && (!p.waveLoadingSource || p.waveLoadingSource === source);
  const playLabel = busy ? tr('Подбираю…', 'Picking tracks…') : playing ? tr('Пауза', 'Pause') : selectedActive ? tr('Продолжить', 'Resume') : canResume ? tr('Продолжить волну', 'Resume My Wave') : tr('Слушать волну', 'Play My Wave');
  const sourceLabel = source === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music') : source === 'online' ? tr('Онлайн-радио', 'Online radio') : tr('Моя коллекция', 'My library');
  return (
    <ListeningSpotlight as="section" className="wave-hero" aria-label={t('nav.wave')}>
      <div className="wave-hero-copy">
        <div className="home-wave-heading">
          <div>
            <h2 className="wave-hero-title"><a href="#/wave">{t('nav.wave')}</a></h2>
            <p>{sourceLabel}</p>
          </div>
          <Radio size={20} aria-hidden="true" />
        </div>
        {selectedActive && <WaveFocus context={p.context} busy={busy} />}
        <div className="hero-actions">
          <button className="home-play-button" aria-label={playLabel} title={playLabel}
            disabled={busy || (!selectedActive && (source === 'own' ? !tracks : source === 'yandex' && !connected))}
            onClick={() => selectedActive ? controller.toggle() : source === 'online' ? void startRadio() : void controller.startWave(source)}>
            {playing ? <Pause size={14} weight="fill" /> : <Play size={14} weight="fill" />}
          </button>
          <a className="icon-btn home-wave-settings" href="#/wave" aria-label={tr('Настроить волну', 'Tune My Wave')} title={tr('Настроить волну', 'Tune My Wave')}><SlidersHorizontal size={17} /></a>
        </div>
        {selectedActive && p.error && <p className="ws-error" role="alert">{p.error}</p>}
      </div>
    </ListeningSpotlight>
  );
}
function HomeSessionTime() {
  const time = useApp(({ player }) => `${fmtTime(player.position)} / ${fmtTime(player.duration)}`);
  return <span className="caption dim tnum">{time}</span>;
}

type DiscoveryItem = { title: string; artist: string; cover: string | null } & ({ href: string } | { play: () => void; disabled?: boolean });
type Discovery = { albums: DiscoveryItem[]; tracks: DiscoveryItem[] };

async function loadDiscovery(source: 'yandex' | 'online' | 'spotify', signal: AbortSignal, label: string): Promise<Discovery> {
  if (source === 'spotify') {
    const [releases, top] = await Promise.all([
      api.spotifyReleases(signal).catch(() => ({ items: [] })),
      api.spotifyTop(signal).catch(() => ({ items: [] })),
    ]);
    const tracks = top.items.filter(track => track.playable).slice(0, 20);
    return {
      albums: releases.items.map(album => ({ ...album, play: () => void playSpotify({ contextUri: `spotify:album:${album.id}`, position: 0 }) })),
      tracks: tracks.map((track, i) => ({ ...track, play: () => void playSpotify({ uris: tracks.slice(i).map(item => item.uri) }) })),
    };
  }
  const data = source === 'yandex' ? await api.yandexDiscovery(signal) : await api.publicDiscovery(signal);
  const player = source === 'yandex' ? catalogPlayer : publicPlayer;
  const tracks = data.tracks.map(track => 'audioProvider' in track ? asCatalog(track) : track);
  return {
    albums: data.albums.map(album => 'artists' in album
      ? { title: album.title, artist: album.artists.map(a => a.name).join(', '), cover: album.imageUrl, href: catalogAlbumHref(album.id) }
      : { ...album, cover: album.coverUrl, href: publicAlbumHref(album.id) }),
    tracks: tracks.map((track, i) => ({ ...track, cover: track.coverUrl, disabled: !track.playable && !track.libraryTrackId, play: async () => {
      await player.play(tracks, i, { type: 'library', label });
      if (player.state.error) useApp.getState().toast(player.state.error, 'error');
    } })),
  };
}

function HomeDiscovery({ all }: { all: Track[] }) {
  const { tr } = useT();
  const [source] = useWaveSource();
  if (source === 'own') {
    const library = all.filter(t => t.saved !== false && t.status === 'ok' && t.reaction >= 0);
    const newest = library.filter(t => t.year).sort((a, b) => b.year! - a.year! || b.addedAt - a.addedAt).slice(0, 16);
    const top = library.filter(t => t.playCount).sort((a, b) => b.playCount - a.playCount).slice(0, 20);
    return <>{[newest, top].map((list, i) => {
      const label = i ? tr('Ваш чарт', 'Your chart') : tr('Свежие релизы в медиатеке', 'Latest releases in your library');
      return list.length > 0 && <Rail key={label} title={label}>{list.map((t, index) =>
        <TrackCard key={t.id} t={t} list={list} index={index} label={label} />)}</Rail>;
    })}</>;
  }
  return <RemoteDiscovery key={source} source={source} />;
}

function RemoteDiscovery({ source }: { source: 'yandex' | 'online' | 'spotify' }) {
  const { tr } = useT();
  const online = useApp(s => s.serverOnline && s.loaded);
  const account = useApp(s => source === 'yandex' ? s.providers.find(p => p.id === 'yandex')?.account : undefined);
  const name = source === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music') : source === 'online' ? 'YouTube Music' : 'Spotify';
  const releases = tr('Новые релизы', 'New releases');
  const chart = source === 'spotify' ? tr('Ваш чарт', 'Your chart') : tr('Чарт', 'Chart');
  const [data, setData] = useState<Discovery>();
  useEffect(() => {
    setData(undefined);
    if (!online) return;
    const abort = new AbortController();
    void loadDiscovery(source, abort.signal, `${chart} · ${name}`).then(result => {
      if (!abort.signal.aborted) setData(result);
    }).catch(() => { /* Keep the rest of Home usable if the catalog is unavailable. */ });
    return () => abort.abort();
  }, [source, online, account, chart, name]);

  if (!data) return null;
  return <>{[data.albums, data.tracks].map((list, i) => list.length > 0 &&
    <Rail key={i} title={`${i ? chart : releases} · ${name}`}>
      {list.map((item, index) => {
        const cover = <Cover url={item.cover} seed={item.title} />;
        return <div key={index} className="card">
          {'href' in item ? <a className="art-wrap" href={item.href} aria-label={item.title}>{cover}</a>
            : <button className="art-wrap" aria-label={`${tr('Играть', 'Play')}: ${item.title}`} disabled={item.disabled} onClick={item.play}>
              {cover}<span className="play-circle" aria-hidden="true"><Play size={20} weight="fill" /></span>
            </button>}
          <div className="card-title ellipsis">{i ? `${index + 1}. ` : ''}{item.title}</div>
          <div className="card-sub ellipsis">{item.artist}</div>
        </div>;
      })}
    </Rail>)}</>;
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
        {featured ? (
          <ListeningSpotlight as="section" className="home-session" aria-label={current ? tr('Текущее прослушивание', 'Now playing') : tr('Трек из медиатеки', 'A track from your library')}>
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
          </ListeningSpotlight>
        ) : (
          <a className="home-discover" href="#/search">
            <MagnifyingGlass size={25} aria-hidden="true" />
            <div><h2>{tr('Поиск музыки', 'Find music')}</h2><p>{tr('Артисты, альбомы и песни из каталога.', 'Artists, albums, and songs across the catalog.')}</p></div>
            <ArrowUpRight size={20} aria-hidden="true" />
          </a>
        )}
      </section>
    ),
    waveShortcut: <WaveHero />,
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
  const slots = custom.home.order.flatMap(id => {
    if (custom.home.hidden.includes(id)) return [];
    const block = custom.blocks.find(entry => entry.id === id);
    const content = block ? <CustomLayoutBlock block={block} /> : blocks[id as HomeBlockId];
    return content ? [{ id, content }] : [];
  });
  const positions = resolveBlockGrid('home', slots.map(({ id }) => id), custom.frames?.home);
  return (
    <div className="main-inner home-page">
      {custom.home.hidden.includes('greeting') && <h1 className="sr-only">{t('nav.home')}</h1>}
      <div className="layout-responsive-grid home-layout-grid" data-layout-area="home" data-custom-grid data-layout-frames={!!custom.frames?.home || undefined}>
        {slots.map(({ id, content }) => <div key={id} className="home-custom-section" data-home-block={id} data-layout-item
          data-layout-row={positions?.[id]?.row} data-layout-column={positions?.[id]?.column} data-layout-span={positions?.[id]?.span}
          style={blockFrameStyle(positions?.[id])}>{content}</div>)}
      </div>
      <HomeDiscovery all={all} />
      <PluginWidgets slot="home" />
    </div>
  );
}
