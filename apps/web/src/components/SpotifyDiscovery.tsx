import { ArrowUpRight, Play } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useT } from '../i18n/index.ts';
import { api, type SpotifyPlaylist } from '../lib/api.ts';
import { playSpotify, useSpotifyPlayback } from '../lib/spotify-player.ts';
import { Cover } from './common.tsx';
import { SpotifyLink, SpotifyTrackList } from './SpotifyCollections.tsx';

const sourceHref = '#/sources/spotify';

function useSpotifyDiscovery<T>(load: (signal: AbortSignal) => Promise<{ items: T[] }>) {
  const [result, setResult] = useState<{ items?: T[]; error?: string; disconnected?: boolean }>();
  useEffect(() => {
    const abort = new AbortController();
    void api.spotifyStatus().then(async ({ connected }) => {
      if (!connected) return { disconnected: true };
      if (abort.signal.aborted) return {};
      return await load(abort.signal);
    }).then(data => {
      if (!abort.signal.aborted) setResult(data);
    }).catch((error: Error) => {
      if (!abort.signal.aborted) setResult({ error: error.message });
    });
    return () => abort.abort();
  }, [load]);
  return result;
}

function SpotifyDiscoveryStatus({ result, empty }: {
  result: { error?: string; disconnected?: boolean } | undefined; empty: string;
}) {
  const { tr } = useT();
  return <div className="home-for-you-empty" role={result?.error ? 'alert' : 'status'}>
    <span>{!result ? tr('Загружаем Spotify…', 'Loading Spotify…')
      : result.error ?? (result.disconnected ? tr('Подключите Spotify в источниках.', 'Connect Spotify in Sources.') : empty)}</span>
    {result && (result.disconnected || result.error) && <a href={sourceHref}>{tr('Открыть Spotify', 'Open Spotify')}</a>}
  </div>;
}

const loadSpotifyPlaylists = (signal: AbortSignal) => api.spotifyPlaylists(0, signal);

function SpotifyPlaylistCard({ playlist }: { playlist: SpotifyPlaylist }) {
  const query = new URLSearchParams({ name: playlist.title });
  return <div className="card">
    <a className="art-wrap" href={sourceHref + '/' + playlist.id + '?' + query} aria-label={playlist.title}>
      <Cover url={playlist.cover} seed={playlist.id} />
    </a>
    <div className="spotify-heading"><strong className="card-title ellipsis">{playlist.title}</strong><SpotifyLink kind="playlist" id={playlist.id} /></div>
  </div>;
}

export function SpotifyForYou() {
  const { tr } = useT();
  const result = useSpotifyDiscovery(loadSpotifyPlaylists);
  return <section className="section home-for-you" data-source="spotify">
    <div className="section-head">
      <h2 className="section-title">{tr('Для тебя', 'For you')}</h2>
      <a href={sourceHref}>Spotify <ArrowUpRight size={14} aria-hidden="true" /></a>
    </div>
    {result?.items?.length ? <div className="rail">{result.items.slice(0, 10).map(p => <SpotifyPlaylistCard key={p.id} playlist={p} />)}</div>
      : <SpotifyDiscoveryStatus result={result} empty={tr('В библиотеке Spotify пока нет плейлистов.', 'Your Spotify library has no playlists yet.')} />}
  </section>;
}

export function SpotifyWave() {
  const { tr } = useT();
  const result = useSpotifyDiscovery(api.spotifyTop);
  const busy = useSpotifyPlayback(s => s.busy);
  const items = result?.items;
  const playable = items?.filter(item => item.playable) ?? [];
  return <section className="ws-stage">
    <h2>{tr('Часто слушаете в Spotify', 'Your top tracks on Spotify')}</h2>
    {items?.length ? <>
      <div className="ws-launch-row"><button type="button" className="ws-launch" disabled={busy || !playable.length}
        onClick={() => void playSpotify({ uris: playable.map(track => track.uri) })}>
        <Play size={22} weight="fill" /> {tr('Слушать подборку', 'Play collection')}
      </button></div>
      <SpotifyTrackList tracks={items} />
    </> : <SpotifyDiscoveryStatus result={result} empty={tr('Spotify пока не вернул топ треков. Послушайте музыку и попробуйте позже.', 'Spotify has no top tracks yet. Listen to music and try again later.')} />}
  </section>;
}
