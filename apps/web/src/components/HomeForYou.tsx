import { ArrowUpRight, Play } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useT } from '../i18n/index.ts';
import { fetchHomeRecommendations, type HomeRecommendations } from '../lib/home-recommendations.ts';
import { desktop } from '../lib/desktop.ts';
import { asCatalog, SOURCE_LABEL } from '../lib/public-tracks.ts';
import { publicTrackArtistLinks, trackArtistLinks, yandexRecommendationArtists } from '../lib/router.ts';
import { useWaveSource, type MoraWaveSource } from '../lib/wave-source.ts';
import { controller, useApp } from '../store/app.ts';
import { isYandexConnected } from '../lib/yandex-connection.ts';
import { catalogPlayer, publicPlayer } from '../store/catalog.ts';
import { Cover } from './common.tsx';
import { ListeningSpotlight } from './ListeningSpotlight.tsx';
import { SpotifyForYou } from './SpotifyDiscovery.tsx';
import './HomeForYou.css';

type RecommendationState = { key: string; result: HomeRecommendations | null; failed: boolean };
const recommendations = new Map<MoraWaveSource, RecommendationState>();

function itemKey(track: HomeRecommendations['tracks'][number]): string {
  if ('audioProvider' in track) return `${track.audioProvider}:${track.externalId}`;
  return 'externalId' in track ? track.externalId : track.id;
}

export function HomeForYou() {
  const [source] = useWaveSource();
  return source === 'spotify' ? <SpotifyForYou /> : <MoraForYou source={source} />;
}

function MoraForYou({ source }: { source: MoraWaveSource }) {
  const { tr } = useT();
  const loaded = useApp((s) => s.loaded);
  const online = useApp((s) => s.serverOnline);
  const savedTrackCount = useApp((s) => s.order.length);
  const wave = useApp((s) => s.settings?.wave);
  const yandex = useApp(s => desktop ? isYandexConnected(s) : s.providers.some(provider =>
    provider.id === 'yandex' && (provider.status === 'connected' || provider.hasSecret)));
  const yandexAccount = useApp(s => source === 'yandex' ? s.providers.find(provider => provider.id === 'yandex')?.account : undefined);
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<RecommendationState | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const available = source !== 'yandex' || yandex;
  const key = JSON.stringify([source, source === 'own' ? savedTrackCount : source === 'online' ? !!savedTrackCount : yandexAccount,
    source === 'yandex' ? null : wave?.mood, source === 'yandex' ? null : wave?.diversity, source === 'yandex' ? null : wave?.mode]);

  useEffect(() => {
    if (!loaded || !online || !available || recommendations.get(source)?.key === key) return;
    const abort = new AbortController();
    const tracks = useApp.getState().tracks;
    void fetchHomeRecommendations(source, tracks, wave, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      const next = { key, result, failed: false };
      if (result.tracks.length) recommendations.set(source, next);
      setState(next);
    }).catch(() => {
      if (!abort.signal.aborted) setState({ key, result: null, failed: true });
    });
    return () => abort.abort();
  }, [source, loaded, online, available, key, refresh]);

  const label = tr('Для тебя', 'For you');
  const sourceLabel = source === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music')
    : source === 'online' ? tr('Онлайн-радио', 'Online radio') : tr('Моя коллекция', 'My library');
  const cached = recommendations.get(source);
  const current = state?.key === key ? state : cached?.key === key ? cached : null;
  const result = available ? current?.result ?? (source !== 'yandex' ? cached?.result : null) : null;
  const loading = available && online && !current;

  const play = async (selection: HomeRecommendations, index: number, key: string) => {
    setPending(key);
    const context = { type: 'library' as const, id: `home-recommendations:${selection.kind}`, label };
    const playerState = useApp.getState().player;
    const currentTrackId = playerState.queue[playerState.index]?.trackId;
    const isCurrent = (id: string | null) => !!id && id === currentTrackId && playerState.context?.id === context.id &&
      playerState.status !== 'idle';
    try {
      if (selection.kind === 'own') {
        if (isCurrent(selection.tracks[index].id)) {
          await controller.resume();
          return;
        }
        await controller.playTracks(selection.tracks.map((track) => track.id), index, context);
        return;
      }
      const player = selection.kind === 'online' ? publicPlayer : catalogPlayer;
      const tracks = selection.kind === 'online' ? selection.tracks.map(asCatalog) : selection.tracks.map((track) => ({
        ...track, libraryTrackId: track.libraryTrackId ?? null, artists: track.artists?.filter(artist => artist.id) ?? [], albumId: null, explicit: false,
      }));
      if (isCurrent(player.known(tracks[index]))) {
        await controller.resume();
        return;
      }
      await player.play(tracks, index, context);
      if (player.state.error) throw new Error(player.state.error);
    } catch (error) {
      useApp.getState().toast((error as Error).message, 'error');
    } finally {
      setPending(null);
    }
  };

  return (
    <section className="section home-for-you" aria-labelledby="home-for-you-title" data-source={source}>
      <div className="section-head">
        <h2 className="section-title" id="home-for-you-title">{label}</h2>
        <a href="#/wave" aria-label={`${tr('Источник «Моей волны»', 'My Wave source')}: ${sourceLabel}`}>{sourceLabel} <ArrowUpRight size={14} aria-hidden="true" /></a>
      </div>
      {result?.tracks.length ? (
        <div className="home-for-you-grid">
          {result.tracks.map((track, index) => {
            const key = itemKey(track);
            const artists = 'audioProvider' in track ? publicTrackArtistLinks(track)
              : 'externalId' in track ? yandexRecommendationArtists(track) : trackArtistLinks(track);
            const provider = 'audioProvider' in track ? SOURCE_LABEL[track.source] : '';
            return (
              <ListeningSpotlight key={key} className={`home-for-you-track${index === 0 ? ' home-for-you-lead' : ''}`}>
                <Cover url={track.coverUrl} seed={track.album || key} />
                <span className="home-for-you-copy">
                  <strong className="ellipsis">{track.title}</strong>
                  {(artists.length > 0 || provider) && <span className="ellipsis">
                    {artists.map(({ name, href }, i) => <span key={href}>{i > 0 && ', '}<a href={href}>{name}</a></span>)}
                    {provider && (artists.length ? ` · ${provider}` : provider)}
                  </span>}
                </span>
                <button className="home-for-you-play" type="button"
                  aria-label={`${tr('Слушать', 'Play')} ${track.title}${track.artist ? `, ${track.artist}` : ''}`}
                  aria-busy={pending === key} disabled={pending !== null} onClick={() => void play(result, index, key)}>
                  <Play size={16} weight="fill" aria-hidden="true" />
                </button>
              </ListeningSpotlight>
            );
          })}
        </div>
      ) : <div className="home-for-you-empty" role="status">
        <span>{!available ? tr('Подключите Яндекс Музыку, чтобы увидеть рекомендации.', 'Connect Yandex Music to see your recommendations.')
          : !online ? tr('Подборка появится, когда будет доступно подключение.', 'Your recommendations will be available when you reconnect.')
          : loading ? tr('Подбираем музыку…', 'Finding music…')
          : current?.failed ? tr('Не удалось загрузить рекомендации.', 'Could not load recommendations.')
          : source === 'online' && !savedTrackCount ? tr('Послушайте несколько треков, чтобы появились рекомендации.', 'Play a few tracks to get recommendations.')
          : source === 'own' && !savedTrackCount ? tr('Добавьте музыку в медиатеку, чтобы получить подборку.', 'Add music to your library to get recommendations.')
          : tr('Пока нет подходящих треков.', 'No matching tracks yet.')}</span>
        {!available ? <a href="#/sources">{tr('Подключить', 'Connect')}</a>
          : online && !loading && current?.failed ? <button className="btn btn-ghost btn-sm" type="button" onClick={() => setRefresh((value) => value + 1)}>{tr('Повторить', 'Retry')}</button> : null}
      </div>}
    </section>
  );
}
