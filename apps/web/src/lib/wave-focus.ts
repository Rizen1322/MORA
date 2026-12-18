import type { PlayContext } from './queue-types.ts';
import type { NativeRadioConfig } from './native-mix.ts';

export function waveFocus(context?: PlayContext | null) {
  if (!context || context.room || !['online-radio', 'yandex-wave'].includes(context.type)) return null;
  const label = context.label ?? '';
  const artist = /^(?:В стиле|Радио): (.+)$/.exec(label)?.[1];
  const track = /^Похожее на «(.+)»$/.exec(label)?.[1];
  if (artist || context.id?.startsWith('artist:')) return { kind: 'artist', name: artist };
  if (track || context.id?.startsWith('track:')) return { kind: 'track', name: track };
  return null;
}

export function stationContext(station: NativeRadioConfig, context?: PlayContext | null, previous?: PlayContext | null): PlayContext | null {
  const id = station.yandexSeed;
  if (station.kind === 'yandex' && id) {
    if (context?.id === id && waveFocus(context)?.name) return context;
    if (previous?.id === id && waveFocus(previous)?.name) return previous;
    return { type: 'yandex-wave', id, label: waveFocus(context)?.name ? context!.label :
      id.startsWith('artist:') ? 'Волна по артисту' : 'Волна по треку' };
  }
  if (station.kind === 'online' && station.anchor && station.seed && !waveFocus(context) &&
      (!context || context.label === 'Онлайн-радио · Моя волна')) {
    return { type: 'online-radio', label: station.seed.title ? 'Похожее на «' + station.seed.title + '»' : 'Радио: ' + station.seed.artist };
  }
  return context ?? null;
}
