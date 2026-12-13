// The cache for outside answers on its own: one load shared by every caller
// that asks while it runs, answers kept for their time and no longer, the
// newest answers kept up to the cap, and failures never kept.

import { describe, expect, test, vi } from 'vitest';
import { ttlCache } from './cache.ts';

const T0 = new Date('2026-12-08T19:00:00Z');

function deferred() {
  let resolve!: (v: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clockAt(start = T0) {
  let t = start.getTime();
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
}

describe('ttlCache', () => {
  test('two asks for the same answer before it arrives share one load', async () => {
    const get = ttlCache<string>(() => T0, 60_000, 10);
    const pending = deferred();
    const load = vi.fn(() => pending.promise);
    const first = get('k', load);
    const second = get('k', load);
    expect(load).toHaveBeenCalledTimes(1);
    pending.resolve('answer');
    expect(await first).toEqual({ value: 'answer', cached: false });
    expect(await second).toEqual({ value: 'answer', cached: true });
  });

  test('an answer is kept for its time, to the millisecond, and then loaded again', async () => {
    const clock = clockAt();
    const get = ttlCache<string>(clock.now, 60_000, 10);
    const load = vi.fn(async () => 'answer');
    await get('k', load);
    clock.advance(59_999);
    expect((await get('k', load)).cached).toBe(true);
    clock.advance(1);
    expect((await get('k', load)).cached).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  test('a clock that went back loads again instead of trusting the old answer', async () => {
    const clock = clockAt();
    const get = ttlCache<string>(clock.now, 60_000, 10);
    const load = vi.fn(async () => 'answer');
    await get('k', load);
    clock.advance(-1);
    expect((await get('k', load)).cached).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  test('different keys are different answers', async () => {
    const get = ttlCache<string>(() => T0, 60_000, 10);
    expect(await get('a', async () => 'A')).toEqual({ value: 'A', cached: false });
    expect(await get('b', async () => 'B')).toEqual({ value: 'B', cached: false });
    expect(await get('a', async () => 'not used')).toEqual({ value: 'A', cached: true });
  });

  test('a failure is not kept: the next ask loads again', async () => {
    const get = ttlCache<string>(() => T0, 60_000, 10);
    await expect(get('k', async () => Promise.reject(new Error('timed out')))).rejects.toThrow('timed out');
    expect(await get('k', async () => 'answer')).toEqual({ value: 'answer', cached: false });
  });

  test('holds up to its cap: every answer fits until one more pushes out the oldest', async () => {
    const get = ttlCache<string>(() => T0, 60_000, 3);
    const load = vi.fn(async () => 'answer');
    for (const k of ['a', 'b', 'c']) await get(k, load);
    for (const k of ['a', 'b', 'c']) expect((await get(k, load)).cached).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);

    await get('d', load);
    for (const k of ['b', 'c', 'd']) expect((await get(k, load)).cached).toBe(true);
    expect(load).toHaveBeenCalledTimes(4);
    expect((await get('a', load)).cached).toBe(false);
    expect(load).toHaveBeenCalledTimes(5);
  });

  test('an answer loaded again counts as new, so it is not the next one pushed out', async () => {
    const clock = clockAt();
    const get = ttlCache<string>(clock.now, 60_000, 2);
    const load = vi.fn(async () => 'answer');
    await get('a', load);
    clock.advance(30_000);
    await get('b', load);
    // 'a' is now too old and is loaded again; 'b' is the oldest answer kept.
    clock.advance(31_000);
    expect((await get('a', load)).cached).toBe(false);
    await get('c', load);
    expect((await get('a', load)).cached).toBe(true);
    expect((await get('b', load)).cached).toBe(false);
  });

  test('an old load that fails late never removes the newer answer for the same key', async () => {
    const clock = clockAt();
    const get = ttlCache<string>(clock.now, 60_000, 10);
    const old = deferred();
    const first = get('k', () => old.promise);
    // The first load is now too old to share, so the next ask loads again.
    clock.advance(60_000);
    expect(await get('k', async () => 'newer')).toEqual({ value: 'newer', cached: false });

    old.reject(new Error('timed out'));
    await expect(first).rejects.toThrow('timed out');
    const load = vi.fn(async () => 'not used');
    expect(await get('k', load)).toEqual({ value: 'newer', cached: true });
    expect(load).not.toHaveBeenCalled();
  });
});
