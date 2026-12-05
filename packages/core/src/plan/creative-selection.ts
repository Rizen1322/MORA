import { CREATIVE_TRANSITION_STYLES, planCreativeTransition } from './creative.ts';
import { chooseDjLabTransition, type DjLabStyleId } from './dj-lab.ts';
import { fnv1a } from './planner.ts';
import { ratingBias, type RatingStats } from './feedback.ts';
import type { AutoMixSettings, PlannerTrack, TransitionPlan } from '../types.ts';

/** Preserve manual/album choices; route eligible pairs through the 15-style Club DJ Director, falling back cleanly if unsuitable. */
export function creativeFinalists(
  plans: TransitionPlan[],
  a: PlannerTrack,
  b: PlannerTrack,
  settings: AutoMixSettings,
  feedback: RatingStats | null,
  history: DjLabStyleId[] = [],
  preferredStyle?: DjLabStyleId,
): TransitionPlan[] {
  const base = plans[0];
  if (
    !base ||
    !settings.enabled ||
    base.debug.processingAllowed === false ||
    (!preferredStyle && (
      settings.djPhrasing === false ||
      settings.entryMode === 'preserve' ||
      settings.style === 'smooth' ||
      base.debug.reviewedTransition ||
      base.vocalA ||
      base.vocalB ||
      !['crossfade', 'beatmatch_blend', 'echo_out', 'drop_mix', 'tempo_bridge', 'phrase_cut'].includes(base.method)
    ))
  ) {
    return plans;
  }

  const floor = feedback ? Math.min(0, ratingBias(feedback, base, a.analysis, b.analysis).bias) : 0;
  const djPlan = chooseDjLabTransition(a, b, settings, history, preferredStyle);
  if (djPlan && (preferredStyle || !feedback || ratingBias(feedback, djPlan, a.analysis, b.analysis).bias >= floor)) {
    const djStyle = (djPlan.debug.djLab as { style?: string } | undefined)?.style ?? 'club-beatmatch-blend';
    djPlan.debug = {
      ...djPlan.debug,
      creativeSelection: { policy: 'dj-lab-director-1', baseline: base.id, style: djStyle },
    };
    return [djPlan, ...plans];
  }

  const seed = parseInt(fnv1a(`${a.id}|${b.id}|creative-selection-1`), 36);
  // Keep ordinary blends in the fallback rotation rather than forcing a fallback recipe on every pair.
  if (seed % 3 === 0) return plans;
  const suitable = CREATIVE_TRANSITION_STYLES.flatMap(({ id }) => {
    const p = planCreativeTransition(a, b, settings, id);
    return p && (!feedback || ratingBias(feedback, p, a.analysis, b.analysis).bias >= floor) ? [p] : [];
  });
  if (!suitable.length) return plans;
  const selected = suitable[Math.floor(seed / 3) % suitable.length];
  selected.debug = {
    ...selected.debug,
    creative: { ...(selected.debug.creative as object), experimental: false },
    creativeSelection: { policy: 'creative-selection-1', baseline: base.id, candidates: suitable.map((p) => p.id) },
  };
  return [selected, ...plans];
}
