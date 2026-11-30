import { expect, it } from 'vitest';
import { planJSON } from '../src/native-preparation-core.ts';
import { creativePair } from '../../../packages/core/test/creative-fixtures.ts';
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
