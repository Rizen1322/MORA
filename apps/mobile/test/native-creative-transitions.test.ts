import { expect, it } from 'vitest';
import { mixNowJSON, planJSON } from '../src/native-preparation-core.ts';
import { DEFAULT_AUTOMIX_SETTINGS } from '../../../packages/core/src/types.ts';
import { creativePair, creativeTrack } from '../../../packages/core/test/creative-fixtures.ts';
import { DJ_LAB_STYLES } from '../../../packages/core/src/plan/dj-lab.ts';
import { CREATIVE_TRANSITION_STYLES, planCreativeTransition } from '../../../packages/core/src/plan/creative.ts';
import { creativeFinalists } from '../../../packages/core/src/plan/creative-selection.ts';
import { planToArmed } from '../../../packages/core/src/engine/arm.ts';

it('makes DJ Lab Director transitions available to native preparation without vocal stems', () => {
  const validDj = new Set<string>(DJ_LAB_STYLES.map((s) => s.id));
  const validLegacy = new Set<string>(CREATIVE_TRANSITION_STYLES.map((s) => s.id));
  for (const { id } of CREATIVE_TRANSITION_STYLES) {
    const c = creativePair(id), base = planCreativeTransition(c.from, c.to, c.settings, id)!;
    const selected = creativeFinalists([base], { ...c.from, id: `A_${id}` }, c.to, c.settings, null)[0];
    const djStyle = (selected.debug.djLab as { style?: string } | undefined)?.style;
    const legStyle = (selected.debug.creative as { style?: string } | undefined)?.style;
    if (selected !== base) {
      expect((djStyle && validDj.has(djStyle)) || (legStyle && validLegacy.has(legStyle)), id).toBe(true);
    }
    expect(selected.vocalA || selected.vocalB || selected.voiceEcho, id).toBeFalsy();
    const armed = planToArmed(selected, 48000, 'A', 'B');
    expect(armed.planId).toBe(selected.id);
  }
});

it('selects the new recipes through the actual native planJSON entry point', () => {
  const c = creativePair('echo-adaptive');
  let selected = false;
  for (let i = 0; i < 8 && !selected; i++) {
    const result = JSON.parse(planJSON(JSON.stringify({ a: { ...c.from, id: `A${i}` }, b: c.to, settings: c.settings, sampleRate: 48000 })));
    expect(result.transition.planId).toBe(result.plan.id);
    selected = !!result.plan.debug.creativeSelection;
  }
  expect(selected).toBe(true);
  const result = JSON.parse(planJSON(JSON.stringify({ a: c.from, b: c.to, settings: { ...c.settings, entryMode: 'preserve' }, sampleRate: 48000 })));
  expect(result.plan.debug.creativeSelection).toBeUndefined();
});

it('supports preferredStyle override in planJSON and bar-aligned mixNowJSON', () => {
  const c = creativePair('echo-adaptive');
  const planned = JSON.parse(planJSON(JSON.stringify({
    a: c.from,
    b: c.to,
    settings: c.settings,
    preferredStyle: 'spotify-4bar-s-drop',
    sampleRate: 48000,
  })));
  expect(planned.plan.debug.djLab?.style).toBe('spotify-4bar-s-drop');
  expect(planned.transition.planId).toBe(planned.plan.id);

  const pos = 32.0;
  const mixNow = JSON.parse(mixNowJSON(JSON.stringify({
    a: c.from,
    b: c.to,
    settings: { ...c.settings, mixOnNext: false },
    position: pos,
    catchUp: true,
    preferredStyle: 'club-beatmatch-blend',
    sampleRate: 48000,
  })));
  expect(mixNow.plan.debug.mixNow).toBe(true);
  expect(mixNow.plan.debug.requested).toBe(true);
  expect(mixNow.plan.debug.djLab?.style).toBe('club-beatmatch-blend');
  expect(mixNow.plan.aExit).toBeGreaterThanOrEqual(pos - 0.25);
  expect(mixNow.plan.aExit).toBeLessThanOrEqual(pos + 12);
  expect(mixNow.transition.planId).toBe(mixNow.plan.id);
  expect(typeof mixNow.gainDb).toBe('number');
});

it('respects disabled styles on Next and the stretch limit on a manually selected gate', () => {
  const { from: a, settings } = creativePair('echo-adaptive');
  const next = (preferredStyle: string, bpm: number, disabledDjStyles: string[]) =>
    JSON.parse(mixNowJSON(JSON.stringify({
      a, b: creativeTrack('B', bpm), position: 32, preferredStyle, sampleRate: 48000,
      settings: { ...settings, maxStretchPercent: 4, disabledDjStyles },
    }))).plan;
  const classic = 'club-beatmatch-blend';
  expect(next(classic, 120, [classic]).debug.djLab).toBeUndefined();
  const gate = next('beat-gate-beat-first', 132, []);
  expect(gate.debug.djLab?.style).toBe('beat-gate-beat-first');
  expect(gate.tempoB).toEqual([[0, 1]]);
});

it.each(['a', 'b'] as const)('checks the %s mixing permission even for a warm native pair', blocked => {
  const { from, to, settings } = creativePair('echo-adaptive');
  const pair = { a: { ...from, id: 'policy-a-' + blocked }, b: { ...to, id: 'policy-b-' + blocked }, settings, sampleRate: 48000 };
  const makePlan = () => JSON.parse(planJSON(JSON.stringify(pair))).plan;
  const first = makePlan();
  expect(first.method).not.toBe('gapless');
  pair[blocked].mixingAllowed = false;
  expect(makePlan().method).toBe('gapless');
  pair[blocked].mixingAllowed = true;
  expect(makePlan().id).toBe(first.id);
});

it('keeps the automatic pair plan when a manual override is used once', () => {
  const c = creativePair('echo-adaptive');
  const pair = {
    a: { ...c.from, id: 'consistent-a' },
    b: { ...c.to, id: 'consistent-b' },
    settings: c.settings,
    sampleRate: 48000,
  };
  const pairInput = JSON.stringify(pair);
  const first = JSON.parse(planJSON(pairInput));
  const override = JSON.parse(planJSON(JSON.stringify({
    ...pair,
    preferredStyle: first.plan.debug.djLab?.style === 'club-beatmatch-blend' ? 'spotify-4bar-s-drop' : 'club-beatmatch-blend',
  })));
  expect(override.plan.id).not.toBe(first.plan.id);
  const second = JSON.parse(planJSON(pairInput));
  expect(first.plan.debug.djLab?.style).toBeDefined();
  expect(second.plan.id).toBe(first.plan.id);
  expect(second.plan.debug.djLab?.style).toBe(first.plan.debug.djLab?.style);
});

it.each([
  ['dry-phrase-cut', 0, 0],
  ['pickup-answer-cut', 1.5, 0.5],
] as const)('arms %s with the expected entry and pickup on the native bridge', (preferredStyle, audibleStart, pickup) => {
  const a = creativeTrack('phrase-a'), b = creativeTrack('phrase-b');
  b.analysis!.audibleStart = audibleStart;
  const sampleRate = 48000;
  const { plan, transition } = JSON.parse(planJSON(JSON.stringify({
    a, b, settings: { ...DEFAULT_AUTOMIX_SETTINGS, entryMode: 'preserve' }, preferredStyle, sampleRate,
  })));
  expect(plan.debug.djLab?.style).toBe(preferredStyle);
  expect(transition.planId).toBe(plan.id);
  expect(transition.entryFrame).toBe(Math.round(audibleStart * sampleRate));
  expect(transition.swapFrame - transition.bDelayFrames).toBe(Math.round(pickup * sampleRate));
});

it('keeps consecutive album tracks gapless even when a DJ style is preferred', () => {
  const c = creativePair('echo-adaptive');
  const input = JSON.stringify({
    a: { ...c.from, album: 'Album', albumArtist: 'Artist', trackNo: 1 },
    b: { ...c.to, album: 'Album', albumArtist: 'Artist', trackNo: 2 },
    settings: { ...c.settings, respectAlbums: true },
    preferredStyle: 'spotify-4bar-s-drop',
    position: 32,
    sampleRate: 48000,
  });
  expect(JSON.parse(planJSON(input)).plan.method).toBe('gapless');
  expect(JSON.parse(mixNowJSON(input)).plan.debug.djLab).toBeUndefined();
});

it('uses only measured loudness for plain crossfade without changing gain or timing', () => {
  const { from, to, settings } = creativePair('echo-adaptive');
  const run = (partial: boolean, enabled: boolean) => {
    const track = (item: typeof from) => partial ? { ...item, analysis: { loudness: item.analysis!.loudness } } : item;
    return JSON.parse(planJSON(JSON.stringify({ a: track(from), b: track(to), sampleRate: 48000,
      settings: { ...settings, enabled: false, crossfadeEnabled: enabled, fallbackSeconds: 6, loudnessTarget: -16 } }))).plan;
  };
  for (const enabled of [true, false]) {
    const full = run(false, enabled);
    expect(run(true, enabled)).toMatchObject({ method: enabled ? 'crossfade' : 'gapless', gainA: full.gainA, gainB: full.gainB, duration: full.duration });
  }
});
