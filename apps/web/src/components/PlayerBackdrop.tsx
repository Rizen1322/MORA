import { useEffect, useRef, useState } from 'react';
import { useApp } from '../store/app.ts';
import { startBackdropCanvas } from '../lib/backdrop-canvas.ts';
import { useReducedMotion } from './common.tsx';
import { BackdropMotion } from '../lib/backdrop-motion.ts';
import type { BackdropStyle } from '../lib/player-custom.ts';
import { visualFrames } from '../lib/visual-frames.ts';
import { artColors } from '../lib/color.ts';
import Aurora from './react-bits/Aurora.tsx';

/**
 * Full-player backdrop: the current cover, shrunk to a few pixels so only its
 * colours remain, flowing like liquid under the content (WebGL shader). The real
 * output spectrum drives it: bass breathes the zoom and brightness, onsets
 * flash, mids stir the flow. During an AutoMix blend it melts from A's cover
 * into B's at the blend's own pace; a plain skip crossfades in about a second.
 * Writes `--beat` (0..1) on the parent for the CSS cover pulse. Lazy three.js,
 * 30 fps, low internal resolution, stops while hidden. Reduced motion uses
 * the player's artwork-coloured CSS gradient without creating a renderer.
 */
export function PlayerBackdrop({ cover, next, k = 0, reaction = 65, suspended = false }: { cover: string | null; next?: string | null; k?: number; reaction?: number; suspended?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const props = useRef({ cover, next, k, reaction });
  const redraw = useRef<(settle?: number) => void>(() => {});
  const enable = useRef<(enabled: boolean) => void>(() => {});
  const isSuspended = useRef(suspended);
  isSuspended.current = suspended;
  props.current = { cover, next, k, reaction };
  const reduced = useReducedMotion();
  const graphics=useApp(s=>s.settings?.ui.graphics??'auto');
  const theme = useApp(s => s.settings?.ui.theme);
  useEffect(() => {
    const el = host.current;
    const player = el?.parentElement;
    if (!el || !player || reduced) return;
    let disposed = false;
    let cleanup = () => {};
    let software: ReturnType<typeof startBackdropCanvas>;
    const useFallback=()=>{
      if (disposed || software) return;
      software = startBackdropCanvas(el, player, () => props.current.reaction / 65);
      redraw.current = () => software?.invalidate();
      enable.current = value => software?.setEnabled(value);
      enable.current(!isSuspended.current);
    };
    if(graphics==='canvas'){useFallback();return ()=>{disposed=true;software?.dispose();};}
    void import('three').then((T) => {
      if (disposed) return;
      let renderer: InstanceType<typeof T.WebGLRenderer>;
      try { renderer = new T.WebGLRenderer({ alpha: false, antialias: false, powerPreference: 'low-power' }); }
      catch { useFallback();return; }
      renderer.domElement.className='backdrop-webgl-canvas';
      renderer.setPixelRatio(0.5); // the image is soft by design; few pixels are enough
      el.appendChild(renderer.domElement);

      // Covers become 24×24 textures: stretched with linear filtering they are pure colour fields.
      const textures = new Map<string, InstanceType<typeof T.Texture>>();
      const fallback = () => {
        const art = getComputedStyle(document.documentElement).getPropertyValue('--art').trim() || '28 74 52';
        // Same size as a loaded cover: three.js allocates texture storage once.
        const c = Object.assign(document.createElement('canvas'), { width: 24, height: 24 });
        const g = c.getContext('2d')!;
        g.fillStyle = `rgb(${art})`; g.fillRect(0, 0, 24, 24);
        g.fillStyle = 'rgb(18 92 62)'; g.fillRect(12, 0, 12, 12); g.fillRect(0, 12, 12, 12);
        return c;
      };
      const texture = (url: string | null) => {
        const key = url ?? '';
        let t = textures.get(key);
        if (t) return t;
        const canvas = fallback();
        t = new T.CanvasTexture(canvas);
        t.wrapS = t.wrapT = T.MirroredRepeatWrapping;
        t.colorSpace = T.SRGBColorSpace;
        textures.set(key, t);
        if (url) {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.referrerPolicy = 'no-referrer';
          img.onload = () => {
            if (disposed || textures.get(key) !== t) return;
            const small = Object.assign(document.createElement('canvas'), { width: 24, height: 24 });
            const g = small.getContext('2d')!;
            g.drawImage(img, 0, 0, 24, 24);
            // Auto-exposure: dark covers keep their hues instead of turning the stage black.
            const d = g.getImageData(0, 0, 24, 24);
            const lum = (i: number) => (0.299 * d.data[i] + 0.587 * d.data[i + 1] + 0.114 * d.data[i + 2]) / 255;
            const ls: number[] = [];
            for (let i = 0; i < d.data.length; i += 4) ls.push(lum(i));
            ls.sort((x, y) => x - y);
            const gain = Math.min(4, Math.max(1, 0.5 / Math.max(0.02, ls[Math.floor(ls.length * 0.9)])));
            for (let i = 0; i < d.data.length; i += 4) {
              const l = lum(i) * 255;
              for (let ch = 0; ch < 3; ch++) d.data[i + ch] = Math.max(0, Math.min(255, (l + (d.data[i + ch] - l) * 1.4) * gain));
            }
            g.putImageData(d, 0, 0);
            t!.image = small;
            t!.needsUpdate = true;
            redraw.current();
          };
          img.src = url;
        }
        return t;
      };

      const material = new T.ShaderMaterial({
        uniforms: {
          texA: { value: texture(props.current.cover) }, texB: { value: texture(props.current.cover) }, fade: { value: 0 },
          time: { value: Math.random() * 50 }, bass: { value: 0 }, mid: { value: 0 }, kick: { value: 0 }, aspect: { value: 1 }, tint: { value: new T.Color(0.11, 0.29, 0.2) },
        },
        vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader: `precision highp float;
          uniform sampler2D texA; uniform sampler2D texB; uniform float fade; uniform float time;
          uniform float bass; uniform float mid; uniform float kick; uniform float aspect; uniform vec3 tint;
          varying vec2 vUv;
          float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
          float noise(vec2 p) {
            vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
            return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
          }
          vec3 cover(vec2 q) { return mix(texture2D(texA, q).rgb, texture2D(texB, q).rgb, fade); }
          void main() {
            vec2 p = (vUv - .5) * vec2(aspect, 1.0);
            // Two-step domain warp: slow liquid flow, stirred harder by the mids.
            vec2 w = vec2(noise(p * 1.3 + time * .06), noise(p * 1.3 - time * .05 + 7.3));
            vec2 w2 = vec2(noise(p * 2.2 + w * 1.8 + time * .09), noise(p * 2.0 - w * 1.6 - time * .08 + 3.1));
            float zoom = 1.25 - bass * .14 - kick * .08;
            float a = time * .025;
            vec2 q = mat2(cos(a), -sin(a), sin(a), cos(a)) * (p + (w2 - .5) * (.7 + mid * .5)) / zoom;
            vec3 c = cover(q * .55 + .5);
            vec3 c2 = cover(q.yx * .8 + .5 + (w - .5) * .3);
            c = mix(c, c2, .4);
            float l = dot(c, vec3(.299, .587, .114));
            c = mix(vec3(l), c, 1.3);                     // keep the colours rich
            // Dark covers still get light: a drifting mint/art glow that pumps with the bass.
            float glow = noise(p * 1.1 - time * .07 + 11.0);
            c += mix(vec3(.12, .42, .29), tint, .5) * (.05 + glow * .1 + bass * .22 + kick * .3);
            c *= .78 + bass * .3 + kick * .4;
            // Keep bright sleeves below the luminance of foreground controls.
            c = clamp(c, vec3(0.0), vec3(.31));
            c *= 1.0 - smoothstep(.1, 1.45, length(p * vec2(.75, 1.0)));
            gl_FragColor = vec4(c, 1.0);
          }`,
      });
      const scene = new T.Scene();
      const geometry = new T.PlaneGeometry(2, 2);
      scene.add(new T.Mesh(geometry, material));
      const camera = new T.Camera();

      const lv = new BackdropMotion();
      const view = { a: props.current.cover, b: undefined as string | null | undefined, f: 0 };
      let lastBeat = -1, tintWait = 0;
      let resizeRaf = 0, viewW = 0, viewH = 0;

      const frame = (dt: number) => {
        const gain = props.current.reaction / 65;
        if (gain) lv.sample(performance.now(), dt);
        // Cover flow: follow an AutoMix blend exactly, otherwise crossfade on change.
        const { cover: cur, next: nxt, k } = props.current;
        if (nxt !== undefined && nxt !== cur) {
          view.a = cur; view.b = nxt; view.f = Math.min(1, Math.max(0, k));
        } else if (view.a !== cur) {
          if (view.b !== cur) { view.b = cur; view.f = 0; }
          view.f = Math.min(1, view.f + dt / 1.1);
          if (view.f >= .999) { view.a = cur; view.b = undefined; view.f = 0; }
        } else if (view.b !== undefined) {
          view.f = Math.max(0, view.f - dt / 1.1);
          if (view.f === 0) view.b = undefined;
        }
        const u = material.uniforms;
        tintWait -= dt;
        if (tintWait <= 0) {
          const art = getComputedStyle(document.documentElement).getPropertyValue('--art').trim().split(' ').map(Number);
          if (art.length === 3 && art.every(Number.isFinite)) u.tint.value.setRGB(art[0] / 255, art[1] / 255, art[2] / 255);
          tintWait = .5;
        }
        u.texA.value = texture(view.a);
        u.texB.value = texture(view.b === undefined ? view.a : view.b);
        u.fade.value = view.f;
        u.time.value += dt * .7;
        u.bass.value = Math.min(1, lv.bass * 1.6 * gain); u.mid.value = Math.min(1, lv.mid * gain); u.kick.value = Math.min(1, lv.kick * gain);
        const beat = Math.round(lv.pulse(gain) * 100) / 100;
        if (textures.size > 6) for (const [key, tex] of textures) {
          if (tex !== u.texA.value && tex !== u.texB.value) { textures.delete(key); tex.dispose(); }
          if (textures.size <= 6) break;
        }
        if (beat !== lastBeat) { player.style.setProperty('--beat', String(beat)); lastBeat = beat; }
        renderer.render(scene, camera);
      };
      const frames = visualFrames(el, (_, dt) => frame(dt), 30, 12);
      const refresh = (settle = 0) => { tintWait = 0; frames.invalidate(settle); };
      redraw.current = refresh;
      enable.current = frames.setEnabled;
      frames.setEnabled(!isSuspended.current);
      const failed = () => { frames.setEnabled(false); useFallback(); };
      const lost=(event:Event)=>{event.preventDefault();failed();};
      const restored=()=>{software?.dispose();software=undefined;redraw.current=refresh;enable.current=frames.setEnabled;frames.setEnabled(!isSuspended.current);resize();};
      renderer.debug.onShaderError=failed;
      const resize = () => {
        if (resizeRaf) return;
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          if (disposed || software) return;
          const { width, height } = el.getBoundingClientRect();
          const w = Math.max(1, Math.round(width)), h = Math.max(1, Math.round(height));
          // A canvas resize clears the drawing buffer. Keep its CSS size at 100% and
          // repaint in the same frame so dragging the window never shows a black flash.
          if (w !== viewW || h !== viewH) {
            viewW = w; viewH = h;
            const scale = Math.min(1, 1500 / Math.max(w, h));
            renderer.setSize(Math.round(w * scale), Math.round(h * scale), false);
          }
          material.uniforms.aspect.value = w / h;
          if (!document.hidden && !isSuspended.current) frame(0);
        });
      };
      const ro = new ResizeObserver(resize);
      renderer.domElement.addEventListener('webglcontextlost',lost);renderer.domElement.addEventListener('webglcontextrestored',restored);
      ro.observe(el);
      resize();
      cleanup = () => {
        frames.dispose(); cancelAnimationFrame(resizeRaf); ro.disconnect();
        renderer.domElement.removeEventListener('webglcontextlost',lost);renderer.domElement.removeEventListener('webglcontextrestored',restored);
        textures.forEach((t) => t.dispose()); geometry.dispose(); material.dispose(); renderer.dispose(); renderer.forceContextLoss();
        renderer.domElement.remove();
        player.style.removeProperty('--beat');
      };
    }).catch(useFallback);
    return () => { disposed = true; redraw.current = () => {}; enable.current = () => {}; cleanup(); software?.dispose(); };
  }, [reduced,graphics]);
  useEffect(() => { redraw.current(1500); }, [cover, next, reaction, theme]);
  useEffect(() => { enable.current(!suspended); }, [suspended]);
  return <div className="fp-backdrop" ref={host} aria-hidden="true" />;
}

const AURORA_PALETTE: Awaited<ReturnType<typeof artColors>> = [[69, 150, 128], [20, 54, 60]];

function AuroraBackdrop({ cover, next, blend }: { cover?: string | null; next?: string | null; blend: number }) {
  const [palettes, setPalettes] = useState([AURORA_PALETTE, AURORA_PALETTE]);
  useEffect(() => {
    let active = true;
    const current = cover ? artColors(cover).catch(() => AURORA_PALETTE) : Promise.resolve(AURORA_PALETTE);
    const upcoming = next && next !== cover ? artColors(next).catch(() => AURORA_PALETTE) : current;
    void Promise.all([current, upcoming]).then((colors) => { if (active) setPalettes(colors); });
    return () => { active = false; };
  }, [cover, next]);

  const stops = palettes[0].map((rgb, i) => {
    const channels = rgb.map((value, channel) => Math.round(value + (palettes[1][i][channel] - value) * blend));
    return `rgb(${channels.join(', ')})`;
  });
  return <Aurora className="fp-aurora" colorStops={[stops[1], stops[0], stops[1]]} height={0.57} blend={0.72}
    speed={0.65} opacity={0.72} dpr={0.75} intro={false} mouseInteraction={false} respectSystemMotion={false} />;
}

/** Lightweight compositor layers share the same audio envelopes as the shader. */
export function LayeredBackdrop({ mode, cover, next, k, reaction, suspended }: {
  mode: Exclude<BackdropStyle, 'shader'>; cover?: string | null; next?: string | null; k: number; reaction: number; suspended: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const graphics = useApp(s => s.settings?.ui.graphics ?? 'auto');
  useEffect(() => {
    const el = host.current;
    const player = el?.parentElement;
    if (!el || !player || reduced || !reaction || suspended) return;
    const motion = new BackdropMotion();
    const bars = el.querySelectorAll<HTMLElement>('.fp-spectrum i');
    const frames = visualFrames(el, (now, dt) => {
      motion.sample(now, dt);
      const pulse = motion.pulse(reaction / 65);
      el.style.setProperty('--backdrop-pulse', pulse.toFixed(3));
      player.style.setProperty('--beat', pulse.toFixed(3));
      bars.forEach((bar, i) => bar.style.setProperty('--band', Math.min(1, motion.bands[i] * reaction / 48).toFixed(3)));
    }, 30, 12);
    return () => {
      frames.dispose();
      el.style.removeProperty('--backdrop-pulse');
      player.style.removeProperty('--beat');
      bars.forEach(bar => bar.style.removeProperty('--band'));
    };
  }, [mode, reaction, reduced, suspended]);
  return <div ref={host} className="fp-layered-backdrop" data-mode={mode} aria-hidden="true">
    {mode === 'cover' && <div className="fp-cover-field">
      {cover && <img src={cover} alt="" decoding="async" />}
      {next && next !== cover && <img className="fp-cover-incoming" src={next} alt="" decoding="async" style={{ opacity: k }} />}
    </div>}
    <div className="fp-backdrop-aura" />
    {mode === 'aurora' && !reduced && !suspended && graphics !== 'canvas' && <AuroraBackdrop cover={cover} next={next} blend={k} />}
    {mode === 'spectrum' && <div className="fp-spectrum">{Array.from({ length: 16 }, (_, i) => <i key={i} />)}</div>}
  </div>;
}
