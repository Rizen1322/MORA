import { releaseWaveformAnalyser, retainWaveformAnalyser } from '../audio/desktop-engine.ts';
import { controller } from '../store/app.ts';

/** Audio-reactive scenes render only while visible, playing or settling. */
export function visualFrames(el: HTMLElement, draw: (now: number, dt: number) => void, fps: number, idleFps: number) {
  let visible = false, enabled = true, live = true, disposed = false, playing = controller.state.status === 'playing', retained = false;
  let raf = 0, last = 0, settleUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const canDraw = () => !disposed && enabled && visible && !document.hidden;
  const schedule = (delay = 0) => {
    if (!canDraw() || raf || timer !== undefined) return;
    if (delay < 4) raf = requestAnimationFrame(frame);
    else timer = setTimeout(() => {
      timer = undefined;
      if (canDraw()) raf = requestAnimationFrame(frame);
    }, delay);
  };
  const invalidate = (settleMs = 0) => {
    if (settleMs > 0) settleUntil = Math.max(settleUntil, performance.now() + settleMs);
    schedule();
  };
  function frame(now: number) {
    raf = 0;
    if (!canDraw()) return;
    const moving = playing && live;
    const interval = 1000 / (moving ? fps : idleFps);
    if (last && now - last < interval - 2) {
      schedule(interval - (now - last) - 8);
      return;
    }
    draw(now, last ? Math.min(.25, (now - last) / 1000) : interval / 1000);
    last = now;
    if (moving || now < settleUntil) schedule(interval - 12);
    else last = 0;
  }
  const sync = () => {
    const wanted = canDraw() && playing && live;
    if (wanted !== retained) {
      retained = wanted;
      if (wanted) retainWaveformAnalyser();
      else releaseWaveformAnalyser();
    }
    if (canDraw()) schedule();
    else {
      cancelAnimationFrame(raf); raf = 0;
      clearTimeout(timer); timer = undefined;
      last = 0;
    }
  };
  const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
  observer.observe(el);
  document.addEventListener('visibilitychange', sync);
  const unsubscribe = controller.subscribe(state => {
    const next = state.status === 'playing';
    if (next === playing) return;
    playing = next;
    if (!playing && live) invalidate(900);
    sync();
  });
  return {
    invalidate,
    setLive(value: boolean) {
      live = value;
      if (!live) settleUntil = 0;
      sync();
    },
    setEnabled(value: boolean) { enabled = value; sync(); },
    dispose() {
      disposed = true; sync();
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
      unsubscribe();
    },
  };
}
