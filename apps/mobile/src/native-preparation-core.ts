import { AnalysisAccumulator } from '../../../packages/core/src/mir/analyzePcm.ts';
import { isConsecutiveAlbum, normalizationGain, planRequestedTransition, planTransition } from '../../../packages/core/src/plan/planner.ts';
import { creativeFinalists } from '../../../packages/core/src/plan/creative-selection.ts';
import { DJ_LAB_STYLES, chooseDjLabTransition, planDjLabTransition, type DjLabStyleId } from '../../../packages/core/src/plan/dj-lab.ts';
import { fallbackWithoutVocalStems } from '../../../packages/core/src/plan/first-words.ts';
import { planToArmed } from '../../../packages/core/src/engine/arm.ts';
import { ANALYZER_VERSION, DEFAULT_AUTOMIX_SETTINGS, type AutoMixSettings, type PlannerTrack, type TransitionPlan } from '../../../packages/core/src/types.ts';

// Runs on the native preparation queue in app-process JavaScriptCore, never in
// WebContent and never in the Swift audio producer. DSP playback remains Swift.
declare const moraPreparationRead: (offset: number, frames: number) => Float32Array | string | undefined;
declare const moraPreparationCancelled: () => boolean;
declare const moraPreparationProgress: (stage: string) => void;
declare const moraPreparationPlan: ((input: string) => string | null) | undefined;
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const values = new Uint8Array(128);
for (let i = 0; i < alphabet.length; i++) values[alphabet.charCodeAt(i)] = i;
function pcm(text: string): Float32Array {
  if (!text || text.length % 4) throw Error('short_pcm');
  const bytes = new Uint8Array(text.length / 4 * 3 - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0));
  let at = 0;
  for (let i = 0; i < text.length; i += 4) {
    const value = values[text.charCodeAt(i)] << 18 | values[text.charCodeAt(i + 1)] << 12
      | values[text.charCodeAt(i + 2)] << 6 | values[text.charCodeAt(i + 3)];
    bytes[at++] = value >>> 16;
    if (at < bytes.length) bytes[at++] = value >>> 8;
    if (at < bytes.length) bytes[at++] = value;
  }
  if (bytes.length % 8) throw Error('unaligned_pcm');
  return new Float32Array(bytes.buffer);
}
export const analyzerVersion = ANALYZER_VERSION;
export function analyzeJSON(input: string): string {
  const { frames } = JSON.parse(input) as { frames: number };
  if (!Number.isSafeInteger(frames) || frames <= 0) throw Error('invalid_length');
  const acc = new AnalysisAccumulator(frames / 44100 + 5);
  const left = new Float32Array(32768), right = new Float32Array(32768);
  const checkCancel = () => { if (moraPreparationCancelled()) throw Error('cancelled'); };
  moraPreparationProgress('feedingPcm');
  for (let at = 0; at < frames; at += 32768) {
    checkCancel();
    const length = Math.min(32768, frames - at), raw = moraPreparationRead(at, length);
    const input = typeof raw === 'string' ? pcm(raw) : raw;
    if (!input || input.length !== length * 2) throw Error('short_pcm');
    for (let i = 0; i < length; i++) { left[i] = input[i * 2]; right[i] = input[i * 2 + 1]; }
    acc.push(left.subarray(0, length), right.subarray(0, length), length);
  }
  return JSON.stringify(acc.finish({ checkCancel, onProgress: (_, stage) => moraPreparationProgress(stage) }));
}
const recentDjStyles: DjLabStyleId[] = [];
const pairPlanCache = new Map<string, TransitionPlan>();
const PAIR_CACHE_LIMIT = 64;
const validDjStyleIds = new Set<string>(DJ_LAB_STYLES.map((s) => s.id));
function parsePreferredStyle(raw: unknown): DjLabStyleId | undefined {
  return typeof raw === 'string' && validDjStyleIds.has(raw) ? (raw as DjLabStyleId) : undefined;
}
function pairCacheKey(a: PlannerTrack, b: PlannerTrack, settings: AutoMixSettings): string {
  return [
    a.id,
    b.id,
    a.duration,
    b.duration,
    a.mixingAllowed,
    b.mixingAllowed,
    a.genre ?? '',
    b.genre ?? '',
    a.analysis?.version ?? '',
    b.analysis?.version ?? '',
    JSON.stringify(settings),
  ].join('|');
}
function rememberPairPlan(key: string, plan: TransitionPlan): void {
  pairPlanCache.delete(key);
  pairPlanCache.set(key, plan);
  if (pairPlanCache.size > PAIR_CACHE_LIMIT) {
    const oldest = pairPlanCache.keys().next().value;
    if (oldest !== undefined) pairPlanCache.delete(oldest);
  }
}
function rememberDjStyle(plan: TransitionPlan): void {
  const djStyle = (plan.debug.djLab as { style?: DjLabStyleId } | undefined)?.style;
  if (!djStyle) return;
  if (recentDjStyles[recentDjStyles.length - 1] === djStyle) return;
  recentDjStyles.push(djStyle);
  if (recentDjStyles.length > 6) recentDjStyles.shift();
}
function packPlan(plan: TransitionPlan, sampleRate: number): string {
  rememberDjStyle(plan);
  return JSON.stringify({ plan, transition: planToArmed(plan, sampleRate, 'A', 'B'), gainDb: plan.gainB });
}

export function planJSON(input: string): string {
  const request = JSON.parse(input) as { a: PlannerTrack; b: PlannerTrack; settings?: AutoMixSettings; preferredStyle?: string; sampleRate: number };
  const settings = { ...DEFAULT_AUTOMIX_SETTINGS, ...request.settings };
  // Crossfade uses duration and loudness only. A partial meter result has no beat grid or curves.
  if (!settings.enabled) {
    // Level-only measurements have no beat grid or loudness curves.
    const plan = planTransition({ ...request.a, analysis: null }, { ...request.b, analysis: null }, settings);
    if (request.a.mixingAllowed && request.b.mixingAllowed) {
      plan.gainA = normalizationGain(request.a.analysis, settings.loudnessTarget);
      plan.gainB = normalizationGain(request.b.analysis, settings.loudnessTarget);
    }
    return packPlan(plan, request.sampleRate);
  }
  const preferredStyle = parsePreferredStyle(request.preferredStyle);
  if (settings.respectAlbums && isConsecutiveAlbum(request.a, request.b)) {
    return packPlan(planTransition(request.a, request.b, settings), request.sampleRate);
  }
  const key = pairCacheKey(request.a, request.b, settings);
  if (!preferredStyle) {
    const cached = pairPlanCache.get(key);
    if (cached) {
      rememberPairPlan(key, cached);
      return packPlan(cached, request.sampleRate);
    }
  }
  function finish(candidate: TransitionPlan): string {
    const base = fallbackWithoutVocalStems(candidate);
    const plan = creativeFinalists([base], request.a, request.b, settings, null, recentDjStyles, preferredStyle)[0];
    rememberPairPlan(key, plan);
    return packPlan(plan, request.sampleRate);
  }
  if (typeof moraPreparationPlan === 'function') {
    try {
      const result = moraPreparationPlan(JSON.stringify({ from: request.a, to: request.b, settings }));
      if (result) return finish(JSON.parse(result));
    } catch { /* Use the reference planner if its compiled counterpart cannot arm this pair. */ }
  }
  return finish(planTransition(request.a, request.b, settings));
}

export function mixNowJSON(input: string): string {
  const request = JSON.parse(input) as {
    a: PlannerTrack;
    b: PlannerTrack;
    settings?: AutoMixSettings;
    position: number;
    catchUp?: boolean;
    preferredStyle?: string;
    sampleRate: number;
  };
  const baseSettings = { ...DEFAULT_AUTOMIX_SETTINGS, ...request.settings };
  const settings = request.catchUp ? { ...baseSettings, mixOnNext: true } : baseSettings;
  const preferredStyle = parsePreferredStyle(request.preferredStyle);
  const position = Number.isFinite(request.position) && request.position >= 0 ? request.position : 0;

  if (settings.respectAlbums && isConsecutiveAlbum(request.a, request.b)) {
    return packPlan(planRequestedTransition(request.a, request.b, position, settings), request.sampleRate);
  }
  let chosen: TransitionPlan | null = null;
  if (settings.enabled && settings.mixOnNext !== false && request.a.mixingAllowed && request.b.mixingAllowed && request.a.analysis && request.b.analysis) {
    const tryDj = (targetHandoff: number) => (preferredStyle
      ? planDjLabTransition(request.a, request.b, settings, preferredStyle, targetHandoff)
      : (settings.djPhrasing !== false ? chooseDjLabTransition(request.a, request.b, settings, recentDjStyles, undefined, targetHandoff) : null));
    let djPlan = tryDj(position + 4);
    if (djPlan && djPlan.aExit < position - 0.25) {
      djPlan = tryDj(position + 4 + (position - djPlan.aExit) + 1.5);
    }
    if (djPlan && djPlan.aExit >= position - 0.25 && djPlan.aExit <= position + 12) {
      if (preferredStyle) {
        const djMeta = (djPlan.debug.djLab as Record<string, unknown>) ?? {};
        djMeta.directorReasons = ['выбрано вручную'];
        djPlan.debug.djLab = djMeta;
      }
      chosen = fallbackWithoutVocalStems(djPlan);
    }
  }

  if (!chosen) {
    const base = fallbackWithoutVocalStems(planRequestedTransition(request.a, request.b, position, settings));
    const finalist = creativeFinalists([base], request.a, request.b, settings, null, recentDjStyles, preferredStyle)[0];
    chosen = (finalist.aExit >= position - 0.25 && finalist.aExit <= position + 12) ? finalist : base;
  }

  const plan: TransitionPlan = { ...chosen, debug: { ...chosen.debug, requested: true, mixNow: true } };
  return packPlan(plan, request.sampleRate);
}
