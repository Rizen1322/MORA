import DriftWall from './DriftWall.jsx';
import { crate } from './records.ts';
import Heatwave from './Heatwave.jsx';
import ParticleText from './ParticleText.jsx';

const palette = ['#151515', '#252525', '#383838', '#545454', '#727272'];
const wallCovers = crate.flatMap(pick => pick.cover ? [{ image: pick.cover }] : []);

export function CoverWall({ reduced }: { reduced: boolean }) {
  return <div className="ob-wall-slot"><DriftWall className="ob-wall" items={wallCovers} columns={4} tileWidth={154} tileHeight={154}
    gap={13} radius={6} tilt={12} turn={-17} roll={-9} perspective={1000} depth={76} speed={15}
    variance={.28} dim={.91} fade={.51} overlayColor="#090909" grayscale decorative paused={reduced} /></div>;
}

export function StippleGradient({ reduced }: { reduced: boolean }) {
  return <Heatwave className="ob-heatwave" colors={palette} source="right" tilt={-24} spacing={.84} spread={1.6} stretch={1.12}
    heat={.64} sharpness={.63} fill={.34} haze={.32} shimmer={.21} speed={.38} grain={.045} fade={.48} opacity={.55}
    mouseInteraction={false} mouseStrength={.37} clickWave={false} intro={false} paused={reduced} dpr={.85} aria-hidden="true" />;
}

export function StippleType({ reduced }: { reduced: boolean }) {
  return <div className="ob-wordmark"><h1 tabIndex={-1} data-ob-heading aria-label="MORA">
    <span aria-hidden="true" className={reduced ? '' : 'ob-wordmark-fallback'}>MORA</span></h1>
    {!reduced && <div aria-hidden="true" className="ob-particle-wrap"><ParticleText className="ob-particles" text="MORA" align="left" color="#f7f7f7" highlightColor="#c8c8c8"
      particleSize={2.25} density={3} shape="square" intro="spiral" scatter={85} gatherDuration={870} stagger={180}
      pointerRepel={49} repelRadius={110} idleDrift={0} clickBurst burstStrength={.55} glow={false}
      fontSize="clamp(3rem, 10.1vw, 9.5rem)" fontWeight={850} fontFamily="'Unbounded Variable', sans-serif" /></div>}
  </div>;
}
