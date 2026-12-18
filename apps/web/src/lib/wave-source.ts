import { waveFocus } from './wave-focus.ts';
import { create } from 'zustand';
import { useApp } from '../store/app.ts';
import { desktop } from './desktop.ts';
import { useSpotifyConnected } from './spotify-connection.ts';
import { isYandexConnected } from './yandex-connection.ts';

export type MoraWaveSource = 'own' | 'yandex' | 'online';
export type WaveSource = MoraWaveSource | 'spotify';

const STORAGE_KEY = 'mora.wave.source';

function savedSource(): WaveSource | null {
  try {
    const source = localStorage.getItem(STORAGE_KEY);
    return source === 'own' || source === 'yandex' || source === 'online' || (source === 'spotify' && desktop?.openSpotifyUrl) ? source : null;
  } catch {
    return null;
  }
}

function sourceOf(context: string | undefined): WaveSource | null {
  switch (context) {
    case 'wave': return 'own';
    case 'yandex-wave': return 'yandex';
    case 'online-radio': return 'online';
    default: return null;
  }
}

const useWaveSelection = create(() => ({ source: savedSource(), overrideFor: '' }));

export function yandexWaveAvailable(state: ReturnType<typeof useApp.getState>): boolean {
  return isYandexConnected(state) || !desktop && state.providers.some(provider =>
    provider.id === 'yandex' && provider.hasSecret && provider.status === 'error');
}

function selectWaveSource(source: WaveSource, overrideFor: string): void {
  useWaveSelection.setState({ source, overrideFor });
  try { localStorage.setItem(STORAGE_KEY, source); } catch { /* selection still works in memory */ }
}

export function useWaveSource(): [WaveSource, (source: WaveSource) => void] {
  const selected = useWaveSelection((s) => s.source);
  const context = useApp((s) => s.player.context);
  const active = sourceOf(context?.type);
  const focusKey = waveFocus(context) ? context?.id || context?.label || '' : '';
  const overrideFor = useWaveSelection(s => s.overrideFor);
  const yandex = useApp(isYandexConnected);
  const spotify = useSpotifyConnected();
  const available = (source: WaveSource | null): boolean =>
    source === 'yandex' ? !desktop || yandex : source === 'spotify' ? spotify : source !== null;
  const preferred = focusKey && focusKey !== overrideFor && active && available(active) ? active : selected;
  return [preferred && available(preferred) ? preferred : active && available(active) ? active : 'own',
    source => selectWaveSource(source, focusKey)];
}
