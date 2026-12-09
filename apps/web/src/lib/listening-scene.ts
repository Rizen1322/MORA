import {
  AmbientLight, BufferAttribute, BufferGeometry, Color, Curve, DirectionalLight, Group, Mesh,
  MeshPhysicalMaterial, PerspectiveCamera, PMREMGenerator, Scene, TubeGeometry, Vector3, WebGLRenderer,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { controller } from '../store/app.ts';
import { AudibleMotion, audibleDelay } from './audible-motion.ts';
import { visualFrames } from './visual-frames.ts';

export type SceneKind = 'home' | 'signal';
export type ListeningScene = { setLive: (value: boolean, immediate?: boolean) => void; dispose: () => void };
const TAU = Math.PI * 2;

function castLoop() {
  const around = 148, cross = 36;
  const positions: number[] = [], colors: number[] = [], faces: number[] = [];
  for (let i = 0; i <= around; i++) {
    const angle = i / around * TAU;
    const body = 1.15 + .22 * Math.cos(3 * angle - .6);
    for (let j = 0; j <= cross; j++) {
      const ring = j / cross * TAU + angle * 2;
      const flutes = .020 * Math.cos(9 * ring - 5 * angle);
      const girth = .29 + .065 * Math.cos(3 * angle + .2) + flutes;
      const radius = body + girth * Math.cos(ring);
      positions.push(radius * Math.cos(angle), radius * Math.sin(angle), girth * Math.sin(ring) + .36 * Math.sin(2 * angle - .35));
      const polish = .82 + flutes * 4 + .11 * Math.sin(2 * angle + ring);
      colors.push(polish, polish, polish);
      if (i < around && j < cross) {
        const a = i * (cross + 1) + j, b = a + cross + 1;
        faces.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geo.setAttribute('color', new BufferAttribute(new Float32Array(colors), 3));
  geo.setIndex(faces);
  geo.computeVertexNormals();
  return geo;
}

class SignalThread extends Curve<Vector3> {
  constructor(private offset: number) { super(); }
  override getPoint(t: number, target = new Vector3()) {
    const x = (t - .5) * 5.2;
    const envelope = Math.pow(Math.sin(Math.PI * t), 1.3);
    const turn = t * TAU * 1.28 + this.offset * .43;
    const center = .42 * Math.sin(t * TAU * 1.5 - .7) * envelope;
    return target.set(x, center + Math.sin(turn) * this.offset * envelope * .15, Math.cos(turn) * this.offset * envelope * .21);
  }
}

export function createListeningScene(host: HTMLDivElement, kind: SceneKind): ListeningScene | null {
  let renderer: WebGLRenderer;
  try { renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' }); }
  catch { return null; }

  const signal = kind === 'signal';
  const scene = new Scene();
  const camera = new PerspectiveCamera(35, 1, .1, 35);
  const group = new Group();
  scene.add(group, new AmbientLight(0xc9f0e2, .82));
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  const pmrem = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const environment = pmrem.fromScene(room, .04);
  scene.environment = environment.texture;
  scene.environmentIntensity = .92;
  room.dispose();
  pmrem.dispose();

  const keyLight = new DirectionalLight(0xe4fff9, 3.2);
  keyLight.position.set(-2.5, 3, 5);
  const rimLight = new DirectionalLight(0xc6f5ff, 2.4);
  rimLight.position.set(3.2, -1.6, -2);
  scene.add(keyLight, rimLight);

  const meshes = signal ? Array.from({ length: 15 }, (_, index) => {
    const offset = index - 7;
    const geometry = new TubeGeometry(new SignalThread(offset), 76, .027 + .007 * (1 - Math.abs(offset) / 7), 7, false);
    return new Mesh(geometry, new MeshPhysicalMaterial({ metalness: .48, roughness: .27, clearcoat: .44 }));
  }) : [new Mesh(castLoop(), new MeshPhysicalMaterial({
    metalness: .66, roughness: .29, clearcoat: .55, clearcoatRoughness: .25, vertexColors: true,
  }))];
  group.add(...meshes);

  const canvas = renderer.domElement;
  canvas.className = 'listening-webgl';
  host.appendChild(canvas);
  const motion = new AudibleMotion();
  let bins = new Float32Array(1024);
  let waveform = new Float32Array(2048);
  let live = false, phase = 0, pose = 0, bass = 0, level = 0, lost = false;
  const baseColor = new Color();
  const silver = new Color(0xe5fff5);
  const tint = () => {
    baseColor.set(getComputedStyle(host).getPropertyValue('--accent').trim() || '#4ade9a');
    meshes.forEach(({ material }, i) => {
      material.color.copy(baseColor).lerp(silver, signal ? .10 + (i % 5) * .11 : .25);
    });
  };
  const frames = visualFrames(host, (now, dt) => {
    const analyser = live && controller.state.status === 'playing' ? controller.analyser : null;
    if (analyser) {
      if (waveform.length !== analyser.fftSize) {
        bins = new Float32Array(analyser.fftSize / 2);
        waveform = new Float32Array(analyser.fftSize);
      }
      analyser.getFloatFrequencyData(bins);
      analyser.getFloatTimeDomainData(waveform);
      motion.update(bins, waveform, analyser.context.sampleRate, analyser.fftSize, dt, now / 1000, audibleDelay(analyser.context, now));
    }
    const moving = live && controller.state.status === 'playing';
    if (moving) phase += dt;
    pose += (Number(moving) - pose) * (1 - Math.exp(-dt / (moving ? .42 : .11)));
    if (!moving && pose < .025) pose = 0;
    const followSound = 1 - Math.exp(-dt / .075);
    bass += ((analyser ? motion.bass : 0) - bass) * followSound;
    level += ((analyser ? motion.level : 0) - level) * followSound;
    group.rotation.set(
      (signal ? -.20 : -.41) + pose * Math.sin(phase * .59) * (signal ? .13 : .20),
      (signal ? -.20 : .31) + pose * Math.sin(phase * .48) * (signal ? .19 : .38),
      (signal ? -.12 : -.31) + pose * Math.sin(phase * .38) * .11,
    );
    group.scale.setScalar(1 + bass * (signal ? .035 : .06));
    if (signal) {
      meshes.forEach((thread, index) => {
        const flow = pose * Math.sin(phase * 1.06 + index * .3);
        thread.scale.y = 1 + .13 * flow + level * .18;
        thread.scale.z = 1 + .13 * flow + bass * .27;
        thread.rotation.x = flow * .13;
      });
    } else {
      keyLight.position.x = -2.5 + 2.4 * pose * Math.sin(phase * .42);
    }
    renderer.render(scene, camera);
    if (!lost) host.dataset.renderer = 'webgl';
  }, 40, 16);

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    const horizontal = (signal ? 2.92 : 1.8) / camera.aspect;
    const vertical = signal ? 1.98 : 1.65;
    camera.position.z = .72 + Math.max(horizontal, vertical) / Math.tan(camera.fov * Math.PI / 360);
    camera.position.y = signal ? -.14 : 0;
    camera.updateProjectionMatrix();
    frames.invalidate();
  };
  const onContextLost = (event: Event) => {
    event.preventDefault();
    lost = true;
    delete host.dataset.renderer;
    frames.setEnabled(false);
  };
  const onContextRestored = () => {
    lost = false;
    frames.setEnabled(true);
    frames.invalidate();
  };
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);
  const bounds = new ResizeObserver(resize);
  bounds.observe(host);
  const refresh = () => { tint(); frames.invalidate(); };
  const palette = new MutationObserver(refresh);
  palette.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'data-mora-personalized'] });
  const appearance = document.getElementById('mora-custom-player-css');
  if (appearance) palette.observe(appearance, { childList: true, subtree: true, characterData: true });
  tint();
  resize();

  return {
    setLive(value, immediate = false) {
      if (immediate) pose = bass = level = 0;
      const settle = live && !value && !immediate;
      live = value;
      frames.setLive(value);
      frames.invalidate(settle ? 470 : 0);
    },
    dispose() {
      frames.dispose();
      bounds.disconnect();
      palette.disconnect();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      meshes.forEach(({ geometry, material }) => { geometry.dispose(); material.dispose(); });
      environment.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      delete host.dataset.renderer;
    },
  };
}
