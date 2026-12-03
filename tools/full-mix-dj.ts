import { PLANNER_VERSION, type AutomationLane, type StereoPcm, type TransitionPlan } from '../packages/core/src/index.ts';
import { normalizationGain } from '../packages/core/src/plan/planner.ts';
import type { Track } from './audition-creative-transitions.ts';

export const djStyles = {
  fill: 'Барабанная сбивка',
  cuts: 'Ритмические срезы фейдером',
  double: 'Двойной дроп',
  three: 'Три доли превращаются в такт',
  version: 'Подмена на общей записи',
  sample: 'Сэмпл первого трека поверх второго',
  backspin: 'Короткий backspin',
  blend: 'Длинное сведение по фразам',
  relay: 'Подхват следующей фразы',
};

type Style = keyof typeof djStyles;
type CueTrack = Pick<Track, 'id' | 'hash' | 'analysis' | 'duration'>;
type Points = [number, number][];
export interface DjCue {
  /** A and B cue points are in source seconds. For fill and double they are the arrivals. */
  a: number;
  b: number;
  /** Real audio before the B cue, in source seconds. */
  pickup?: number;
  /** PCM correlation around the already aligned version edit. */
  match?: number;
}

export function planDjAudition(style: Style | 'plain', a: CueTrack, b: CueTrack, cue: DjCue): TransitionPlan {
  const periodA = a.analysis.beat?.period ?? 0;
  const periodB = b.analysis.beat?.period ?? 0;
  const pickup = cue.pickup ?? 0;
  const automation: AutomationLane[] = [];
  const lane = (deck: 'A' | 'B', name: AutomationLane['lane'], points: Points) => automation.push({ deck, lane: name, points });
  const plan: TransitionPlan = {
    id: `dj-${style}-${a.hash.slice(0, 8)}-${b.hash.slice(0, 8)}`, version: PLANNER_VERSION,
    fromTrackId: a.id, toTrackId: b.id, method: 'crossfade', confidence: 0,
    reasons: [style === 'plain' ? 'Контрольный переход на тех же записях' : djStyles[style]],
    aExit: cue.a, bEntry: cue.b, duration: .18, gap: 0, swapAt: .015,
    tempoB: [[0, 1]], automation,
    gainA: normalizationGain(a.analysis, -16), gainB: normalizationGain(b.analysis, -16),
    debug: { audition: style },
  };
  const fadeA = (from: number, to: number) => lane('A', 'gain', [[0, 1], [from, 1], [to, 0]]);
  const openB = (end: number) => lane('B', 'gain', [[0, 0], [end, 1]]);
  const locked = (limit = .04) => {
    if (!a.analysis.beat?.stable || !b.analysis.beat?.stable || Math.abs(periodA / periodB - 1) > limit)
      throw new Error('A stable 1:1 beat lock is required');
    return periodB / periodA;
  };

  switch (style) {
    case 'plain':
    case 'version':
      if (style === 'version' && !(Number.isFinite(cue.match) && cue.match! >= .8)) throw new Error('Unverified shared audio');
      fadeA(.001, .028);
      openB(.028);
      break;
    case 'blend':
    case 'relay': {
      const ratio = locked(.05);
      const leadBeats = style === 'blend' ? 16 : 8;
      const handoff = leadBeats * periodA;
      const release = handoff + (style === 'blend' ? 8 : 4) * periodA;
      const bassLead = style === 'blend' ? .90 : .46;
      plan.aExit -= handoff;
      plan.bEntry -= leadBeats * periodB;
      plan.swapAt = handoff;
      plan.duration = release + 3 * periodA;
      plan.tempoB = [[0, ratio], [release, ratio], [plan.duration, 1]];
      lane('A', 'gain', [[0, 1], [handoff * .5, .98], [handoff - .5 * periodA, .85],
        [handoff + periodA, .62], [release - periodA, .18], [release, 0]]);
      lane('A', 'low', [[0, 1], [handoff - bassLead * periodA, 1],
        [handoff - .09 * periodA, .50], [handoff + .42 * periodA, .04]]);
      lane('A', 'mid', [[0, 1], [handoff - periodA, .91], [handoff + .8 * periodA, .77], [release, .52]]);
      lane('A', 'high', [[0, 1], [handoff - periodA, .91], [release, .63]]);
      lane('B', 'gain', [[0, 0], [handoff * .30, .35], [handoff * .70, .65],
        [handoff, .88], [handoff + .90 * periodA, .98], [release, 1]]);
      lane('B', 'low', [[0, .06], [handoff - bassLead * periodA, .11],
        [handoff, .65], [handoff + .45 * periodA, 1]]);
      lane('B', 'mid', [[0, .53], [handoff - .5 * periodA, .64], [handoff + .6 * periodA, .79], [release, 1]]);
      lane('B', 'high', [[0, .72], [handoff, .92], [handoff + periodA, 1]]);
      break;
    }
    case 'fill': {
      const ratio = locked();
      if (pickup < periodB || pickup > 4.1 * periodB) throw new Error('Invalid drum pickup');
      const pre = pickup / ratio;
      const tail = 1.35 * periodA;
      plan.aExit -= pre;
      plan.bEntry -= pickup;
      plan.duration = pre + tail + .12;
      plan.swapAt = pre;
      plan.tempoB = [[0, ratio], [pre + tail, ratio], [plan.duration, 1]];
      lane('A', 'gain', [[0, 1], [pre * .54, .87], [pre, .72], [pre + tail * .57, .35], [pre + tail, 0]]);
      lane('A', 'mid', [[0, 1], [pre * .65, .75], [pre + tail, .52]]);
      lane('A', 'high', [[0, 1], [pre * .65, .70], [pre + tail, .44]]);
      lane('A', 'low', [[0, 1], [pre - .07, .9], [pre + .07, 0]]);
      lane('B', 'low', [[0, .12], [pre - .05, .12], [pre + .08, 1]]);
      lane('B', 'gain', [[0, 0], [pre * .25, .68], [pre * .76, .88], [pre + .24, 1]]);
      break;
    }
    case 'cuts': {
      const ratio = locked();
      const phrase = 4 * periodA;
      const tail = 1.2 * periodA;
      plan.aExit -= 2 * phrase;
      plan.bEntry -= 8 * periodB;
      plan.swapAt = 2 * phrase;
      plan.duration = plan.swapAt + tail + .12;
      plan.tempoB = [[0, ratio], [plan.swapAt + tail, ratio], [plan.duration, 1]];
      const cuts: Points = [[0, 1], [phrase, 1]];
      const tease: Points = [[0, .03], [phrase, .18]];
      for (const [beat, length] of [[.25, .5], [1.25, .5], [2.25, .25], [2.75, .25], [3.25, .25], [3.75, .125]]) {
        const time = phrase + beat * periodA, end = time + length * periodA;
        cuts.push([time - .009, 1], [time, 0], [end, 0], [end + .009, 1]);
        tease.push([time - .012, .18], [time + .012, .66], [end - .012, .66], [end + .014, .18]);
      }
      cuts.push([plan.swapAt - Math.min(.023, periodA * .06), .73], [plan.swapAt + .07, .32], [plan.swapAt + tail, 0]);
      tease.push([plan.swapAt - .025, .43], [plan.swapAt + .19, 1]);
      lane('A', 'gain', cuts);
      lane('A', 'low', [[0, 1], [phrase * .50, .83], [phrase, .32], [plan.swapAt + .06, 0]]);
      lane('A', 'filter', [[0, 0], [plan.swapAt, 0], [plan.swapAt + tail, .56]]);
      lane('B', 'gain', [[0, 0], [phrase * .72, .61], [phrase, .76], [plan.swapAt - .06, .76], [plan.swapAt + .18, 1]]);
      lane('B', 'low', [[0, .13], [phrase * .46, .23], [phrase, .82], [plan.swapAt + .06, 1]]);
      lane('B', 'mid', tease);
      lane('B', 'high', tease);
      break;
    }
    case 'double': {
      const ratio = locked();
      const bar = 4 * periodA, build = 2 * bar, trade = build + bar, release = trade + bar;
      plan.aExit -= build;
      plan.bEntry -= 8 * periodB;
      plan.swapAt = build;
      plan.duration = release + .20;
      plan.tempoB = [[0, ratio], [release, ratio], [plan.duration, 1]];
      lane('A', 'low', [[0, 1], [build - .07, .91], [build + .055, 0]]);
      lane('A', 'mid', [[0, 1], [build, .88], [trade - .13, .88], [trade + .28, .47], [release, .28]]);
      lane('A', 'high', [[0, 1], [build, .85], [trade, .72], [release, .28]]);
      lane('A', 'gain', [[0, 1], [trade, .96], [trade + .60 * bar, .52], [release + .08, 0]]);
      lane('B', 'gain', [[0, 0], [bar, .48], [build - .12, .75], [build + .063, 1]]);
      lane('B', 'low', [[0, .03], [build - .047, .03], [build + .067, 1]]);
      lane('B', 'mid', [[0, .20], [bar, .40], [build, .31], [trade - .13, .32], [trade + .25, .70], [release, 1]]);
      lane('B', 'high', [[0, .32], [build, .57], [trade, .79], [release, 1]]);
      break;
    }
    case 'three': {
      lockedPeriod(a);
      lockedPeriod(b);
      const cell = 3 * periodA;
      if (Math.abs(cell - 4 * periodB) * 3 > .045) throw new Error('3:4 period mismatch');
      const repeat = 3 * cell;
      const tail = .94 * periodA;
      const lead = 4 * periodB;
      plan.bEntry -= lead;
      plan.duration = repeat + tail + .20;
      plan.swapAt = repeat;
      plan.bDelay = repeat - lead;
      plan.loopA = { start: cue.a, end: cue.a + cell, until: cue.a + repeat + tail, crossfade: .008 };
      lane('A', 'gain', [[0, 1], [2 * cell, .94], [repeat - .075, .66], [repeat + .16, .39], [repeat + tail, 0]]);
      lane('A', 'low', [[0, 1], [repeat - .085, .73], [repeat + .09, 0]]);
      lane('A', 'filter', [[0, 0], [2 * cell, 0], [repeat, .15], [repeat + tail, .35]]);
      lane('B', 'gain', [[0, 0], [lead * .40, .37], [lead, .78], [lead + .58 * periodB, 1]]);
      lane('B', 'low', [[0, .06], [lead - .045, .12], [lead + .17, 1]]);
      lane('B', 'high', [[0, .49], [lead, .84], [lead + .26, 1]]);
      break;
    }
    case 'sample': {
      const ratio = locked();
      const cell = 2 * periodA, end = 2 * cell, lead = periodA;
      plan.bEntry -= periodB;
      plan.bDelay = cell - lead;
      plan.swapAt = cell;
      plan.duration = end + .14;
      const bEnd = end - plan.bDelay;
      plan.tempoB = [[0, ratio], [bEnd - .06, ratio], [plan.duration - plan.bDelay, 1]];
      plan.loopA = { start: cue.a, end: cue.a + cell, until: cue.a + end, crossfade: .008 };
      lane('A', 'gain', [[0, 1], [cell, .72], [cell + .4 * periodA, .56], [end, 0]]);
      lane('A', 'low', [[0, 1], [cell - .065, .52], [cell + .055, 0]]);
      lane('A', 'filter', [[0, 0], [cell, .12], [end, .43]]);
      lane('B', 'gain', [[0, 0], [lead * .50, .43], [lead, .84], [lead + .4 * periodA, 1]]);
      lane('B', 'low', [[0, .12], [lead - .04, .24], [lead + .055, 1]]);
      break;
    }
    case 'backspin': {
      if (!(periodA > .2 && periodA < 1.1 && pickup >= .10 && pickup <= 1)) throw new Error('Invalid spin cue');
      const spin = backspinLength(periodA);
      plan.bEntry -= pickup;
      plan.bDelay = Math.max(spin * .37, spin + .09 - pickup);
      plan.swapAt = plan.bDelay + pickup;
      const opening = Math.max(.26, .85 * periodB);
      plan.duration = plan.swapAt + opening + .13;
      lane('A', 'gain', [[0, 1], [spin * .68, 1], [spin * .9, .68], [spin, 0]]);
      lane('A', 'filter', [[0, 0], [spin * .5, .12], [spin, .48]]);
      lane('B', 'gain', [[0, 0], [pickup * .50, .26], [pickup, .74], [pickup + opening, 1]]);
      lane('B', 'low', [[0, .17], [pickup, .68], [pickup + opening, 1]]);
      lane('B', 'filter', [[0, .34], [pickup, .12], [pickup + opening, 0]]);
      break;
    }
  }
  if (![plan.aExit, plan.bEntry, plan.duration, plan.gainA, plan.gainB].every(Number.isFinite)
    || plan.aExit < .2 || plan.bEntry < 0 || plan.aExit + plan.duration >= a.duration
    || plan.bEntry + plan.duration - (plan.bDelay ?? 0) + 6 >= b.duration) throw new Error('Cue exceeds source audio');
  return plan;
}

function lockedPeriod(track: CueTrack) {
  if (!track.analysis.beat?.stable || track.analysis.beat.confidence < .7 || track.analysis.beat.period <= 0)
    throw new Error('A stable beat grid is required');
}

export function backspinLength(period: number) {
  return Math.min(.8, Math.max(.46, 1.25 * period));
}

/** Reverse a full-mix slice at increasing speed in the audition buffer only. */
export function spinAuditionPcm(pcm: StereoPcm, start: number, length: number) {
  const frame = Math.round(start * pcm.sampleRate);
  const count = Math.round(length * pcm.sampleRate);
  const fade = Math.round(.016 * pcm.sampleRate);
  const history = Math.ceil(count * 2.05);
  if (frame < history + 2 || frame + count > pcm.L.length || count < fade * 2) throw new Error('Insufficient PCM for backspin');
  for (const channel of [pcm.L, pcm.R]) {
    for (let i = 0; i < count; i++) {
      const t = i / count;
      const read = frame - i * (.55 + 1.5 * t);
      const base = Math.floor(read);
      const reversed = channel[base] + (channel[base + 1] - channel[base]) * (read - base);
      const edge = Math.min(1, i / fade);
      channel[frame + i] = (1 - edge) * channel[frame + i] + edge * reversed;
    }
  }
}

