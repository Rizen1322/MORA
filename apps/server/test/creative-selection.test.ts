import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { creativeFinalists } from '../src/creative-selection.ts';
import { creativePair } from '../../../packages/core/test/creative-fixtures.ts';
import { CREATIVE_TRANSITION_STYLES, DJ_LAB_STYLES, planCreativeTransition, type TransitionPlan } from '@automix/core';
import * as core from '@automix/core';
import { AutoMixService } from '../src/automix.ts';
import { kvSet, openDb } from '../src/db.ts';
import type { Library, TrackRow } from '../src/library.ts';
import type { AnalysisService } from '../src/analysis.ts';

it('routes eligible pairs through DJ Lab Director with history rotation and preserves baseline fallback', () => {
  const validDjStyles = new Set<string>(DJ_LAB_STYLES.map((s) => s.id));
  const legacyStyles = new Set<string>(CREATIVE_TRANSITION_STYLES.map((s) => s.id));
  for (const { id } of CREATIVE_TRANSITION_STYLES) {
    const c = creativePair(id);
    const baseline = { ...planCreativeTransition(c.from, c.to, c.settings, id)!, id: 'ordinary', debug: { processingAllowed: true } };
    const result = creativeFinalists([baseline], { ...c.from, id: `A_${id}` }, c.to, c.settings, null);
    if (result[0] !== baseline) {
      expect(result[1]).toBe(baseline);
      expect(result[0].vocalA || result[0].vocalB || result[0].voiceEcho).toBeFalsy();
      expect(result[0].debug.renderCheck).toMatchObject({ skipped: 'pcm-not-ready' });
      const djStyle = (result[0].debug.djLab as { style?: string } | undefined)?.style;
      const legStyle = (result[0].debug.creative as { style?: string } | undefined)?.style;
      expect((djStyle && validDjStyles.has(djStyle)) || (legStyle && legacyStyles.has(legStyle))).toBe(true);
    }
  }
});

it('preserves album joins, reviewed plans, disabled mixing, preserved intros and unavailable analyses', () => {
  const c = creativePair('echo-adaptive'), p = planCreativeTransition(c.from, c.to, c.settings, c.style)!;
  for (const base of [{ ...p, method: 'gapless' }, { ...p, debug: { processingAllowed: false } },
    { ...p, debug: { reviewedTransition: {} } }] as TransitionPlan[]) {
    const plans = [base]; expect(creativeFinalists(plans, c.from, c.to, c.settings, null)).toBe(plans);
  }
  for (const settings of [{ ...c.settings, enabled: false }, { ...c.settings, djPhrasing: false }, { ...c.settings, entryMode: 'preserve' as const }, { ...c.settings, style: 'smooth' as const }]) {
    const plans = [p]; expect(creativeFinalists(plans, c.from, c.to, settings, null)).toBe(plans);
  }
  const plans = [p]; expect(creativeFinalists(plans, { ...c.from, analysis: null }, c.to, c.settings, null)).toBe(plans);
});

it('honors manual classic blends but keeps reviewed joins and automatic EQ settings', () => {
  const c = creativePair('echo-adaptive');
  const settings = { ...c.settings, eqHandoff: false };
  const base = planCreativeTransition(c.from, c.to, c.settings, c.style)!;
  const plans = [base];
  expect(creativeFinalists(plans, c.from, c.to, settings, null)).toBe(plans);
  const pick = () => creativeFinalists(plans, c.from, c.to, settings, null, [], 'club-beatmatch-blend');
  const [chosen] = pick();
  expect(chosen.debug.djLab).toMatchObject({ style: 'club-beatmatch-blend' });
  expect(chosen.debug.renderCheck).toMatchObject({ skipped: 'pcm-not-ready' });
  expect(chosen.automation.map(l => l.lane)).toEqual(['gain', 'gain']);
  base.debug.reviewedTransition = {};
  expect(pick()).toBe(plans);
});

it('uses the recipes in desktop planning and rechecks a cached unchecked recipe once PCM is requested', async () => {
  vi.stubEnv('AUTOMIX_DESKTOP', '1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-recipes-')), db = openDb(dir);
  try {
    const c = creativePair('echo-adaptive');
    const library = { get: (id: string) => ({ id, duration: c.from.duration, content_hash: id, provider: 'local', album: '', artist: '', album_artist: '', track_no: null, disc_no: null } as TrackRow), mixingPolicy: new Map([['local', true]]) } as unknown as Library;
    const service = new AutoMixService(db, library, { get: (hash: string) => hash === 'B' ? c.to.analysis : c.from.analysis, prioritize: vi.fn() } as unknown as AnalysisService);
    // Older automatic choices contain the previous beatmatch automation.
    const hash = core.fnv1a;
    const legacy = vi.spyOn(core, 'fnv1a').mockImplementation(value =>
      hash(value.replace(/transition-styles-[^|]+/, 'transition-styles-16-pro-dj-v9')));
    try {
      service.plan('legacy', 'B');
      expect(service.plan('legacy', 'B').cached).toBe(true);
    } finally { legacy.mockRestore(); }
    expect(service.plan('legacy', 'B').cached).toBe(false);
    expect(service.plan('legacy', 'B').cached).toBe(true);
    let from = '', result;
    for (let i = 0; i < 12; i++) {
      from = `A${i}`; result = service.plan(from, 'B');
      if (result.plan.debug.creativeSelection) break;
    }
    expect(result!.plan.debug.creativeSelection).toBeDefined();
    expect(service.plan(from, 'B').cached).toBe(true);
    const read = vi.fn(async () => null);
    // Album playback overrides a cached mix even for missing album tags, without poisoning the cache.
    const album = await service.planChecked(from, 'B', read, undefined, true);
    expect(album.plan.method).toBe('gapless');
    expect(album.pending).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    const checked = await service.planChecked(from, 'B', read);
    expect(read).toHaveBeenCalled(); expect(checked.plan.id).toBe(result!.plan.id);
    const render = vi.spyOn(core, 'chooseByRender');
    try {
      const pcm = { sampleRate: 48000, L: new Float32Array(16), R: new Float32Array(16) };
      const ready = async () => ({ pcm, start: 0 });
      let release!: (span: Awaited<ReturnType<typeof ready>>) => void;
      const delayed = new Promise<Awaited<ReturnType<typeof ready>>>(resolve => { release = resolve; });
      const timeout = await service.planChecked(from, 'B', () => delayed);
      expect(timeout.plan.debug.renderCheck).toMatchObject({ skipped: 'render-timeout' });
      release(await ready());
      await Promise.resolve();
      expect(render).not.toHaveBeenCalled();
      render.mockRejectedValueOnce(new Error('render unavailable'));
      const failed = await service.planChecked(from, 'B', ready);
      expect(failed.plan.debug.renderCheck).toMatchObject({ skipped: 'render-failed' });
      expect(service.plan(from, 'B').plan.debug.renderCheck).toMatchObject({ skipped: 'render-failed' });
      render.mockResolvedValueOnce({ ...failed.plan, debug: { ...failed.plan.debug, renderCheck: { selected: 'baseline' } } });
      const recovered = await service.planChecked(from, 'B', ready);
      expect(recovered.plan.debug.renderCheck).toMatchObject({ selected: 'baseline' });
      expect((await service.planChecked(from, 'B', ready)).cached).toBe(true);
      expect(render).toHaveBeenCalledTimes(2);
    } finally { render.mockRestore(); }

    await service.preplan('A99', 'B');
    expect(service.plan('A99', 'B').cached).toBe(true);

    const style = 'club-beatmatch-blend';
    const next = () => service.requested('A99', 'B', 32, false, style);
    expect(next().debug.djLab).toMatchObject({ style, directorReasons: ['выбрано вручную'] });
    kvSet(db, 'settings', { version: 2, automix: { disabledDjStyles: [style] } });
    expect(next().debug.djLab).toBeUndefined();
  } finally {
    db.close(); vi.unstubAllEnvs();
    if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('mora-recipes-')) throw Error('Unexpected cleanup path');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('accepts tempo_bridge/phrase_cut baselines and seeds DJ history from transition_log across restarts', () => {
  const c = creativePair('echo-adaptive');
  const base = { ...planCreativeTransition(c.from, c.to, c.settings, c.style)!, method: 'tempo_bridge' as const, debug: { processingAllowed: true } };
  const picked = creativeFinalists([base], c.from, c.to, c.settings, null, []);
  expect(picked[0].debug.djLab).toBeDefined();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-djlog-')), db = openDb(dir);
  try {
    const library = { get: (id: string) => ({ id, duration: c.from.duration, content_hash: id, provider: 'local', album: '', artist: '', album_artist: '', track_no: null, disc_no: null } as TrackRow), mixingPolicy: new Map([['local', true]]) } as unknown as Library;
    const analysisSvc = { get: (hash: string) => hash === 'B' ? c.to.analysis : c.from.analysis, prioritize: vi.fn() } as unknown as AnalysisService;

    const first = new AutoMixService(db, library, analysisSvc);
    const loopPlan = { ...base, id: 'logged-loop-1', debug: { processingAllowed: true, djLab: { style: 'fakeout-drop-swap', name: 'Фейкаут-дроп', category: 'new' } } };
    first.log({ plan: loopPlan, outcome: { natural: true } });

    const restarted = new AutoMixService(db, library, analysisSvc);
    const planned = restarted.plan('A1', 'B').plan;
    const style = (planned.debug.djLab as { style?: string } | undefined)?.style;
    if (style) {
      expect(['fakeout-drop-swap']).not.toContain(style);
    }
  } finally {
    db.close();
    if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('mora-djlog-')) throw Error('Unexpected cleanup path');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps the exact DJ style when planChecked re-verifies an unchecked cached pair after going back 1 track', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-stay-')), db = openDb(dir);
  try {
    const c = creativePair('echo-adaptive');
    const aRow = { id: 'STAY_A', duration: c.from.duration, content_hash: 'STAY_A', provider: 'local', album: '', artist: '', album_artist: '', track_no: null, disc_no: null } as TrackRow;
    const bRow = { id: 'STAY_B', duration: c.to.duration, content_hash: 'STAY_B', provider: 'local', album: '', artist: '', album_artist: '', track_no: null, disc_no: null } as TrackRow;
    const library = { get: (id: string) => (id === 'STAY_B' ? bRow : aRow), mixingPolicy: new Map([['local', true]]) } as unknown as Library;
    const analysisSvc = { get: (hash: string) => (hash === 'STAY_B' ? c.to.analysis : c.from.analysis), prioritize: vi.fn() } as unknown as AnalysisService;
    const service = new AutoMixService(db, library, analysisSvc);

    // 1. Preplan / unchecked cache entry (simulating initial transition before PCM verify)
    await service.preplan('STAY_A', 'STAY_B');
    const initial = service.plan('STAY_A', 'STAY_B').plan;
    const initialStyle = (initial.debug.djLab as { style?: string } | undefined)?.style;
    expect(initialStyle).toBeDefined();

    // 2. Simulate user listening to that transition and logging it, then going 1 track back
    service.log({ plan: initial, outcome: { natural: true } });
    const rechecked = await service.planChecked('STAY_A', 'STAY_B', async () => null);
    const recheckedStyle = (rechecked.plan.debug.djLab as { style?: string } | undefined)?.style;
    expect(recheckedStyle).toBe(initialStyle);
  } finally {
    db.close();
    if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('mora-stay-')) throw Error('Unexpected cleanup path');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
