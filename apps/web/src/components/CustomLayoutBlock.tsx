import { useT } from '../i18n/index.ts';
import type { CustomBlock } from '../lib/player-custom.ts';

export function CustomLayoutBlock({ block, onNavigate }: { block: CustomBlock; onNavigate?: () => void }) {
  const { tr } = useT();
  return (
    <section className="mora-custom-block" data-custom-block={block.id} aria-label={block.title || undefined}>
      {block.title && <h2>{block.title}</h2>}
      {block.text && <p>{block.text}</p>}
      {block.href && <a className="link" href={block.href} onClick={onNavigate}>{tr('Открыть раздел', 'Open section')}</a>}
    </section>
  );
}
