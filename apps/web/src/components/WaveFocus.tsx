import { XCircle } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { resetRadio } from '../lib/radio.ts';
import type { PlayContext } from '../lib/queue-types.ts';
import { useWaveSource } from '../lib/wave-source.ts';
import { waveFocus } from '../lib/wave-focus.ts';
import './WaveFocus.css';

export function WaveFocus({ context, busy }: { context: PlayContext | null; busy: boolean }) {
  const { tr } = useT();
  const [, selectSource] = useWaveSource();
  const focus = waveFocus(context);
  if (!focus || !context) return null;
  const artist = focus.kind === 'artist';
  const label = focus.name
    ? (artist ? tr('В стиле: ', 'In the style of: ') : tr('По треку: ', 'Based on: ')) + focus.name
    : artist ? tr('Волна по артисту', 'Artist radio') : tr('Волна по треку', 'Track radio');
  const reset = tr('Вернуться к обычной «Моей волне»', 'Return to My Wave');
  function clear() {
    const kind = context?.type === 'yandex-wave' ? 'yandex' : 'online';
    selectSource(kind);
    void resetRadio(kind);
  }
  return <button type="button" className="wave-focus" disabled={busy} onClick={clear}
    title={label + ' · ' + reset} aria-label={label + '. ' + reset}>
    <span>{label}</span><XCircle weight="fill" size={20} aria-hidden="true" />
  </button>;
}
