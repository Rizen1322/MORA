import { describe, expect, it } from 'vitest';
import {
  buildVariantWordLines,
  copyTimestampsFromOriginal,
  matchSecondaryLine,
  parseLrcLines,
  romanizeLyrics,
  shiftLrcTimestamps,
} from '../src/lib/lyrics-sync.ts';

describe('lyrics-sync', () => {
  it('parses synced LRC timestamps and skips metadata headers', () => {
    const parsed = parseLrcLines('[ar:Artist]\n[00:10.50]Hello world\n[00:15.00]<00:15.00>Second <00:15.50>line');
    expect(parsed).toEqual([
      { t: 10.5, text: 'Hello world' },
      { t: 15, text: 'Second line' },
    ]);
  });

  it('builds word-synced intervals directly from timestamped translation LRC', () => {
    const res = buildVariantWordLines('[00:05.00]Привет мир\n[00:09.00]Вторая строка', [], 30);
    expect(res.synced).toBe(true);
    expect(res.lines).toHaveLength(2);
    expect(res.lines[0].t).toBe(5);
    expect(res.lines[0].words.map((w) => w.text.trim())).toEqual(['Привет', 'мир']);
    expect(res.lines[0].words[0].t).toBe(5);
    expect(res.lines[0].words[1].end).toBeGreaterThan(res.lines[0].words[0].end);
  });

  it('aligns plain translated lyrics 1:1 with original synced lines for word-sync', () => {
    const base = [
      { t: 12, text: 'First original line' },
      { t: 18, text: 'Second original line' },
    ];
    const res = buildVariantWordLines('Первая строка перевода\nВторая строка перевода', base, 40);
    expect(res.synced).toBe(true);
    expect(res.lines).toHaveLength(2);
    expect(res.lines[0].t).toBe(12);
    expect(res.lines[1].t).toBe(18);
    expect(res.lines[0].words.length).toBeGreaterThanOrEqual(3);
  });

  it('matches secondary lines by closest timestamp in dual mode', () => {
    const secondary = [
      { t: 10, text: 'Один', words: [] },
      { t: 20, text: 'Два', words: [] },
    ];
    expect(matchSecondaryLine({ t: 10.1 }, 0, secondary)?.text).toBe('Один');
    expect(matchSecondaryLine({ t: 50 }, 0, secondary)).toBeUndefined();
  });

  it('copies LRC timestamps from original onto plain translation lines', () => {
    const orig = '[ar:Test]\n[00:05.000]Hello\n[00:10.000]World';
    const stamped = copyTimestampsFromOriginal(orig, 'Привет\nМир');
    expect(stamped).toBe('[00:05.000]Привет\n[00:10.000]Мир');
  });

  it('shifts LRC line and word timestamps safely above zero', () => {
    expect(shiftLrcTimestamps('[00:01.000]<00:01.500>Test', 2)).toBe('[00:03.000]<00:03.500>Test');
    expect(shiftLrcTimestamps('[00:01.000]Early', -5)).toBe('[00:00.000]Early');
  });

  it('romanizes Cyrillic, Japanese Kana, and Korean Hangul while preserving LRC tags', () => {
    const sample = [
      '[ti:Demo]',
      '[00:05.000]Привет <00:05.500>мир',
      '[00:10.000]さくら と カタカナ',
      '[00:15.000]사랑해',
    ].join('\n');
    const rom = romanizeLyrics(sample);
    const lines = rom.split('\n');
    expect(lines[0]).toBe('[ti:Demo]');
    expect(lines[1]).toBe('[00:05.000]Privet <00:05.500>mir');
    expect(lines[2]).toContain('[00:10.000]sakura to katakana');
    expect(lines[3]).toBe('[00:15.000]saranghae');
  });
});
