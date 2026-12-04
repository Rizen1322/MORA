import type { CustomBlock } from '../lib/player-custom.ts';

export function CustomLayoutBlock({ block, onNavigate }: { block: CustomBlock; onNavigate?: () => void }) {
  return (
    <section className="mora-custom-block" data-custom-block={block.id} aria-label={block.title || undefined}>
      {block.title && <h2>{block.title}</h2>}
      {block.text && <p>{block.text}</p>}
      {block.href && <a className="link" href={block.href} onClick={onNavigate}>Открыть раздел</a>}
    </section>
  );
}
