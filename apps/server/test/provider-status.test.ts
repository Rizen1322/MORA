import { describe, expect, it, vi } from 'vitest';
import { StatusCache } from '../src/providers/base.ts';
import type { ProviderInfo } from '../src/providers/types.ts';

const connected = { id: 'fixture', status: 'connected' } as ProviderInfo;
const empty = { id: 'fixture', status: 'needs_credentials' } as ProviderInfo;

describe('provider status across screen refreshes', () => {
  it('shares a cold check among overlapping readers, rechecks on explicit refresh', async () => {
    const cache = new StatusCache(), check = vi.fn(async () => connected);
    const result = await Promise.all(Array.from({ length: 20 }, () => cache.get(false, check)));
    expect(result.every(x => x === connected)).toBe(true);
    expect(await cache.get(false, check)).toBe(connected);
    expect(check).toHaveBeenCalledTimes(1);
    await cache.get(true, check);
    expect(check).toHaveBeenCalledTimes(2);
  });
  it('never publishes an old account after disconnect, including to joined readers', async () => {
    const cache = new StatusCache();
    let release!: (value: ProviderInfo) => void;
    const held = new Promise<ProviderInfo>(resolve => { release = resolve; });
    const a = cache.get(false, () => held), b = cache.get(false, () => held);
    await Promise.resolve();
    cache.reset();
    const fresh = vi.fn(async () => empty);
    expect(await cache.get(false, fresh)).toBe(empty);
    release(connected);
    expect(await Promise.all([a, b, cache.get(false, fresh)])).toEqual([empty, empty, empty]);
    expect(fresh).toHaveBeenCalledTimes(1);
  });
  it('does not pin failures or lose the value of a newer in-flight check', async () => {
    const cache = new StatusCache();
    await expect(cache.get(false, async () => { throw new Error('fixture'); })).rejects.toThrow('fixture');
    expect(await cache.get(false, async () => connected)).toBe(connected);
    let release!: (value: ProviderInfo) => void;
    const next = new Promise<ProviderInfo>(resolve => { release = resolve; });
    const refresh = cache.get(true, () => next);
    const joined = cache.get(true, () => Promise.resolve(connected));
    release(empty);
    expect(await Promise.all([refresh, joined])).toEqual([empty, empty]);
  });
});
