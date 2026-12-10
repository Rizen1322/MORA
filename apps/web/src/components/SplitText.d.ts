import type { ComponentType, CSSProperties, JSX } from 'react';
import type { gsap } from 'gsap';

declare const SplitText: ComponentType<{
  text: string;
  className?: string;
  delay?: number;
  duration?: number;
  ease?: string | ((progress: number) => number);
  splitType?: string;
  from?: gsap.TweenVars;
  to?: gsap.TweenVars;
  threshold?: number;
  rootMargin?: string;
  textAlign?: CSSProperties['textAlign'];
  tag?: keyof JSX.IntrinsicElements;
  staggerFrom?: 'start' | 'center' | 'edges' | 'random' | 'end' | number | [number, number];
  mask?: boolean;
  effect?: 'rise' | 'fade' | 'blur' | 'flip' | 'pop' | 'skew' | 'wave';
  trigger?: 'view' | 'load' | 'hover' | 'click';
  loop?: boolean;
  loopDelay?: number;
  hoverEffect?: 'none' | 'lift' | 'wave';
  color?: string;
  accentColor?: string;
  respectSystemMotion?: boolean;
  onLetterAnimationComplete?: () => void;
}>;

export default SplitText;
