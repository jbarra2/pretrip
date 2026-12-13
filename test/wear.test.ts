// What to wear or bring, in the trip check over HTTP: frost moving the
// leave-by time and the arrival, which hour frost is judged at, and the list
// itself. Places, TomTom and NWS are made up.

import { afterEach, describe, expect, test } from 'vitest';
import type { FetchLike } from '../src/upstream.ts';
import { fakeNws, fakeRoutes, json, NOW, nwsPeriod, POINTS_PATH, ROUTE_PATH, routeBody, seedPlace, start, type Harness, type StartOptions } from './helpers.ts';

const open: Harness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

// NOW is Tue Dec 8 2026, 11:00 AM in Los Angeles (19:00 UTC). The made-up
// TomTom takes 95 minutes for an arrive-by route, and 72 leaving now.
const HOME = { lat: 47.1, lon: -122.5 };
const WORK = { lat: 47.6, lon: -122.3 };
const HOME_GRID = '471,1225';

type Place = 'Home' | 'Work';
// A made-up NWS whose hours come from `f`, given each hour's UTC hour and place.
function weather(f: (utcHour: number, place: Place) => Record<string, unknown>) {
  return fakeNws({ hour: (s, url) => f(s.getUTCHours(), url.pathname.includes(HOME_GRID) ? 'Home' : 'Work') });
}
// Mild everywhere unless said otherwise: asks for nothing.
const MILD = { temperature: 60, probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 10 }, windSpeed: '5 mph' };
const temps = (home: (utcHour: number) => number, work: (utcHour: number) => number = () => 60) =>
  weather((hr, place) => ({ ...MILD, temperature: place === 'Home' ? home(hr) : work(hr) }));

async function harness(opts: StartOptions = {}) {
  const h = await start({ fetch: fakeRoutes(), ...opts });
  open.push(h);
  const home = seedPlace(h.db, 'Home', HOME.lat, HOME.lon);
  const work = seedPlace(h.db, 'Work', WORK.lat, WORK.lon);
  return { h, home, work };
}
const trip = (h: Harness, query: string) => h.req({ path: `/api/trip?${query}`, headers: { 'x-pretrip': '1' } });
const routeCalls = (h: Harness) => h.calls.filter((u) => ROUTE_PATH.test(u.pathname));

describe('nothing to wear or bring', () => {
  test('mild weather at both ends gives an empty list, and no extra time', async () => {
    const { h, home, work } = await harness({ nws: weather(() => MILD) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body.wear).toEqual([]);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM', extraMinutes: 0 });
    expect(res.body.now).toMatchObject({ extraMinutes: 0, arrival: { at: '2026-12-08T20:12:00.000Z' } });
  });

  test('with no weather at either end there is no list, and the times are the same as without frost', async () => {
    const { h, home, work } = await harness({ userAgent: undefined });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.wear).toBeNull();
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM', extraMinutes: 0 });
  });
});

describe('frost', () => {
  test('freezing when you would leave: the leave-by time is 10 minutes earlier, and frost is listed', async () => {
    const { h, home, work } = await harness({ nws: temps(() => 25) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    // TomTom leaves at 3:55 PM for 5:30 PM; the buffer makes 3:45 PM, frost 3:35 PM.
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', at: '2026-12-08T23:35:00.000Z', time: '3:35 PM', minutesFromNow: 275, travelMinutes: 95, extraMinutes: 10 });
    expect(res.body.weather.start).toMatchObject({ when: 'leave', at: '2026-12-08T23:35:00.000Z', temperatureF: 25 });
    expect(res.body.wear).toEqual([
      { kind: 'frost', minutes: 10 },
      { kind: 'jacket', place: 'Home', temperatureF: 25 },
    ]);
  });

  test('the frost minutes are their own, not the buffer', async () => {
    // With a 15 minute buffer, TomTom's 3:55 PM becomes 3:40 PM, and frost 3:30 PM.
    const { h, home, work } = await harness({ bufferMinutes: 15, nws: temps(() => 25) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.bufferMinutes).toBe(15);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', at: '2026-12-08T23:30:00.000Z', time: '3:30 PM', extraMinutes: 10 });
    expect(res.body.now).toMatchObject({ extraMinutes: 10, arrival: { at: '2026-12-08T20:22:00.000Z' } });
    expect(res.body.wear[0]).toEqual({ kind: 'frost', minutes: 10 });
  });

  test('freezing now with no arrive-by route: leaving now counts frost, and the list says so', async () => {
    const routes = fakeRoutes();
    const { h, home, work } = await harness({ fetch: async (u, i) => (u.searchParams.has('arriveAt') ? json({}, 500) : routes(u, i)), nws: temps(() => 30) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.leave).toBeNull();
    expect(res.body.now).toMatchObject({ extraMinutes: 10, arrival: { at: '2026-12-08T20:22:00.000Z' } });
    expect(res.body.wear[0]).toEqual({ kind: 'frost', minutes: 10 });
  });

  test('when frost pushes the leave-by time into the past and no route leaves now, the plan still counts it', async () => {
    const routes = fakeRoutes();
    const { h, home, work } = await harness({ fetch: async (u, i) => (u.searchParams.has('arriveAt') ? routes(u, i) : json({}, 500)), nws: temps(() => 30) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:50`);
    expect(res.body.leave).toEqual({ kind: 'leave-now', arrival: null, lateMinutes: null, spareMinutes: null, extraMinutes: 10 });
    expect(res.body.now).toBeNull();
    expect(res.body.wear[0]).toEqual({ kind: 'frost', minutes: 10 });
  });

  test('exactly 32 F is frost; 33 F is not', async () => {
    const at32 = await harness({ nws: temps(() => 32) });
    expect((await trip(at32.h, `from=${at32.home}&to=${at32.work}&arriveBy=17:30`)).body.leave).toMatchObject({ time: '3:35 PM', extraMinutes: 10 });
    const at33 = await harness({ nws: temps(() => 33) });
    const res = await trip(at33.h, `from=${at33.home}&to=${at33.work}&arriveBy=17:30`);
    expect(res.body.leave).toMatchObject({ time: '3:45 PM', extraMinutes: 0 });
    expect(res.body.wear).toEqual([{ kind: 'jacket', place: 'Home', temperatureF: 33 }]);
  });

  test("is judged at the time you'd leave without it, even when the 10 minutes cross into another hour", async () => {
    // Arriving by 4:50 PM, you'd leave at 3:05 PM (the 23:00 UTC hour); frost
    // makes it 2:55 PM, in the hour before.
    const frosty = await harness({ nws: temps((hr) => (hr === 23 ? 30 : 40)) });
    const res = await trip(frosty.h, `from=${frosty.home}&to=${frosty.work}&arriveBy=16:50`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', at: '2026-12-08T22:55:00.000Z', time: '2:55 PM', extraMinutes: 10 });
    // The weather shown is for when you really leave.
    expect(res.body.weather.start).toMatchObject({ at: '2026-12-08T22:55:00.000Z', temperatureF: 40 });
    expect(res.body.wear[0]).toEqual({ kind: 'frost', minutes: 10 });
    // It's 40 F now, so leaving now counts no frost time.
    expect(res.body.now).toMatchObject({ extraMinutes: 0, arrival: { at: '2026-12-08T20:12:00.000Z' } });

    // Freezing only in the hour before is not frost: you leave at 3:05 PM.
    const before = await harness({ nws: temps((hr) => (hr === 23 ? 33 : 20)) });
    const res2 = await trip(before.h, `from=${before.home}&to=${before.work}&arriveBy=16:50`);
    expect(res2.body.leave).toMatchObject({ kind: 'leave-by', at: '2026-12-08T23:05:00.000Z', extraMinutes: 0 });
    expect(res2.body.weather.start).toMatchObject({ temperatureF: 33 });
    expect(res2.body.wear.map((i: { kind: string }) => i.kind)).not.toContain('frost');
  });

  test('when frost pushes the leave-by time into the past: leave now, and the arrival counts the 10 minutes', async () => {
    // Arriving by 12:50 PM, you'd leave at 11:05 AM, 5 minutes from now.
    const mild = await harness({ nws: temps(() => 40) });
    expect((await trip(mild.h, `from=${mild.home}&to=${mild.work}&arriveBy=12:50`)).body.leave).toMatchObject({ kind: 'leave-by', time: '11:05 AM', minutesFromNow: 5 });

    const { h, home, work } = await harness({ nws: temps(() => 30) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:50`);
    // 11:00 AM, plus 10 minutes of scraping, plus 72 minutes of driving.
    expect(res.body.leave).toMatchObject({ kind: 'leave-now', arrival: { at: '2026-12-08T20:22:00.000Z', time: '12:22 PM' }, lateMinutes: 0, spareMinutes: 28, extraMinutes: 10 });
    expect(res.body.weather.start).toMatchObject({ when: 'now', at: '2026-12-08T19:00:00.000Z' });
    expect(res.body.wear[0]).toEqual({ kind: 'frost', minutes: 10 });
  });

  test("is judged after the buffer comes off, not at TomTom's departure", async () => {
    // Arriving by 4:40 PM, TomTom leaves at 3:05 PM (the 23:00 UTC hour) and
    // the buffer makes it 2:55 PM, in the hour before.
    const frosty = await harness({ nws: temps((hr) => (hr === 22 ? 30 : 40)) });
    const res = await trip(frosty.h, `from=${frosty.home}&to=${frosty.work}&arriveBy=16:40`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', at: '2026-12-08T22:45:00.000Z', time: '2:45 PM', minutesFromNow: 225, extraMinutes: 10 });

    const departing = await harness({ nws: temps((hr) => (hr === 23 ? 30 : 40)) });
    const res2 = await trip(departing.h, `from=${departing.home}&to=${departing.work}&arriveBy=16:40`);
    expect(res2.body.leave).toMatchObject({ kind: 'leave-by', time: '2:55 PM', extraMinutes: 0 });
  });

  test('is judged after the time TomTom arrives late by comes off too', async () => {
    // Asked for 5:42 PM, TomTom arrives 5 minutes late, at 5:47, leaving at
    // 4:12 PM (00:12 UTC). Leaving 5 minutes earlier, less the buffer, is
    // 3:57 PM, in the 23:00 UTC hour; the buffer alone would be 4:02 PM.
    const lateBy5: FetchLike = async (url, init) => {
      const asked = url.searchParams.get('arriveAt');
      if (!asked) return fakeRoutes()(url, init);
      const arrival = new Date(new Date(asked).getTime() + 5 * 60_000);
      return json(routeBody({ departure: new Date(arrival.getTime() - 95 * 60_000), arrival, travel: 95 * 60 }));
    };
    const { h, home, work } = await harness({ fetch: lateBy5, nws: temps((hr) => (hr === 23 ? 30 : 40)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:42`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', at: '2026-12-08T23:47:00.000Z', time: '3:47 PM', extraMinutes: 10 });
  });

  test('when frost judged at the leave-by time pushes it into the past, leaving now counts the same minutes', async () => {
    // It's 11:55 AM and 40 F. Arriving by 1:47 PM, you'd leave at 12:02 PM, in
    // the freezing noon hour; frost makes that 11:52, already gone.
    const clock = () => new Date('2026-12-08T19:55:00Z');
    const { h, home, work } = await harness({ clock, nws: temps((hr) => (hr === 20 ? 30 : 40)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=13:47`);
    // 11:55, plus 10 minutes of scraping, plus 72 of driving: 1:17 PM.
    expect(res.body.leave).toMatchObject({ kind: 'leave-now', arrival: { at: '2026-12-08T21:17:00.000Z', time: '1:17 PM' }, lateMinutes: 0, spareMinutes: 30, extraMinutes: 10 });
    expect(res.body.now).toMatchObject({ extraMinutes: 10, arrival: { at: '2026-12-08T21:17:00.000Z' } });
    expect(res.body.weather.start).toMatchObject({ when: 'now', at: '2026-12-08T19:55:00.000Z', temperatureF: 40 });
    expect(res.body.wear[0]).toEqual({ kind: 'frost', minutes: 10 });
  });

  test('a working forecast that stops before you leave adds no frost time', async () => {
    // Only two freezing hours this evening; leaving tomorrow at 6:45 AM.
    const normal = fakeNws();
    const short = async () => json({ properties: { periods: [1, 2].map((hr) => nwsPeriod(new Date(Date.UTC(2026, 11, 9, hr)), { temperature: 20 })) } });
    const { h, home, work } = await harness({ nws: async (u, i) => (POINTS_PATH.test(u.pathname) ? normal(u, i) : short()) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=08:30`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '6:45 AM', extraMinutes: 0 });
    expect(res.body.now).toMatchObject({ extraMinutes: 0 });
    expect(res.body.wear).toBeNull();
  });

  test('already late and freezing now: you arrive 10 minutes later', async () => {
    const { h, home, work } = await harness({ nws: temps((hr) => (hr === 19 ? 30 : 45)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:00`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-now', arrival: { at: '2026-12-08T20:22:00.000Z' }, lateMinutes: 22, spareMinutes: 0, extraMinutes: 10 });
    expect(res.body.weather.end).toMatchObject({ when: 'arrive', at: '2026-12-08T20:22:00.000Z' });
    expect(res.body.wear[0]).toEqual({ kind: 'frost', minutes: 10 });
  });

  test('with no arrive-by time and freezing now: the arrival counts the 10 minutes', async () => {
    const { h, home, work } = await harness({ nws: temps(() => 30) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.leave).toBeNull();
    expect(res.body.now).toMatchObject({ travelMinutes: 72, extraMinutes: 10, arrival: { at: '2026-12-08T20:22:00.000Z', time: '12:22 PM' } });
    expect(res.body.weather.end).toMatchObject({ when: 'arrive', at: '2026-12-08T20:22:00.000Z' });
    expect(res.body.wear).toEqual([
      { kind: 'frost', minutes: 10 },
      { kind: 'jacket', place: 'Home', temperatureF: 30 },
    ]);
  });

  test('freezing only at the destination is a jacket, not frost', async () => {
    const { h, home, work } = await harness({ nws: temps(() => 60, () => 25) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.now).toMatchObject({ extraMinutes: 0, arrival: { at: '2026-12-08T20:12:00.000Z' } });
    expect(res.body.wear).toEqual([{ kind: 'jacket', place: 'Work', temperatureF: 25 }]);
  });

  test('freezing now but not when you leave: only the leaving-now arrival counts frost', async () => {
    const { h, home, work } = await harness({ nws: temps((hr) => (hr === 19 ? 30 : 45)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM', extraMinutes: 0 });
    expect(res.body.now).toMatchObject({ extraMinutes: 10, arrival: { at: '2026-12-08T20:22:00.000Z' } });
    expect(res.body.wear).toEqual([{ kind: 'jacket', place: 'Home', temperatureF: 45 }]);
  });

  test("when the start's forecast fails, no frost time is added and the list comes from the destination", async () => {
    const normal = temps(() => 25, () => 25);
    const nws: FetchLike = async (url, init) => (!POINTS_PATH.test(url.pathname) && url.pathname.includes(HOME_GRID) ? json({}, 500) : normal(url, init));
    const { h, home, work } = await harness({ nws });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM', extraMinutes: 0 });
    expect(res.body.weather.start).toBeNull();
    expect(res.body.wear).toEqual([{ kind: 'jacket', place: 'Work', temperatureF: 25 }]);
    expect(res.body.notes).toContain('Weather at Home unavailable right now (NWS: HTTP 500).');
  });

  test('costs no extra TomTom request, and a repeat inside 3 minutes costs none at all', async () => {
    const { h, home, work } = await harness({ nws: temps(() => 25) });
    const first = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(routeCalls(h)).toHaveLength(2);
    const again = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(routeCalls(h)).toHaveLength(2);
    expect(again.body.leave).toEqual(first.body.leave);
    expect(again.body.wear).toEqual(first.body.wear);
  });

  test('a frosty trip with every source working logs nothing', async () => {
    const { h, home, work } = await harness({ nws: temps(() => 25) });
    await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(h.logs).toEqual([]);
  });
});

describe('the rest of the list, over HTTP', () => {
  test('rain, wind and heat come from either end, naming the place', async () => {
    const nws = weather((_hr, place) =>
      place === 'Home'
        ? { ...MILD, windSpeed: '20 to 30 mph' }
        : { ...MILD, temperature: 91, probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 55 } },
    );
    const { h, home, work } = await harness({ nws });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.wear).toEqual([
      // The top of a wind range counts.
      { kind: 'wind', place: 'Home', windMph: 30 },
      { kind: 'rain', place: 'Work', rainChance: 55 },
      { kind: 'water', place: 'Work', temperatureF: 91 },
    ]);
  });

  test('on a tie, the list names where you start', async () => {
    const { h, home, work } = await harness({ nws: temps(() => 45, () => 45) });
    expect((await trip(h, `from=${home}&to=${work}`)).body.wear).toEqual([{ kind: 'jacket', place: 'Home', temperatureF: 45 }]);
    expect((await trip(h, `from=${work}&to=${home}`)).body.wear).toEqual([{ kind: 'jacket', place: 'Work', temperatureF: 45 }]);
  });

  test("a forecast's words ask for nothing, and never appear in the list", async () => {
    const nws = weather(() => ({ ...MILD, shortForecast: 'Heavy Rain, Freezing Fog <img src=x onerror=alert(1)>' }));
    const { h, home, work } = await harness({ nws });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start.summary).toContain('Heavy Rain');
    expect(res.body.wear).toEqual([]);

    const wet = weather(() => ({ ...MILD, temperature: 20, probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 90 }, shortForecast: 'Snow <b>now</b>' }));
    const w = await harness({ nws: wet });
    const res2 = await trip(w.h, `from=${w.home}&to=${w.work}`);
    expect(res2.body.wear.map((i: { kind: string }) => i.kind)).toEqual(['frost', 'rain', 'jacket']);
    expect(JSON.stringify(res2.body.wear)).not.toMatch(/Snow|<b>|now/);
  });

  test('an unknown chance of rain asks for nothing', async () => {
    const nws = weather(() => ({ ...MILD, probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: null } }));
    const { h, home, work } = await harness({ nws });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start.rainChance).toBeNull();
    expect(res.body.wear).toEqual([]);
  });
});

test('NOW is 11:00 AM in Los Angeles, as these tests assume', () => {
  expect(NOW.toISOString()).toBe('2026-12-08T19:00:00.000Z');
});
