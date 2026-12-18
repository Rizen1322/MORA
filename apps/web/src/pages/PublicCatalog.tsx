import { ArrowLeft, ArrowClockwise, MagnifyingGlass, Play, SpinnerGap, X } from '@phosphor-icons/react';
import { api, type PublicCatalogPage as PageData, type PublicTrack } from '../lib/api.ts';
import { useCatalogResource, type CatalogCacheEntry } from '../lib/catalog-resource.ts';
import { useApp } from '../store/app.ts';
import { useT } from '../i18n/index.ts';
import { LikeAllButton, likeLibraryTrack } from '../components/LikeAll.tsx';
import { publicAlbumHref, publicArtistHref, useRoute } from '../lib/router.ts';
import { publicPlayer, usePublicPlayback } from '../store/catalog.ts';
import { Cover } from '../components/common.tsx';
import { AlbumBooklet } from '../components/AlbumBooklet.tsx';
import { catalogBookletKey } from '../lib/album-booklet.ts';
import { PublicRow } from './Search.tsx';
import { asCatalog } from '../lib/public-tracks.ts';
import '../styles/catalog.css';
import '../styles/public-catalog.css';

const pageCache = new Map<string, CatalogCacheEntry<PageData>>();

/** "Like all" for YouTube Music and SoundCloud: a like belongs to a library song, so each one is
 * prepared (downloaded) first, two at a time to keep the phone cool. */
export function PublicLikeAll({ tracks }: { tracks: PublicTrack[] }) {
  const library = useApp((s) => s.tracks);
  const known = (t: PublicTrack) => publicPlayer.known(asCatalog(t));
  const items = tracks.filter((t) => t.playable || known(t));
  const reaction = (t: PublicTrack) => { const id = known(t); return id ? library.get(id)?.reaction ?? 0 : 0; };
  return <LikeAllButton items={items} reaction={reaction} parallel={2} like={async (t) => likeLibraryTrack({ id: await publicPlayer.ensure(asCatalog(t)) })} />;
}

export function PublicCatalogPage() {
  const { tr } = useT();
  const { parts } = useRoute(), kind = parts[1], id = parts[2] ?? '';
  const prep = usePublicPlayback();
  const currentId = useApp(s => s.player.queue[s.player.index]?.trackId);
  const valid = kind === 'artist' || kind === 'album';
  const { data: page, error, retry } = useCatalogResource(valid ? `${kind}:${id}` : null, (signal) => api.publicCatalog(kind === 'artist' ? 'artist' : 'album', id, signal), pageCache);
  const play = (index = 0) => { if (page) void publicPlayer.play(page.tracks.map(asCatalog), index, { type: page.type, label: `${page.title} · YouTube Music`, id: page.id }); };
  return <div className="main-inner catalog-page public-catalog-page">
    <nav className="catalog-nav"><button className="icon-btn" aria-label={tr('Назад', 'Back')} onClick={() => history.back()}><ArrowLeft size={21} /></button><a href="#/search"><MagnifyingGlass size={17} />{tr('Поиск', 'Search')}</a><span>YouTube Music</span></nav>
    {!valid || error ? <div className="catalog-error" role="alert"><h1>{tr('Не удалось открыть страницу', 'Could not open page')}</h1><p>{error ?? tr('Неизвестный раздел каталога', 'Unknown catalog section')}</p>{valid && <button className="btn btn-ghost" onClick={retry}><ArrowClockwise size={18} />{tr('Повторить', 'Retry')}</button>}<a href="#/search">{tr('Найти музыку', 'Find music')}</a></div>
      : !page ? <div className="catalog-skeleton" role="status"><SpinnerGap size={28} className="spin" /><p>{tr(`Открываем ${kind === 'artist' ? 'исполнителя' : 'альбом'}…`, `Opening ${kind === 'artist' ? 'artist' : 'album'}…`)}</p><div className="catalog-skeleton-hero" aria-hidden="true" /></div>
        : <>
          <header className="catalog-hero">
            <Cover url={page.coverUrl} seed={id} round={page.type === 'artist'} />
            <div className="catalog-hero-content"><p className="catalog-eyebrow">{page.type === 'artist' ? tr('Исполнитель', 'Artist') : tr('Альбом', 'Album')} · YouTube Music</p><h1>{page.title}</h1>
              {page.type === 'album' && <p className="public-catalog-credits">{page.artists.map((artist, index) => <span key={artist.id}>{index > 0 && ', '}<a href={publicArtistHref(artist.id)}>{artist.name}</a></span>)}</p>}
              {page.description && <p className="public-catalog-description">{page.description}</p>}
              <div className="catalog-hero-actions"><button className="btn btn-primary" disabled={!page.tracks.length} onClick={() => play()}><Play size={20} weight="fill" />{tr('Слушать', 'Play')}</button>{page.tracks.length > 0 && <PublicLikeAll tracks={page.tracks} />}<a className="btn btn-ghost" href={`#/search?${new URLSearchParams({ q: page.title, src: 'ytmusic' })}`}>{tr('Искать ещё', 'Search more')}</a>
                {page.type === 'album' && <AlbumBooklet albumKey={catalogBookletKey('ytmusic', page.id)}
                  title={page.title} artist={page.artists.map(artist => artist.name).join(', ')} cover={page.coverUrl}
                  description={page.description} descriptionSource="YouTube Music"
                  currentId={page.tracks.find(track => currentId && publicPlayer.known(asCatalog(track)) === currentId)?.externalId}
                  tracks={page.tracks.map(track => ({ ...track, id: track.externalId,
                    playable: track.playable || !!publicPlayer.known(asCatalog(track)) }))}
                  onPlay={play} />}
              </div>
            </div>
          </header>
          {(prep.phase !== 'idle' || prep.error) && <div className="catalog-playback-notice" role={prep.error ? 'alert' : 'status'}><span>{prep.error ?? tr(`Готовим: ${prep.title}`, `Preparing: ${prep.title}`)}</span><button className="icon-btn" aria-label={tr('Закрыть', 'Close')} onClick={() => prep.error ? publicPlayer.dismissError() : publicPlayer.cancel()}><X size={18} /></button></div>}
          <section className="catalog-section"><div className="catalog-section-heading"><h2>{page.type === 'artist' ? tr('Популярное', 'Popular') : tr('Треки', 'Tracks')}</h2><span className="caption muted">{tr(`${page.tracks.length} треков`, `${page.tracks.length} tracks`)}</span></div>
            {!page.tracks.length ? <p className="muted">{tr('У источника пока нет доступных треков на этой странице.', 'No playable tracks are available on this page.')}</p>
              : <div role="listbox" aria-label={tr('Треки', 'Tracks')} className="search-results">{page.tracks.map((track, index) => <PublicRow key={`${track.externalId}:${index}`} t={track} id={`public-${index}`} active={false} onPlay={() => play(index)} />)}</div>}
            {page.limited && <p className="caption muted public-catalog-note">{tr('Показана подборка источника. Полную дискографию можно найти через альбомы или поиск.', 'Showing the source highlight. Full discography can be found via albums or search.')}</p>}
          </section>
          {!!page.albums.length && <section className="catalog-section"><div className="catalog-section-heading"><h2>{page.type === 'artist' ? tr('Альбомы и синглы', 'Albums & singles') : tr('Другие релизы', 'More releases')}</h2></div><div className="catalog-card-grid">{page.albums.map(album => <a className="catalog-card" key={album.id} href={publicAlbumHref(album.id)}><Cover url={album.coverUrl} seed={album.id} /><h3>{album.title}</h3><p>{album.artist}</p></a>)}</div></section>}
        </>}
  </div>;
}
