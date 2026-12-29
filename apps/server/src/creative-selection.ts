import type { AutoMixSettings, DjLabStyleId, PlannerTrack, RatingStats, TransitionPlan } from '@automix/core';
import { creativeFinalists as selectCreative } from '@automix/core/plan/creative-selection.ts';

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
  // The server protects reviewed joins and vocal automation even on manual requests.
  if (!base || base.debug.reviewedTransition || base.vocalA || base.vocalB ||
      !['crossfade', 'beatmatch_blend', 'echo_out', 'drop_mix', 'tempo_bridge', 'phrase_cut'].includes(base.method)) {
    return plans;
  }
  const finalists = selectCreative(plans, a, b, settings, feedback, history, preferredStyle);
  if (finalists !== plans) {
    finalists[0].debug.renderCheck = { policy: 'render-finalists-3', skipped: 'pcm-not-ready' };
  }
  return finalists;
}
