import SpotlightCard, { type SpotlightCardProps } from './react-bits/SpotlightCard.tsx';
import { useReducedMotion } from './common.tsx';

export function ListeningSpotlight(props: SpotlightCardProps) {
  const reduced = useReducedMotion();
  return <SpotlightCard {...props}
    className={`listening-spotlight ${props.className ?? ''}`}
    spotlightColor="color-mix(in srgb, rgb(var(--art)), var(--accent) 45%)"
    intensity={0.14} borderGlow={0.34} proximity={0} flare={false} disabled={reduced} />;
}
