// The route cache on its own: one load shared by every check that asks while
// it runs, the newest routes kept up to the cap, and a late failure that
// never removes a newer route.

import { describe, expect, test, vi } from 'vitest';
import type { Route } from './tomtom.ts';
import { routeCache } from './trip.ts';

const T0 = new Date('2026-12-08T19:00:00Z');
const aRoute = (travelSeconds: number): Route => ({
  lengthMeters: 1000,
  travelSeconds,
  trafficSeconds: undefined,
  departure: T0,
  arrival: new Date(T0.getTime() + travelSeconds * 1000),
});

function deferred() {
  let resolve!: (r: Route) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Route>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('routeCache', () => {
  test('two asks for the same route before it arrives share one load', async () => {
    const get = routeCache(() => T0);
    const pending = deferred();
    const load = vi.fn(() => pending.promise);
    const first = get('k', load);
    const second = get('k', load);
    expect(load).toHaveBeenCalledTimes(1);
    pending.resolve(aRoute(60));
    expect(await first).toEqual({ route: aRoute(60), cached: false });
    expect(await second).toEqual({ route: aRoute(60), cached: true });
  });

  test('holds up to its cap: every route fits until one more pushes out the oldest', async () => {
    const get = routeCache(() => T0, 60_000, 3);
    const load = vi.fn(async () => aRoute(60));
    for (const k of ['a', 'b', 'c']) await get(k, load);
    for (const k of ['a', 'b', 'c']) expect((await get(k, load)).cached).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);

    await get('d', load);
    for (const k of ['b', 'c', 'd']) expect((await get(k, load)).cached).toBe(true);
    expect(load).toHaveBeenCalledTimes(4);
    expect((await get('a', load)).cached).toBe(false);
    expect(load).toHaveBeenCalledTimes(5);
  });

  test('a route loaded again counts as new, so it is not the next one pushed out', async () => {
    let t = T0.getTime();
    const get = routeCache(() => new Date(t), 60_000, 2);
    const load = vi.fn(async () => aRoute(60));
    await get('a', load);
    t += 30_000;
    await get('b', load);
    // 'a' is now too old and is loaded again; 'b' is the oldest route kept.
    t += 31_000;
    expect((await get('a', load)).cached).toBe(false);
    await get('c', load);
    expect((await get('a', load)).cached).toBe(true);
    expect((await get('b', load)).cached).toBe(false);
  });

  test('an old load that fails late never removes the newer route for the same trip', async () => {
    let t = T0.getTime();
    const get = routeCache(() => new Date(t), 60_000);
    const old = deferred();
    const first = get('k', () => old.promise);
    // The first load is now too old to share, so the next check loads again.
    t += 60_000;
    expect(await get('k', async () => aRoute(120))).toEqual({ route: aRoute(120), cached: false });

    old.reject(new Error('timed out'));
    await expect(first).rejects.toThrow('timed out');
    const load = vi.fn(async () => aRoute(180));
    expect(await get('k', load)).toEqual({ route: aRoute(120), cached: true });
    expect(load).not.toHaveBeenCalled();
  });
});
