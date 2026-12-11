import { create } from 'zustand';
import { useApp } from '../store/app.ts';
import { desktop } from './desktop.ts';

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

const useWaveSelection = create(() => ({ source: savedSource() }));

function selectWaveSource(source: WaveSource): void {
  useWaveSelection.setState({ source });
  try { localStorage.setItem(STORAGE_KEY, source); } catch { /* selection still works in memory */ }
}

export function useWaveSource(): [WaveSource, (source: WaveSource) => void] {
  const selected = useWaveSelection((s) => s.source);
  const active = useApp((s) => sourceOf(s.player.context?.type));
  return [selected ?? active ?? 'own', selectWaveSource];
}
