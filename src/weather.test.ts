// The weather service on its own: when a place's NWS point is looked up
// again, and how long forecasts are kept. NWS is a made-up stand-in.

import { describe, expect, test, vi } from 'vitest';
import { openDb } from './db.ts';
import { NwsError, type Hour, type Nws, type NwsPoint } from './nws.ts';
import { placeStore } from './places.ts';
import { FORECAST_CACHE_MAX, FORECAST_CACHE_MS, POINT_FRESH_MS, weatherService } from './weather.ts';

const T0 = new Date('2026-12-08T19:00:00Z');
const HOURLY = 'https://api.weather.gov/gridpoints/TST/471,1225/forecast/hourly';
const hours: Hour[] = [{ start: T0, end: new Date(T0.getTime() + 3600_000), temperatureF: 40, rainChance: 10, windMph: 5, summary: 'Clear' }];

function setUp(opts: { point?: () => Promise<NwsPoint> } = {}) {
  let t = T0.getTime();
  const now = () => new Date(t);
  const db = openDb(':memory:');
  const store = placeStore(db);
  const saved = store.add({ name: 'Home', address: '1 Example Rd', matchedAddress: '1 Example Rd (test)', lat: 47.1, lon: -122.5 }, T0);
  if (saved === 'full') throw new Error('full');
  const point = vi.fn(opts.point ?? (async () => ({ hourlyUrl: HOURLY, timeZone: 'America/Denver' })));
  const hourly = vi.fn(async (_url: string) => hours);
  const nws = { point, hourly } as unknown as Nws;
  const weather = weatherService({ nws, store, now });
  const home = () => store.find(saved.id)!;
  return { db, store, weather, point, hourly, home, advance: (ms: number) => (t += ms) };
}

describe('a place\'s NWS point', () => {
  test('is looked up once and kept, with its time zone', async () => {
    const s = setUp();
    expect(await s.weather.point(s.home())).toEqual({ ok: true, point: { hourlyUrl: HOURLY, timeZone: 'America/Denver' } });
    expect(s.point).toHaveBeenCalledWith(47.1, -122.5);
    expect(s.home()).toMatchObject({ timeZone: 'America/Denver', hourlyUrl: HOURLY, pointCheckedAt: T0.toISOString() });
    expect(await s.weather.point(s.home())).toEqual({ ok: true, point: { hourlyUrl: HOURLY, timeZone: 'America/Denver' } });
    expect(s.point).toHaveBeenCalledTimes(1);
  });

  test('is kept for 7 days, to the millisecond, then looked up again', async () => {
    const s = setUp();
    await s.weather.point(s.home());
    s.advance(POINT_FRESH_MS - 1);
    await s.weather.point(s.home());
    expect(s.point).toHaveBeenCalledTimes(1);
    s.advance(1);
    await s.weather.point(s.home());
    expect(s.point).toHaveBeenCalledTimes(2);
    expect(s.home().pointCheckedAt).toBe(new Date(T0.getTime() + POINT_FRESH_MS).toISOString());
    expect(POINT_FRESH_MS).toBe(7 * 24 * 3600_000);
  });

  test('a clock that went back looks it up again', async () => {
    const s = setUp();
    await s.weather.point(s.home());
    s.advance(-1);
    await s.weather.point(s.home());
    expect(s.point).toHaveBeenCalledTimes(2);
  });

  test('when looking it up again fails, the kept one is still used', async () => {
    let fail = false;
    const s = setUp({
      point: async () => {
        if (fail) throw new NwsError('failed', 'timed out');
        return { hourlyUrl: HOURLY, timeZone: 'America/Denver' };
      },
    });
    await s.weather.point(s.home());
    fail = true;
    s.advance(POINT_FRESH_MS);
    expect(await s.weather.point(s.home())).toEqual({ ok: true, point: { hourlyUrl: HOURLY, timeZone: 'America/Denver' } });
    // Still the first lookup's time, so the next check tries again.
    expect(s.home().pointCheckedAt).toBe(T0.toISOString());
  });

  test('with nothing kept, a failed lookup is a failure, and nothing is stored', async () => {
    const s = setUp({ point: async () => Promise.reject(new NwsError('outside-coverage')) });
    const r = await s.weather.point(s.home());
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.reason).toBe('outside-coverage');
    expect(s.home()).toMatchObject({ timeZone: null, hourlyUrl: null, pointCheckedAt: null });
  });

  test('a kept point that no longer looks right is looked up again, never used', async () => {
    const s = setUp();
    await s.weather.point(s.home());
    // Written behind pretrip's back: a zone no clock knows, and a forecast
    // address the table lets through but pretrip would never fetch.
    s.db.prepare("UPDATE places SET time_zone = 'Not/AZone'").run();
    expect(await s.weather.point(s.home())).toEqual({ ok: true, point: { hourlyUrl: HOURLY, timeZone: 'America/Denver' } });
    s.db.prepare("UPDATE places SET nws_hourly_url = 'https://api.weather.gov/gridpoints/SEW/1,1?x=/forecast/hourly'").run();
    expect(await s.weather.point(s.home())).toEqual({ ok: true, point: { hourlyUrl: HOURLY, timeZone: 'America/Denver' } });
    // A real zone, but not one NWS would ever give.
    s.db.prepare("UPDATE places SET time_zone = 'Europe/London'").run();
    expect(await s.weather.point(s.home())).toEqual({ ok: true, point: { hourlyUrl: HOURLY, timeZone: 'America/Denver' } });
    expect(s.point).toHaveBeenCalledTimes(4);
    expect(s.home()).toMatchObject({ timeZone: 'America/Denver', hourlyUrl: HOURLY });
  });

  test('a kept point whose time cannot be read is looked up again, and still used if that fails', async () => {
    let fail = false;
    const s = setUp({
      point: async () => {
        if (fail) throw new NwsError('failed', 'timed out');
        return { hourlyUrl: HOURLY, timeZone: 'America/Denver' };
      },
    });
    await s.weather.point(s.home());
    s.db.prepare("UPDATE places SET nws_checked_at = 'not a time'").run();
    fail = true;
    expect(await s.weather.point(s.home())).toEqual({ ok: true, point: { hourlyUrl: HOURLY, timeZone: 'America/Denver' } });
    expect(s.point).toHaveBeenCalledTimes(2);
  });

  test('a lookup that finishes after the place was deleted and saved again somewhere else keeps nothing for the new place', async () => {
    let finish!: (p: NwsPoint) => void;
    const s = setUp({ point: () => new Promise<NwsPoint>((resolve) => (finish = resolve)) });
    const old = s.home();
    const lookup = s.weather.point(old);
    // While NWS is still answering, the place is deleted and a new one saved
    // under the same ID, somewhere else.
    s.store.remove(old.id);
    const again = s.store.add({ name: 'Home', address: '9 Other Rd', matchedAddress: '9 Other Rd (test)', lat: 39.7, lon: -105 }, T0);
    expect(again !== 'full' && again.id).toBe(old.id);
    finish({ hourlyUrl: HOURLY, timeZone: 'America/Denver' });
    expect(await lookup).toEqual({ ok: true, point: { hourlyUrl: HOURLY, timeZone: 'America/Denver' } });
    expect(s.store.find(old.id)).toMatchObject({ lat: 39.7, timeZone: null, hourlyUrl: null, pointCheckedAt: null });
  });

  test('a new place with the same ID and only one coordinate the same still keeps nothing', async () => {
    for (const moved of [
      { lat: 47.1, lon: -105 },
      { lat: 39.7, lon: -122.5 },
    ]) {
      let finish!: (p: NwsPoint) => void;
      const s = setUp({ point: () => new Promise<NwsPoint>((resolve) => (finish = resolve)) });
      const old = s.home();
      const lookup = s.weather.point(old);
      s.store.remove(old.id);
      s.store.add({ name: 'Home', address: '9 Other Rd', matchedAddress: '9 Other Rd (test)', ...moved }, T0);
      finish({ hourlyUrl: HOURLY, timeZone: 'America/Denver' });
      await lookup;
      expect(s.store.find(old.id), JSON.stringify(moved)).toMatchObject({ ...moved, timeZone: null, hourlyUrl: null, pointCheckedAt: null });
    }
  });

  test('an error that is not an NWS failure is not swallowed', async () => {
    const s = setUp({ point: async () => Promise.reject(new TypeError('bug')) });
    await expect(s.weather.point(s.home())).rejects.toThrow('bug');
  });
});

describe('forecasts', () => {
  const at = (url: string) => ({ ok: true as const, point: { hourlyUrl: url, timeZone: 'America/Denver' } });

  test('are kept for 45 minutes, to the millisecond', async () => {
    const s = setUp();
    expect(await s.weather.forecast(at(HOURLY))).toEqual({ ok: true, hours, cached: false });
    s.advance(FORECAST_CACHE_MS - 1);
    expect(await s.weather.forecast(at(HOURLY))).toEqual({ ok: true, hours, cached: true });
    s.advance(1);
    expect(await s.weather.forecast(at(HOURLY))).toEqual({ ok: true, hours, cached: false });
    expect(s.hourly).toHaveBeenCalledTimes(2);
    expect(FORECAST_CACHE_MS).toBe(45 * 60_000);
  });

  test(`up to ${FORECAST_CACHE_MAX} are kept; one more pushes out the oldest`, async () => {
    expect(FORECAST_CACHE_MAX).toBe(100);
    const s = setUp();
    const url = (i: number) => `https://api.weather.gov/gridpoints/TST/${i},1/forecast/hourly`;
    for (let i = 0; i < FORECAST_CACHE_MAX; i += 1) await s.weather.forecast(at(url(i)));
    for (let i = 0; i < FORECAST_CACHE_MAX; i += 1) {
      const r = await s.weather.forecast(at(url(i)));
      expect(r.ok && r.cached).toBe(true);
    }
    expect(s.hourly).toHaveBeenCalledTimes(FORECAST_CACHE_MAX);
    await s.weather.forecast(at(url(FORECAST_CACHE_MAX)));
    expect(s.hourly).toHaveBeenCalledTimes(FORECAST_CACHE_MAX + 1);
    const again = await s.weather.forecast(at(url(0)));
    expect(again.ok && again.cached).toBe(false);
    const kept = await s.weather.forecast(at(url(2)));
    expect(kept.ok && kept.cached).toBe(true);
  });

  test('a failed lookup passes its failure on without asking for a forecast', async () => {
    const s = setUp();
    const failed = { ok: false as const, error: new NwsError('no-user-agent') };
    expect(await s.weather.forecast(failed)).toBe(failed);
    expect(s.hourly).not.toHaveBeenCalled();
  });

  test('an error that is not an NWS failure is not swallowed', async () => {
    const s = setUp();
    s.hourly.mockRejectedValueOnce(new TypeError('bug'));
    await expect(s.weather.forecast(at(HOURLY))).rejects.toThrow('bug');
  });

  test('a failed forecast is a failure, and is not kept', async () => {
    const s = setUp();
    s.hourly.mockRejectedValueOnce(new NwsError('failed', 'HTTP 500'));
    const r = await s.weather.forecast(at(HOURLY));
    expect(!r.ok && r.error.message).toBe('HTTP 500');
    expect(await s.weather.forecast(at(HOURLY))).toEqual({ ok: true, hours, cached: false });
  });
});
