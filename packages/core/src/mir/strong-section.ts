import { CURVE_RATE, type BeatGrid, type TrackAnalysis } from '../types.ts';

export interface StrongSection {
  start: number;
  end: number;
  peakDb: number;
  lowDb: number;
  isChorus: boolean;
  confidence: number;
}

export interface StrongSectionSummary {
  bodyLowDb: number;
  firstFullBeatAt: number;
  firstStrongAt: number;
  finalStrongEnd: number;
  activeEnd: number;
  isFullFromStart: boolean;
  sections: StrongSection[];
}

const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r1 = (x: number) => Math.round(x * 10) / 10;

function percentile(values: number[], p: number): number {
  if (!values.length) return -90;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor((s.length - 1) * p)))];
}

function curveRateOf(an: TrackAnalysis): number {
  return an.curves?.rate > 0 ? an.curves.rate : CURVE_RATE;
}

/** Power-mean in dB: 10 * log10(mean(10^(db/10))) over finite curve samples in [a, b). */
function powerMeanDb(curve: number[], rate: number, a: number, b: number): number {
  if (!curve.length) return -90;
  const i0 = Math.max(0, Math.floor(a * rate));
  const i1 = Math.min(curve.length, Math.max(i0 + 1, Math.ceil(b * rate)));
  let sum = 0;
  let count = 0;
  for (let i = i0; i < i1; i++) {
    const v = curve[i];
    if (!Number.isFinite(v)) continue;
    sum += 10 ** (Math.max(-120, v) / 10);
    count++;
  }
  if (!count) return -90;
  return 10 * Math.log10(Math.max(1e-12, sum / count));
}

function peakDbInRange(curve: number[], rate: number, a: number, b: number): number {
  if (!curve.length) return -90;
  const i0 = Math.max(0, Math.floor(a * rate));
  const i1 = Math.min(curve.length, Math.max(i0 + 1, Math.ceil(b * rate)));
  let peak = -Infinity;
  for (let i = i0; i < i1; i++) {
    const v = curve[i];
    if (Number.isFinite(v) && v > peak) peak = v;
  }
  return Number.isFinite(peak) ? peak : -90;
}

function computeBodyLowDb(an: TrackAnalysis): number {
  const rate = curveRateOf(an);
  const lowDb = an.curves?.lowDb ?? [];
  const i0 = Math.max(0, Math.floor(an.audibleStart * rate));
  const i1 = Math.min(lowDb.length, Math.ceil(an.audibleEnd * rate));
  const vals: number[] = [];
  for (let i = i0; i < i1; i++) {
    if (Number.isFinite(lowDb[i])) vals.push(lowDb[i]);
  }
  if (!vals.length) return Number.isFinite(an.bodyRmsDb) ? an.bodyRmsDb - 6 : -90;
  return percentile(vals, 0.7);
}

function hasFullBeatAndBass(
  an: TrackAnalysis,
  bodyLowDb: number,
  t: number,
  rmsMargin = 5.0,
  lowMargin = 6.0,
): boolean {
  const rate = curveRateOf(an);
  const winEnd = Math.min(an.audibleEnd, t + 1.5);
  if (winEnd <= t + 0.05) return false;
  const rms = powerMeanDb(an.curves.rmsDb, rate, t, winEnd);
  const low = powerMeanDb(an.curves.lowDb, rate, t, winEnd);
  if (rms < an.bodyRmsDb - rmsMargin || low < bodyLowDb - lowMargin) return false;
  // Guard the immediate onset so an intro boundary 0.6-1.0s before the drop does not trigger early.
  const onsetEnd = Math.min(an.audibleEnd, t + 0.45);
  const onsetRms = powerMeanDb(an.curves.rmsDb, rate, t, onsetEnd);
  const onsetLow = powerMeanDb(an.curves.lowDb, rate, t, onsetEnd);
  return onsetRms >= an.bodyRmsDb - (rmsMargin + 1.0) && onsetLow >= bodyLowDb - (lowMargin + 1.0);
}

function buildBeatCandidates(an: TrackAnalysis, bodyLowDb: number): number[] {
  const start = an.audibleStart;
  const end = an.audibleEnd;
  const rate = curveRateOf(an);
  const cands: number[] = [];
  const raw = an.beat?.downbeats?.length
    ? an.beat.downbeats
    : an.beat?.beats?.length
      ? an.beat.beats
      : null;

  if (raw) {
    const first = raw.find((t) => t >= start - 0.05);
    if (first !== undefined && first > start + 0.5) {
      const leadEnd = Math.min(first, start + 1.5);
      const leadRms = powerMeanDb(an.curves.rmsDb, rate, start, leadEnd);
      const leadLow = powerMeanDb(an.curves.lowDb, rate, start, leadEnd);
      if (leadRms >= an.bodyRmsDb - 5.0 && leadLow >= bodyLowDb - 6.0) {
        cands.push(start);
      }
    }
    for (const t of raw) {
      if (t >= start - 0.05 && t <= end - 0.25) {
        const clamped = Math.max(start, t);
        if (!cands.length || clamped - cands[cands.length - 1] > 0.02) cands.push(clamped);
      }
    }
  } else {
    for (let t = start; t <= end - 0.25; t += 0.2) {
      cands.push(r3(t));
    }
  }
  return cands;
}

function computeFirstFullBeatAt(an: TrackAnalysis, bodyLowDb: number): number {
  const start = an.audibleStart;
  const end = an.audibleEnd;
  if (end <= start || !an.curves?.rmsDb?.length) return start;
  const rate = curveRateOf(an);
  const cands = buildBeatCandidates(an, bodyLowDb);
  if (!cands.length) return start;

  const barSec = an.beat?.period ? an.beat.period * 4 : 2.5;
  for (let i = 0; i < cands.length; i++) {
    const t = cands[i];
    if (!hasFullBeatAndBass(an, bodyLowDb, t, 5.0, 6.0)) continue;
    // Check <= 1 bar earlier if the previous downbeat already opens with full drums+bass
    // (e.g. a pickup bar followed by a brief fill gap before the main phrase).
    if (i > 0) {
      const prev = cands[i - 1];
      if (t - prev <= barSec + 0.08) {
        const prevEnd = Math.min(end, prev + 0.8);
        const prevRms = powerMeanDb(an.curves.rmsDb, rate, prev, prevEnd);
        const prevLow = powerMeanDb(an.curves.lowDb, rate, prev, prevEnd);
        if (prevRms >= an.bodyRmsDb - 5.0 && prevLow >= bodyLowDb - 6.0) {
          return prev;
        }
      }
    }
    return t;
  }

  for (const t of cands) {
    const winEnd = Math.min(end, t + 1.5);
    if (winEnd > t + 0.05 && powerMeanDb(an.curves.rmsDb, rate, t, winEnd) >= an.bodyRmsDb - 5.0) {
      return t;
    }
  }
  return start;
}

/**
 * Splits and trims a candidate interval [a, b] to contiguous sub-spans where both RMS and low band
 * remain active (bridging brief <= 1.5s fills), preventing coarse boundaries from absorbing quiet/bassless intros.
 */
function activeSubSpans(
  an: TrackAnalysis,
  bodyLowDb: number,
  a: number,
  b: number,
  rmsMargin: number,
  lowMargin: number,
  minDuration: number,
): { start: number; end: number }[] {
  const start = Math.max(an.audibleStart, a);
  const end = Math.min(an.audibleEnd, b);
  if (end - start < minDuration) return [];

  const rate = curveRateOf(an);
  const step = 0.25;
  const slots: { s: number; e: number; active: boolean }[] = [];
  for (let t = start; t < end - 0.05; t += step) {
    const e = Math.min(end, t + step);
    const rms = powerMeanDb(an.curves.rmsDb, rate, t, e);
    const low = powerMeanDb(an.curves.lowDb, rate, t, e);
    slots.push({ s: t, e, active: rms >= an.bodyRmsDb - rmsMargin && low >= bodyLowDb - lowMargin });
  }
  if (!slots.length) return [];

  // Bridge gaps up to 1.5s (6 slots of 0.25s).
  for (let i = 1; i < slots.length - 1; i++) {
    if (slots[i].active || !slots[i - 1].active) continue;
    let j = i;
    while (j < slots.length && !slots[j].active) j++;
    if (j < slots.length && (j - i) * step <= 1.5) {
      for (let k = i; k < j; k++) slots[k].active = true;
    }
  }

  const refineStart = (t0: number, limit: number) => {
    const f0 = Math.max(Math.floor(start * rate), Math.floor((t0 - step) * rate));
    const f1 = Math.min(Math.ceil(limit * rate), Math.ceil((t0 + step) * rate));
    for (let f = f0; f < f1; f++) {
      const r = an.curves.rmsDb[f] ?? -90;
      const l = an.curves.lowDb[f] ?? -90;
      if (r >= an.bodyRmsDb - rmsMargin && l >= bodyLowDb - lowMargin) {
        return Math.max(start, f / rate);
      }
    }
    return t0;
  };

  const refineEnd = (t0: number, floorT: number) => {
    const f0 = Math.max(Math.floor(floorT * rate), Math.floor((t0 - step) * rate));
    const f1 = Math.min(an.curves.rmsDb.length - 1, Math.min(Math.ceil(end * rate) - 1, Math.ceil((t0 + step) * rate)));
    for (let f = f1; f >= f0; f--) {
      const r = an.curves.rmsDb[f] ?? -90;
      const l = an.curves.lowDb[f] ?? -90;
      if (r >= an.bodyRmsDb - rmsMargin && l >= bodyLowDb - lowMargin) {
        return Math.min(end, (f + 1) / rate);
      }
    }
    return t0;
  };

  const out: { start: number; end: number }[] = [];
  let runStart = -1;
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].active && runStart < 0) runStart = slots[i].s;
    if (!slots[i].active && runStart >= 0) {
      const rs = refineStart(runStart, slots[i - 1].e);
      const re = refineEnd(slots[i - 1].e, rs);
      if (re - rs >= minDuration) out.push({ start: rs, end: re });
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    const lastE = slots[slots.length - 1].e;
    const rs = refineStart(runStart, lastE);
    const re = refineEnd(lastE, rs);
    if (re - rs >= minDuration) out.push({ start: rs, end: re });
  }
  return out;
}

function makeSection(
  an: TrackAnalysis,
  start: number,
  end: number,
  isChorus: boolean,
  confidence: number,
): StrongSection {
  const rate = curveRateOf(an);
  return {
    start: r3(start),
    end: r3(end),
    peakDb: r1(peakDbInRange(an.curves.rmsDb, rate, start, end)),
    lowDb: r1(powerMeanDb(an.curves.lowDb, rate, start, end)),
    isChorus,
    confidence: r3(clamp(confidence)),
  };
}

function mergeSections(an: TrackAnalysis, candidates: StrongSection[]): StrongSection[] {
  if (!candidates.length) return [];
  const sorted = [...candidates].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: StrongSection[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];
    const prev = merged[merged.length - 1];
    if (next.start <= prev.end + 0.25) {
      const s = Math.min(prev.start, next.start);
      const e = Math.max(prev.end, next.end);
      merged[merged.length - 1] = makeSection(
        an,
        s,
        e,
        prev.isChorus || next.isChorus,
        Math.max(prev.confidence, next.confidence),
      );
    } else {
      merged.push(next);
    }
  }
  return merged;
}

function collectBoundaryIntervals(an: TrackAnalysis): { start: number; end: number }[] {
  if (an.sections?.length) {
    return an.sections.map((s) => ({ start: s.start, end: s.end }));
  }
  const cuts = (an.sectionBoundaries ?? [])
    .filter((t) => Number.isFinite(t) && t > an.audibleStart + 0.5 && t < an.audibleEnd - 0.5)
    .sort((a, b) => a - b);
  const pts = [an.audibleStart, ...cuts, an.audibleEnd];
  const out: { start: number; end: number }[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    if (pts[i + 1] - pts[i] >= 1) out.push({ start: pts[i], end: pts[i + 1] });
  }
  return out;
}

function computeActiveEnd(an: TrackAnalysis, bodyLowDb: number): number {
  const audibleLen = Math.max(1, an.audibleEnd - an.audibleStart);
  const floorPos = Math.min(an.audibleEnd, an.audibleStart + audibleLen * (audibleLen < 90 ? 0.65 : 0.72));
  if (an.audibleEnd <= an.audibleStart || !an.curves?.rmsDb?.length) {
    return r3(clamp(an.audibleEnd, floorPos, an.audibleEnd));
  }

  const rate = curveRateOf(an);
  const passesWindow = (a: number, b: number) => {
    if (b <= a + 0.02) return false;
    const rms = powerMeanDb(an.curves.rmsDb, rate, a, b);
    if (rms < an.bodyRmsDb - 6.0) return false;
    const low = powerMeanDb(an.curves.lowDb, rate, a, b);
    return low >= bodyLowDb - 7.5 || rms >= an.bodyRmsDb - 5.0;
  };

  let activeEnd = floorPos;
  for (let t = an.audibleEnd; t > floorPos + 0.05; t -= 0.25) {
    const slotStart = Math.max(floorPos, t - 0.25);
    const sustStart = Math.max(floorPos, t - 0.5);
    if (passesWindow(slotStart, t) && passesWindow(sustStart, t)) {
      activeEnd = t;
      break;
    }
  }

  activeEnd = clamp(activeEnd, floorPos, an.audibleEnd);

  const outroStart = an.outro?.start;
  if (
    outroStart !== undefined &&
    Number.isFinite(outroStart) &&
    outroStart >= floorPos &&
    outroStart <= activeEnd
  ) {
    const outroWinEnd = Math.min(an.audibleEnd, outroStart + 6);
    if (outroWinEnd > outroStart + 0.05) {
      const outroRms = powerMeanDb(an.curves.rmsDb, rate, outroStart, outroWinEnd);
      if (outroRms < an.bodyRmsDb - 6.0) {
        activeEnd = Math.max(floorPos, outroStart);
      }
    }
  }

  return r3(clamp(activeEnd, floorPos, an.audibleEnd));
}

/**
 * Pure helper operating directly on any TrackAnalysis (including existing cached am-analyzer-14 records)
 * to identify full beat+bass starts, strong sections, and high-energy song bounds.
 */
export function detectStrongSections(an: TrackAnalysis): StrongSectionSummary {
  const rate = curveRateOf(an);
  const bodyLowDb = computeBodyLowDb(an);
  const firstFullBeatAt = computeFirstFullBeatAt(an, bodyLowDb);
  const isFullFromStart = firstFullBeatAt <= an.audibleStart + 4.0;

  const candidates: StrongSection[] = [];
  const chorus = an.structure?.likelyChorus;

  if (chorus && an.structure) {
    const chorusGroup = an.structure.groups[chorus.group];
    const chorusConf = clamp(Math.max(0.55, chorus.confidence));
    for (const occ of chorusGroup?.occurrences ?? []) {
      const spans = activeSubSpans(an, bodyLowDb, occ.start, occ.end, 4.5, 6.0, 4.0);
      for (const sp of spans) {
        candidates.push(makeSection(an, sp.start, sp.end, true, chorusConf));
      }
    }
    for (const seg of an.structure.segments) {
      if (seg.end - seg.start < 4.0) continue;
      if (seg.group === chorus.group) {
        const spans = activeSubSpans(an, bodyLowDb, seg.start, seg.end, 4.5, 6.0, 4.0);
        for (const sp of spans) {
          candidates.push(makeSection(an, sp.start, sp.end, true, Math.max(chorusConf, seg.chorusLikelihood)));
        }
        continue;
      }
      const segRms = powerMeanDb(an.curves.rmsDb, rate, seg.start, seg.end);
      const segLow = powerMeanDb(an.curves.lowDb, rate, seg.start, seg.end);
      if (seg.chorusLikelihood >= 0.4 || (segRms >= an.bodyRmsDb - 2.5 && segLow >= bodyLowDb - 4.0)) {
        const spans = activeSubSpans(an, bodyLowDb, seg.start, seg.end, 4.0, 5.5, 4.0);
        for (const sp of spans) {
          candidates.push(
            makeSection(an, sp.start, sp.end, seg.chorusLikelihood >= 0.55, Math.max(0.5, seg.chorusLikelihood)),
          );
        }
      }
    }
  }

  for (const b of collectBoundaryIntervals(an)) {
    const spans = activeSubSpans(an, bodyLowDb, b.start, b.end, 3.5, 5.0, 5.0);
    for (const sp of spans) {
      const spRms = powerMeanDb(an.curves.rmsDb, rate, sp.start, sp.end);
      const spLow = powerMeanDb(an.curves.lowDb, rate, sp.start, sp.end);
      if (spRms >= an.bodyRmsDb - 3.5 && spLow >= bodyLowDb - 5.0) {
        const conf = clamp(0.55 + 0.25 * clamp((spRms - (an.bodyRmsDb - 3.5)) / 5));
        candidates.push(makeSection(an, sp.start, sp.end, false, conf));
      }
    }
  }

  if (!chorus || !candidates.length) {
    const curveSpans = activeSubSpans(an, bodyLowDb, an.audibleStart, an.audibleEnd, 3.5, 5.0, 6.0);
    for (const sp of curveSpans) {
      const spRms = powerMeanDb(an.curves.rmsDb, rate, sp.start, sp.end);
      const spLow = powerMeanDb(an.curves.lowDb, rate, sp.start, sp.end);
      if (spRms >= an.bodyRmsDb - 3.5 && spLow >= bodyLowDb - 5.0) {
        const conf = clamp(0.55 + 0.25 * clamp((spRms - (an.bodyRmsDb - 3.5)) / 5));
        candidates.push(makeSection(an, sp.start, sp.end, false, conf));
      }
    }
  }

  const sections = mergeSections(an, candidates);

  const nearFirst = sections.find(
    (s) => s.end > firstFullBeatAt + 1.0 && s.start >= firstFullBeatAt - 2.0 && s.start <= firstFullBeatAt + 4.0,
  );
  const firstStrongAt = r3(nearFirst ? nearFirst.start : firstFullBeatAt);

  const beforeEnd = sections.filter((s) => s.end <= an.audibleEnd - 2);
  const fallbackEnd = clamp(an.outro?.start ?? an.audibleEnd, an.audibleStart, an.audibleEnd);
  const finalStrongEnd = r3(beforeEnd.length ? beforeEnd[beforeEnd.length - 1].end : fallbackEnd);
  const activeEnd = computeActiveEnd(an, bodyLowDb);

  return {
    bodyLowDb: r1(bodyLowDb),
    firstFullBeatAt: r3(firstFullBeatAt),
    firstStrongAt,
    finalStrongEnd,
    activeEnd,
    isFullFromStart,
    sections,
  };
}

/**
 * Computes a late-track exit window anchored to the track's active body end (`summary.activeEnd`),
 * preventing premature exits and avoiding long quiet fadeouts while respecting minLead and minTail.
 */
export function recommendedExitWindow(
  an: TrackAnalysis,
  minLead: number,
  minTail: number,
): { earliest: number; ideal: number; latest: number } {
  const summary = detectStrongSections(an);
  const anchorEnd = summary.activeEnd;
  const activeLen = Math.max(1, anchorEnd - an.audibleStart);
  const maxCutFromEnd = Math.min(22, Math.max(14, activeLen * 0.18));
  let earliest = Math.max(
    an.audibleStart + minLead + 0.05,
    an.audibleStart + activeLen * 0.74,
    anchorEnd - maxCutFromEnd,
  );
  let latest = Math.min(
    an.audibleEnd - minTail - 0.05,
    anchorEnd + Math.min(4, Math.max(0, an.audibleEnd - anchorEnd - minTail)),
  );

  if (earliest > latest) {
    earliest = Math.max(
      an.audibleStart + minLead + 0.05,
      Math.min(latest, an.audibleStart + activeLen * 0.72),
    );
    if (earliest > latest) {
      earliest = Math.min(latest, an.audibleStart + minLead + 0.05);
    }
  }
  if (latest >= an.audibleStart + 0.5) {
    earliest = Math.min(earliest, latest);
  } else {
    latest = Math.max(an.audibleStart, Math.min(an.audibleEnd, latest));
    earliest = Math.max(an.audibleStart, Math.min(earliest, latest));
  }

  const rate = curveRateOf(an);
  const outroStart = an.outro?.start;
  const outroClean =
    outroStart !== undefined &&
    Number.isFinite(outroStart) &&
    outroStart >= earliest &&
    outroStart <= latest &&
    (!an.curves?.rmsDb?.length ||
      (Math.min(an.audibleEnd, outroStart + 2) > outroStart + 0.05 &&
        powerMeanDb(an.curves.rmsDb, rate, outroStart, Math.min(an.audibleEnd, outroStart + 2)) >=
          an.bodyRmsDb - 6.0));

  const targetIdeal = anchorEnd - Math.min(4, activeLen * 0.04);
  const ideal = outroClean
    ? outroStart
    : Math.max(earliest, Math.min(latest, targetIdeal));

  return {
    earliest: r3(earliest),
    ideal: r3(ideal),
    latest: r3(latest),
  };
}

/**
 * Selects a strong entry downbeat for incoming track B:
 * preserves full-energy openings (entry = audibleStart) and skips bassless/quiet intros
 * to the earliest drum+bass drop without jumping past an early hook to a much later drop.
 */
export function pickStrongBEntry(
  an: TrackAnalysis,
  gb: BeatGrid,
  needSpan: number,
  maxSkip: number,
): { entry: number; firstDownbeat: number; pickup: number; strongAt: number } | null {
  const maxEnd = an.audibleEnd - needSpan;
  if (maxEnd < an.audibleStart - 0.005 || !gb.downbeats.length) return null;

  const summary = detectStrongSections(an);
  const rate = curveRateOf(an);

  if (maxSkip <= 0 || summary.isFullFromStart) {
    const entry = an.audibleStart;
    if (entry > maxEnd + 0.005) return null;
    const windowMax = entry + 4 * gb.period + 0.02;
    const firstDownbeat =
      gb.downbeats.find((d) => d >= entry - 0.005 && d <= windowMax) ??
      gb.downbeats.find((d) => d >= entry - 0.005) ??
      entry;
    const pickup = Math.max(0, firstDownbeat - entry);
    return {
      entry: r3(entry),
      firstDownbeat: r3(firstDownbeat),
      pickup: r3(pickup),
      strongAt: summary.firstStrongAt,
    };
  }

  const audibleLen = Math.max(1, an.audibleEnd - an.audibleStart);
  const effectiveMaxSkip = Math.min(maxSkip, 34, Math.max(16, audibleLen * 0.26));
  const limit = Math.min(an.audibleStart + effectiveMaxSkip, maxEnd);
  const cands = gb.downbeats.filter((d) => d >= an.audibleStart - 0.005 && d <= limit + 0.005);
  if (!cands.length) return null;

  const passes = (t: number) => {
    const winEnd = Math.min(an.audibleEnd, t + 1.5);
    if (winEnd <= t + 0.05) return false;
    const rms = powerMeanDb(an.curves.rmsDb, rate, t, winEnd);
    const low = powerMeanDb(an.curves.lowDb, rate, t, winEnd);
    const onsetEnd = Math.min(an.audibleEnd, t + 0.45);
    const onsetRms = powerMeanDb(an.curves.rmsDb, rate, t, onsetEnd);
    const onsetLow = powerMeanDb(an.curves.lowDb, rate, t, onsetEnd);
    if (rms < an.bodyRmsDb - 5.5) return false;
    const lowOk =
      low >= summary.bodyLowDb - 7.5 ||
      (onsetRms >= an.bodyRmsDb - 6.0 && onsetLow >= summary.bodyLowDb - 6.5);
    if (!lowOk) return false;
    return onsetRms >= an.bodyRmsDb - 6.8 && onsetLow >= summary.bodyLowDb - 8.0;
  };

  let chosen: number | null = null;
  for (let i = 0; i < cands.length; i++) {
    const t = cands[i];
    if (!passes(t)) continue;

    // Require continuity across at least one of the next two downbeats so halftime grooves
    // (kick+808 hitting every 2nd bar with sparse even bars) keep their early hook while
    // isolated 1-bar vocal/FX tags before a quiet verse are still skipped.
    const next =
      cands[i + 1] ?? gb.downbeats.find((d) => d > t + 0.05 && d <= an.audibleEnd - 0.5);
    const next2 =
      cands[i + 2] ??
      (next !== undefined ? gb.downbeats.find((d) => d > next + 0.05 && d <= an.audibleEnd - 0.5) : undefined);
    if (next !== undefined && next <= an.audibleEnd - 0.5) {
      const nextPasses = passes(next);
      const next2Passes = next2 !== undefined && next2 <= an.audibleEnd - 0.5 && passes(next2);
      if (!nextPasses && !next2Passes) continue;

      if (cands[i + 1] !== undefined && nextPasses && t < summary.firstFullBeatAt - 0.5 && next >= summary.firstFullBeatAt - 0.5) {
        const curLow = powerMeanDb(an.curves.lowDb, rate, t, Math.min(an.audibleEnd, t + 1.5));
        const nextLow = powerMeanDb(an.curves.lowDb, rate, next, Math.min(an.audibleEnd, next + 1.5));
        const curRms = powerMeanDb(an.curves.rmsDb, rate, t, Math.min(an.audibleEnd, t + 1.5));
        const nextRms = powerMeanDb(an.curves.rmsDb, rate, next, Math.min(an.audibleEnd, next + 1.5));
        if (nextLow - curLow >= 1.5 || nextRms - curRms >= 2.0) {
          chosen = next;
          break;
        }
      }
    }

    chosen = t;
    break;
  }

  // Fallback if strict 1-downbeat lookahead rejected the only valid candidate near maxEnd,
  // or if the track's intro stays melodic/quiet beyond effectiveMaxSkip (never skip > 28s / 22%).
  if (chosen === null) {
    chosen = cands.find((t) => passes(t)) ?? null;
  }
  if (chosen === null) {
    const audibleFallback = cands.find((t) => {
      const winEnd = Math.min(an.audibleEnd, t + 1.5);
      return winEnd > t + 0.05 && powerMeanDb(an.curves.rmsDb, rate, t, winEnd) >= an.bodyRmsDb - 8.5;
    });
    const entry = an.audibleStart;
    const firstDownbeat = audibleFallback ?? cands[0] ?? entry;
    return {
      entry: r3(entry),
      firstDownbeat: r3(firstDownbeat),
      pickup: r3(Math.max(0, firstDownbeat - entry)),
      strongAt: summary.firstStrongAt,
    };
  }

  if (chosen - an.audibleStart <= 2 * gb.period) {
    const entry = an.audibleStart;
    return {
      entry: r3(entry),
      firstDownbeat: r3(chosen),
      pickup: r3(Math.max(0, chosen - entry)),
      strongAt: summary.firstStrongAt,
    };
  }

  return {
    entry: r3(chosen),
    firstDownbeat: r3(chosen),
    pickup: 0,
    strongAt: summary.firstStrongAt,
  };
}
