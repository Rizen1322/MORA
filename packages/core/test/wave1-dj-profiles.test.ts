import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTOMIX_SETTINGS,
  DJ_LAB_STYLES,
  buildMixTracklist,
  chooseDjLabTransition,
  orderMixSet,
  type DjLabStyleId,
  type MixExportChapter,
  type MixSetItem,
} from '../src/index.ts';
import { creativeFinalists } from '../src/plan/creative-selection.ts';
import { planTransition } from '../src/plan/planner.ts';
import { creativeTrack } from './creative-fixtures.ts';

describe('DJ profiles, disabled styles, and preferredStyle override', () => {
  const a = creativeTrack('dj-a', 124);
  const b = creativeTrack('dj-b', 124);
  if (a.analysis) a.analysis.key = { tonic: 0, mode: 'major', name: 'C major', camelot: '8B', confidence: 0.9 };
  if (b.analysis) b.analysis.key = { tonic: 0, mode: 'major', name: 'C major', camelot: '8B', confidence: 0.9 };

  it('uses preferredStyle when enabled and tags directorReasons as manual', () => {
    const plan = chooseDjLabTransition(a, b, { ...DEFAULT_AUTOMIX_SETTINGS }, [], 'space-reverb-wash');
    expect(plan).not.toBeNull();
    const djLab = plan!.debug.djLab as { style: string; directorReasons: string[] };
    expect(djLab.style).toBe('space-reverb-wash');
    expect(djLab.directorReasons).toEqual(['выбрано вручную']);
  });

  it('ignores preferredStyle and candidates that are in disabledDjStyles', () => {
    const disabled: DjLabStyleId[] = ['space-reverb-wash'];
    const plan = chooseDjLabTransition(
      a,
      b,
      { ...DEFAULT_AUTOMIX_SETTINGS, disabledDjStyles: disabled },
      [],
      'space-reverb-wash',
    );
    expect(plan).not.toBeNull();
    expect((plan!.debug.djLab as { style: string }).style).not.toBe('space-reverb-wash');

    const allExceptOne = DJ_LAB_STYLES.map((s) => s.id).filter((id) => id !== 'submerge-emerge');
    const forced = chooseDjLabTransition(a, b, { ...DEFAULT_AUTOMIX_SETTINGS, disabledDjStyles: allExceptOne }, []);
    expect(forced).not.toBeNull();
    expect((forced!.debug.djLab as { style: string }).style).toBe('submerge-emerge');
  });

  it('skips shockers and loops in chill profile', () => {
    const blocked = new Set([
      'club-vinyl-brake', 'beat-gate-cut', 'double-drop',
      'fakeout-drop-swap', 'filter-stutter-drop', 'riser-tension-hijack', 'slam-on-the-one',
    ]);
    for (let i = 0; i < 6; i++) {
      const trA = creativeTrack(`chill-a-${i}`, 124);
      const trB = creativeTrack(`chill-b-${i}`, 128);
      const plan = chooseDjLabTransition(trA, trB, { ...DEFAULT_AUTOMIX_SETTINGS, djProfile: 'chill' }, []);
      if (plan) {
        expect(blocked.has((plan.debug.djLab as { style: string }).style)).toBe(false);
      }
    }
  });

  it('boosts club and chaos profiles distinctly', () => {
    const clubSet = new Set<string>();
    const chaosSet = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const trA = creativeTrack(`p-a-${i}`, 122);
      const trB = creativeTrack(`p-b-${i}`, 128);
      const clubPlan = chooseDjLabTransition(trA, trB, { ...DEFAULT_AUTOMIX_SETTINGS, djProfile: 'club' }, []);
      const chaosPlan = chooseDjLabTransition(trA, trB, { ...DEFAULT_AUTOMIX_SETTINGS, djProfile: 'chaos' }, ['slam-on-the-one']);
      if (clubPlan) clubSet.add((clubPlan.debug.djLab as { style: string }).style);
      if (chaosPlan) chaosSet.add((chaosPlan.debug.djLab as { style: string }).style);
    }
    expect(clubSet.size).toBeGreaterThan(0);
    expect(chaosSet.size).toBeGreaterThan(0);
  });

  it('keeps auto EQ off while honoring an explicit classic blend without EQ', () => {
    const settings = { ...DEFAULT_AUTOMIX_SETTINGS, eqHandoff: false };
    const plans = [planTransition(a, b, settings)];
    expect(chooseDjLabTransition(a, b, settings)).toBeNull();
    expect(creativeFinalists(plans, a, b, settings, null)).toBe(plans);
    const [chosen] = creativeFinalists(plans, a, b, settings, null, [], 'club-beatmatch-blend');
    expect(chosen.debug.djLab).toMatchObject({ style: 'club-beatmatch-blend' });
    expect(chosen.automation.map(l => l.lane)).toEqual(['gain', 'gain']);
  });

  it('threads preferredStyle through creativeFinalists', () => {
    const base = planTransition(a, b, DEFAULT_AUTOMIX_SETTINGS);
    const picked = creativeFinalists([base], a, b, DEFAULT_AUTOMIX_SETTINGS, null, [], 'spotify-4bar-s-drop');
    expect((picked[0].debug.djLab as { style: string }).style).toBe('spotify-4bar-s-drop');
  });
});

describe('orderMixSet arc mode', () => {
  const mk = (entryId: number, bpm: number, energy: number): MixSetItem => ({
    entryId,
    artist: `Artist ${entryId}`,
    bpm,
    camelot: '8A',
    energy,
    mixingAllowed: true,
  });

  it('builds energy up toward ~65% and cools down smoothly in arc mode', () => {
    const items = [
      mk(1, 100, 0.25),
      mk(2, 110, 0.4),
      mk(3, 128, 0.9),
      mk(4, 124, 0.75),
      mk(5, 118, 0.55),
      mk(6, 102, 0.3),
      mk(7, 130, 0.95),
      mk(8, 106, 0.35),
      mk(9, 122, 0.7),
      mk(10, 98, 0.2),
    ];
    const ordered = orderMixSet(items, 'arc');
    expect(ordered).toHaveLength(items.length);
    expect(ordered[0].entryId).toBe(1);
    const peakIndex = ordered.reduce((bestIdx, item, idx, arr) => ((item.energy ?? 0) > (arr[bestIdx].energy ?? 0) ? idx : bestIdx), 0);
    expect(peakIndex).toBeGreaterThanOrEqual(3);
    expect(peakIndex).toBeLessThanOrEqual(8);
    expect(ordered[ordered.length - 1].energy!).toBeLessThan(ordered[peakIndex].energy!);
  });
});

describe('buildMixTracklist', () => {
  const chapters: MixExportChapter[] = [
    { index: 1, trackId: 't1', title: 'Intro "Dawn"', artist: 'DJ One', startSec: 0, endSec: 125.5 },
    { index: 2, trackId: 't2', title: 'Peak Hour', artist: 'DJ Two', startSec: 125.5, endSec: 300, style: 'club-beatmatch-blend' },
  ];

  it('formats txt and cue tracklists accurately', () => {
    const txt = buildMixTracklist(chapters, 'txt', 'Friday Night');
    expect(txt).toContain('Friday Night');
    expect(txt).toContain('[00:00] 01. DJ One — Intro "Dawn"');
    expect(txt).toContain('[02:05] 02. DJ Two — Peak Hour [club-beatmatch-blend]');

    const cue = buildMixTracklist(chapters, 'cue', 'Friday "Night"');
    expect(cue).toContain('TITLE "Friday \'Night\'"');
    expect(cue).toContain('TRACK 01 AUDIO');
    expect(cue).toContain('INDEX 01 00:00:00');
    expect(cue).toContain('TRACK 02 AUDIO');
    expect(cue).toContain('INDEX 01 02:05:38');
  });
});
