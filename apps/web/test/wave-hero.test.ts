import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const h = vi.hoisted(() => ({
  app: { player: { context: null as { type: string } | null, status: 'playing', waveLoading: false, waveLoadingSource: null as 'own' | 'yandex' | 'online' | null, error: null }, order: [] as string[], providers: [] },
  radio: { active: false, loading: false },
}));
vi.mock('../src/store/app.ts', () => ({ controller: { subscribe: vi.fn() }, trackOf: vi.fn(), useApp: Object.assign((select: any) => select(h.app), { subscribe: vi.fn() }) }));
vi.mock('../src/lib/radio.ts', () => ({ startRadio: vi.fn(), useRadio: () => h.radio }));
vi.mock('../src/components/HomeForYou.tsx', () => ({ HomeForYou: () => null }));
vi.mock('../src/components/RadioTuning.tsx', () => ({ RadioTuning: () => null }));
vi.mock('../src/components/YandexWaveTuning.tsx', () => ({ YandexWaveTuning: () => null }));
vi.mock('../src/components/ImportActions.tsx', () => ({ ImportActions: () => null }));
vi.mock('../src/components/common.tsx', () => ({
  Cover: () => null,
  Swap: () => null,
  useReducedMotion: () => false,
}));
import { WaveHero } from '../src/pages/Home.tsx';

beforeEach(() => {
  h.app.player.context = { type: 'online-radio' };
  h.app.player.status = 'playing';
  h.app.order = ['liked-track'];
  h.radio.active = false;
});

describe('home radio playback control', () => {
  it('shows a reset control for a paused artist station only', () => {
    h.app.player.status = 'paused';
    h.app.player.context = { type: 'online-radio', ...{ label: 'Радио: DVRST' } };
    const html = renderToStaticMarkup(createElement(WaveHero));
    expect(html).toContain('В стиле: DVRST');
    expect(html).toContain('Вернуться к обычной');
    h.app.player.context = { type: 'online-radio', ...{ label: 'Онлайн-радио · Моя волна' } };
    expect(renderToStaticMarkup(createElement(WaveHero))).not.toContain('wave-focus');
  });
  it.each(['playing', 'buffering', 'paused'])('recognizes native online radio while %s without a browser radio session', status => {
    h.app.player.status = status;
    const html = renderToStaticMarkup(createElement(WaveHero));
    expect(html).toContain(status === 'paused' ? 'Продолжить' : 'Пауза');
    expect(html).not.toContain('Слушать волну');
    expect(html).toContain('Онлайн-радио');
    expect(html).toContain('class="icon-btn home-wave-settings" href="#/wave"');
  });

  it('offers to start the selected Wave source when another playback context is active', () => {
    h.app.player.context = { type: 'playlist' };
    const html = renderToStaticMarkup(createElement(WaveHero));
    expect(html).toContain('Моя коллекция');
    expect(html).toContain('Слушать волну');
    expect(html).not.toContain('Пауза');
  });

  it('does not mark Yandex wave busy while online radio is loading', () => {
    h.app.player.context = null;
    h.app.player.waveLoading = true;
    h.app.player.waveLoadingSource = 'online';
    h.app.providers = [{ id: 'yandex', status: 'connected' }] as any;
    const html = renderToStaticMarkup(createElement(WaveHero));
    expect(html).not.toContain('Подбираю…');
  });
});
