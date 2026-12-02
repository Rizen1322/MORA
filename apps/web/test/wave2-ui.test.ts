import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTOMIX_SETTINGS, planTransition } from '@automix/core';
import { generateQr, qrSvgPath } from '../src/lib/qr.ts';
import { contrastRatio, deriveDynamicAccent } from '../src/lib/color.ts';
import { clearWaveformCache, downsamplePeaks, getCachedPeaks, loadTrackPeaks } from '../src/components/WaveformSeekbar.tsx';
import { extractDspBadges } from '../src/components/TransitionHud.tsx';
import { api } from '../src/lib/api.ts';

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

describe('QR code generator (apps/web/src/lib/qr.ts)', () => {
  it('generates valid Byte-mode QR matrix with finder, timing, and dark modules', () => {
    const payloads = [
      'http://192.168.1.42:4000/?token=abc123',
      JSON.stringify({ url: 'http://192.168.0.10:4000', token: 'mora-secret-token-01', name: 'Studio' }),
    ];
    for (const payload of payloads) {
      const qr = generateQr(payload);
      expect(qr.size).toBe(qr.version * 4 + 17);
      expect(qr.modules.length).toBe(qr.size);
      expect(qr.modules[0].length).toBe(qr.size);

      // Top-left 7x7 finder corners & center
      expect(qr.modules[0][0]).toBe(true);
      expect(qr.modules[0][6]).toBe(true);
      expect(qr.modules[6][0]).toBe(true);
      expect(qr.modules[3][3]).toBe(true);
      expect(qr.modules[1][1]).toBe(false);

      // Top-right & bottom-left finder centers
      expect(qr.modules[3][qr.size - 4]).toBe(true);
      expect(qr.modules[qr.size - 4][3]).toBe(true);

      // Fixed dark module
      expect(qr.modules[qr.size - 8][8]).toBe(true);

      // Timing pattern at row 6
      expect(qr.modules[6][8]).toBe(true);
      expect(qr.modules[6][9]).toBe(false);
      expect(qr.modules[6][10]).toBe(true);

      const path = qrSvgPath(qr, 2);
      expect(path.startsWith('M')).toBe(true);
      expect(path.length).toBeGreaterThan(100);
    }
  });
});

describe('Dynamic theme accent derivation (apps/web/src/lib/color.ts)', () => {
  it('ensures WCAG AA >= 4.5:1 contrast for --accent vs --on-accent across diverse cover palettes', () => {
    const samples: [number, number, number][] = [
      [250, 40, 40],
      [20, 30, 180],
      [245, 225, 60],
      [15, 15, 15],
      [235, 235, 235],
      [160, 85, 210],
    ];
    for (const rgb of samples) {
      const tokens = deriveDynamicAccent(rgb);
      const ratio = contrastRatio(hexToRgb(tokens.accent), hexToRgb(tokens.onAccent));
      expect(ratio).toBeGreaterThanOrEqual(4.5);
      expect(tokens.accentWash).toMatch(/^rgba\(/);
    }
  });
});

describe('WaveformSeekbar helpers', () => {
  beforeEach(() => {
    clearWaveformCache();
    vi.restoreAllMocks();
  });

  it('downsamples peaks cleanly to target bar count', () => {
    const raw = Array.from({ length: 400 }, (_, i) => (i % 4 === 0 ? 0.9 : 0.2));
    const bars = downsamplePeaks(raw, 48);
    expect(bars).toHaveLength(48);
    expect(bars.every((v) => v >= 0.08 && v <= 1)).toBe(true);
  });

  it('fetches and caches track peaks in memory LRU cache', async () => {
    const spy = vi.spyOn(api, 'analysis').mockResolvedValue({
      status: 'done',
      error: null,
      analysis: { peaks: [0.2, 0.8, 0.5] } as never,
    });
    const first = await loadTrackPeaks('track-1');
    const second = await loadTrackPeaks('track-1');
    expect(first).toEqual([0.2, 0.8, 0.5]);
    expect(second).toEqual([0.2, 0.8, 0.5]);
    expect(getCachedPeaks('track-1')).toEqual([0.2, 0.8, 0.5]);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('TransitionHud DSP badge extraction', () => {
  it('extracts Russian DSP badges from active plan lanes and effects', () => {
    const base = planTransition(
      { id: 'a', duration: 180, mixingAllowed: true, analysis: null },
      { id: 'b', duration: 180, mixingAllowed: true, analysis: null },
      DEFAULT_AUTOMIX_SETTINGS,
    );
    const enriched = {
      ...base,
      echo: { delay: 0.375, feedback: 0.4 },
      loopA: { start: 150, end: 154, until: 162, crossfade: 0.02 },
      automation: [
        ...base.automation,
        { deck: 'A' as const, lane: 'low' as const, points: [[0, 1], [4, 0]] as [number, number][] },
        { deck: 'A' as const, lane: 'hpf' as const, points: [[0, 20], [4, 600]] as [number, number][] },
      ],
    };
    const badges = extractDspBadges(enriched);
    expect(badges).toContain('Бас-свап');
    expect(badges).toContain('Фильтр');
    expect(badges).toContain('Эхо');
    expect(badges).toContain('Луп');
  });
});
