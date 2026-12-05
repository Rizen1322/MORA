import { SpinnerGap, X } from '@phosphor-icons/react';
import { catalogPlayer, useCatalogPlayback } from '../store/catalog.ts';
import '../styles/catalog.css';

export function CatalogPlaybackNotice() {
  const state = useCatalogPlayback();
  if (state.phase === 'idle' && !state.error) return null;
  return <div className={`catalog-playback-notice ${state.error ? 'error' : ''}`} role={state.error ? 'alert' : 'status'}>
    {!state.error && <SpinnerGap className="catalog-spin" size={20} />}
    <span>{state.error ?? `${state.phase === 'starting' ? 'Готовлю к воспроизведению' : 'Готовлю следующую песню'}: ${state.title}`}</span>
    <button className="icon-btn" aria-label={state.error ? 'Закрыть сообщение' : 'Отменить подготовку очереди'} onClick={() => state.error ? catalogPlayer.dismissError() : catalogPlayer.cancel()}><X size={18} /></button>
  </div>;
}
