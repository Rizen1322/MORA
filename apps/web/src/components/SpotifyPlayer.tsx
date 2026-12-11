import { useEffect } from 'react';
import { ArrowSquareOut, Pause, Play, SkipBack, SkipForward, SpeakerHigh, SpeakerSlash } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { desktop } from '../lib/desktop.ts';
import { fmtTime } from '../lib/format.ts';
import { spotifyCommand, syncSpotifyPosition, useSpotifyPlayback } from '../lib/spotify-player.ts';
import { Cover } from './common.tsx';
import { CompactToggle } from './Player.tsx';
import './spotify-player.css';

export function SpotifyPlayer({ compact }: { compact: boolean }) {
  const { tr } = useT();
  const { playback, volume, busy } = useSpotifyPlayback();
  const track = playback?.track_window.current_track;
  const paused = playback?.paused ?? true;
  const duration = Math.max(0, playback?.duration ?? 0);
  const position = Math.min(duration, playback?.position ?? 0);
  useEffect(() => {
    if (paused) return;
    const timer = window.setInterval(() => { void syncSpotifyPosition(); }, 1000);
    return () => clearInterval(timer);
  }, [paused]);
  return <footer className={compact ? 'mini-player spotify-dock' : 'player-bar spotify-dock'} aria-label={tr('Плеер Spotify', 'Spotify player')}>
    <div className="spotify-now">
      <a href="#/sources/spotify" aria-label={tr('Открыть раздел Spotify', 'Open Spotify section')} onClick={() => {
        if (document.documentElement.classList.contains('compact')) void desktop?.setCompact(false);
      }}>
        <Cover url={track?.album.images[0]?.url} seed={track?.id ?? 'spotify'} size={44} />
      </a>
      <div className="spotify-now-info">
        <strong className="ellipsis">{track?.name ?? (busy ? tr('Подключаем Spotify…', 'Connecting Spotify…') : 'Spotify')}</strong>
        <span className="small muted ellipsis">{track ? `${track.artists.map(artist => artist.name).join(', ')} · Spotify` : ''}</span>
      </div>
      {track && <button className="icon-btn spotify-dock-external" aria-label={tr('Открыть трек в Spotify', 'Open track in Spotify')}
        onClick={() => void desktop?.openSpotifyUrl?.(`https://open.spotify.com/track/${track.id}`).catch(() => {})}><ArrowSquareOut size={16} /></button>}
    </div>
    <div className="spotify-transport">
      <div className="spotify-transport-buttons">
        <button className="icon-btn" disabled={!track || busy} aria-label={tr('Предыдущий трек', 'Previous track')} onClick={() => void spotifyCommand('prev')}><SkipBack size={18} weight="fill" /></button>
        <button className="btn btn-primary btn-sm spotify-toggle" disabled={!track || busy} aria-label={paused ? tr('Воспроизвести', 'Play') : tr('Пауза', 'Pause')} onClick={() => void spotifyCommand('toggle')}>
          {paused ? <Play size={18} weight="fill" /> : <Pause size={18} weight="fill" />}
        </button>
        <button className="icon-btn" disabled={!track || busy} aria-label={tr('Следующий трек', 'Next track')} onClick={() => void spotifyCommand('next')}><SkipForward size={18} weight="fill" /></button>
      </div>
      <div className="spotify-position">
        <span className="tnum">{fmtTime(position / 1000)}</span>
        <input type="range" min={0} max={duration || 1} step={1000} value={position} disabled={!duration || busy}
          aria-label={tr('Позиция в треке', 'Seek track position')} aria-valuetext={fmtTime(position / 1000)}
          onChange={event => {
            const position = Number(event.currentTarget.value);
            if (playback) useSpotifyPlayback.setState({ playback: { ...playback, position } });
          }}
          onPointerUp={event => void spotifyCommand('seek', Number(event.currentTarget.value))}
          onKeyUp={event => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
              void spotifyCommand('seek', Number(event.currentTarget.value));
            }
          }} />
        <span className="tnum">{fmtTime(duration / 1000)}</span>
      </div>
    </div>
    <div className="spotify-volume">
      <button className="icon-btn" disabled={!track} aria-label={volume ? tr('Выключить звук', 'Mute') : tr('Включить звук', 'Unmute')} onClick={() => void spotifyCommand('volume', volume ? 0 : 0.7)}>
        {volume ? <SpeakerHigh size={19} /> : <SpeakerSlash size={19} />}
      </button>
      <input type="range" min={0} max={1} step={0.05} value={volume} disabled={!track}
        aria-label={tr('Громкость Spotify', 'Spotify volume')} onChange={event => void spotifyCommand('volume', Number(event.currentTarget.value))} />
      {desktop && <CompactToggle />}
    </div>
  </footer>;
}
