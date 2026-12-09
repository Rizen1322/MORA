import { useEffect, useId, useRef } from 'react';
import { useReducedMotion } from './common.tsx';
import { useApp } from '../store/app.ts';
import type { ListeningScene, SceneKind } from '../lib/listening-scene.ts';
import './ListeningSculpture.css';

function SculptureStill({ kind }: { kind: SceneKind }) {
  const gradient = useId();
  return (
    <svg className="listening-still" viewBox="0 0 360 224" focusable="false">
      <defs>
        <linearGradient id={gradient} x1="13%" y1="8%" x2="83%" y2="94%">
          <stop offset="0" stopColor="var(--accent)" />
          <stop offset=".25" stopColor="color-mix(in srgb, var(--accent) 25%, white)" />
          <stop offset=".49" stopColor="var(--accent)" />
          <stop offset=".68" stopColor="color-mix(in srgb, var(--accent) 45%, #0c2123)" />
          <stop offset=".88" stopColor="color-mix(in srgb, var(--accent) 57%, white)" />
          <stop offset="1" stopColor="var(--accent)" />
        </linearGradient>
      </defs>
      {kind === 'home' ? <>
        <path d="M75 132 C46 78 106 26 160 49 C199 66 206 15 255 50 C305 86 301 135 261 153 C220 172 226 198 180 198 C138 198 145 171 112 157 C97 153 85 148 75 132Z" fill="none" stroke="#142924" strokeOpacity=".43" strokeWidth="33" transform="translate(2 8)" />
        <path d="M75 132 C46 78 106 26 160 49 C199 66 206 15 255 50 C305 86 301 135 261 153 C220 172 226 198 180 198 C138 198 145 171 112 157 C97 153 85 148 75 132Z" fill="none" stroke={`url(#${gradient})`} strokeWidth="32" />
        <path d="M74 123 C52 80 110 30 157 55 C199 74 209 23 254 57 C298 89 292 130 259 146 C216 169 220 189 181 191 C146 194 147 165 114 151 C95 144 81 140 74 123Z" fill="none" stroke="#e9fff7" strokeOpacity=".55" strokeWidth="1.5" />
      </> : Array.from({ length: 10 }, (_, i) => <path key={i}
        d={`M18 ${135 - i * 4} C92 ${19 + i * 8}, 113 ${178 - i * 16}, 178 ${99 + i * 4} S258 ${59 + i * 12}, 342 ${105 - i * 3}`}
        fill="none" stroke={`url(#${gradient})`} strokeWidth={2 + i * .12} strokeOpacity={.55 + i * .045} strokeLinecap="round" />)}
    </svg>
  );
}

export function ListeningSculpture({ kind, playing, className }: { kind: SceneKind; playing: boolean; className: string }) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<ListeningScene | null>(null);
  const reduced = useReducedMotion();
  const graphics = useApp(s => s.settings?.ui.graphics ?? 'auto');
  const covered = useApp(s => s.fullPlayer);
  const live = playing && !reduced;
  const liveRef = useRef(live);
  liveRef.current = live;

  useEffect(() => {
    const element = host.current;
    if (!element || graphics === 'canvas' || covered) return;
    let disposed = false;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void import('../lib/listening-scene.ts').then(({ createListeningScene }) => {
        if (disposed) return;
        scene.current = createListeningScene(element, kind);
        scene.current?.setLive(liveRef.current);
      }).catch(() => { /* The SVG remains visible if WebGL or its module is unavailable. */ });
    });
    observer.observe(element);
    return () => {
      disposed = true;
      observer.disconnect();
      scene.current?.dispose();
      scene.current = null;
    };
  }, [covered, graphics, kind]);

  useEffect(() => { scene.current?.setLive(live, reduced); }, [live, reduced]);
  return <div ref={host} className={`listening-sculpture ${className}`} data-scene={kind} aria-hidden="true"><SculptureStill kind={kind} /></div>;
}
