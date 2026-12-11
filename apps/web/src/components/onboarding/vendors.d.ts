declare module '*Heatwave.jsx' {
  import type { ComponentType, HTMLAttributes } from 'react';
  const Heatwave: ComponentType<HTMLAttributes<HTMLDivElement> & {
    colors: string[]; source: string; tilt: number; spacing: number; spread: number; stretch: number; heat: number; sharpness: number;
    fill: number; haze: number; shimmer: number; speed: number; grain: number; fade: number; opacity: number; mouseInteraction: boolean;
    mouseStrength: number; clickWave: boolean; intro: boolean; paused: boolean; dpr: number;
  }>;
  export default Heatwave;
}
declare module '*ParticleText.jsx' {
  import type { ComponentType } from 'react';
  const ParticleText: ComponentType<{
    className: string; text: string; align: 'left' | 'center'; color: string; highlightColor: string; particleSize: number; density: number; shape: string;
    intro: string; scatter: number; gatherDuration: number; stagger: number; pointerRepel: number; repelRadius: number; idleDrift: number;
    clickBurst: boolean; burstStrength: number; glow: boolean; fontSize: string; fontWeight: number; fontFamily: string;
  }>;
  export default ParticleText;
}
declare module '*DriftWall.jsx' {
  import type { ComponentType } from 'react';
  const DriftWall: ComponentType<{
    className: string; items: { image: string }[]; columns: number; tileWidth: number; tileHeight: number;
    gap: number; radius: number; tilt: number; turn: number; roll: number; perspective: number; depth: number;
    speed: number; variance: number; dim: number; fade: number; overlayColor: string; grayscale: boolean;
    decorative: boolean; paused: boolean;
  }>;
  export default DriftWall;
}
