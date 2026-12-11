import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api.ts';
import { crate, matchesPick, saveRecord } from '../src/components/onboarding/records.ts';

const pick = crate[0];
beforeEach(() => vi.restoreAllMocks());

describe('onboarding records', () => {
  it('accepts credited editions but not remixes, covers or unrelated artists', () => {
    expect(matchesPick(pick, { artist: 'Daft Punk, Pharrell Williams', title: 'Get Lucky (feat. Nile Rodgers)' })).toBe(true);
    expect(matchesPick(pick, { artist: 'Daft Punk', title: 'Get Lucky (Remix)' })).toBe(false);
    expect(matchesPick(pick, { artist: 'Daft Punk Tribute', title: 'Get Lucky (Cover)' })).toBe(false);
    expect(matchesPick(pick, { artist: 'Other Artist', title: 'Get Lucky' })).toBe(false);
  });

  it('likes a local track without calling any remote provider', async () => {
    const yandex = vi.spyOn(api, 'providerSearch');
    const publicSearch = vi.spyOn(api, 'publicSearch');
    const react = vi.spyOn(api, 'react').mockResolvedValue({ ok: true, value: 1 });
    await saveRecord({ ...pick, trackId: 'local-record' }, [], true);
    expect(react).toHaveBeenCalledWith('local-record', 1, true);
    expect(yandex).not.toHaveBeenCalled();
    expect(publicSearch).not.toHaveBeenCalled();
  });

  it('does not save unavailable selections', async () => {
    vi.spyOn(api, 'publicSearch').mockResolvedValue({ items: [] });
    const react = vi.spyOn(api, 'react');
    await expect(saveRecord(pick, [], false)).rejects.toThrow();
    expect(react).not.toHaveBeenCalled();
  });
});
