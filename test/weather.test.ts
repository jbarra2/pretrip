// Weather in the trip check, over HTTP: which hour each end gets, how NWS is
// asked and how often, each place's own time zone, every way NWS can fail,
// and what never leaves the server. Places, TomTom and NWS are made up.

import { afterEach, describe, expect, test, vi } from 'vitest';
import { FORECAST_CACHE_MS, POINT_FRESH_MS } from '../src/weather.ts';
import type { FetchLike } from '../src/upstream.ts';
import { ALERTS_PATH, fakeNws, fakeRoutes, json, NOW, nwsPeriod, POINTS_PATH, ROUTE_PATH, seedPlace, start, type Harness, type StartOptions } from './helpers.ts';

const open: Harness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

// NOW is Tue Dec 8 2026, 11:00 AM in Los Angeles (PST, UTC-8). The fake NWS
// gives each hour a temperature of 30 plus its UTC hour, so 19:00 UTC is 49.
const HOME = { lat: 47.1, lon: -122.5 };
const WORK = { lat: 47.6, lon: -122.3 };

function movableClock(startAt = NOW) {
  let t = startAt.getTime();
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
}

async function harness(opts: StartOptions = {}) {
  const h = await start({ fetch: fakeRoutes({ clock: opts.clock }), ...opts });
  open.push(h);
  const home = seedPlace(h.db, 'Home', HOME.lat, HOME.lon);
  const work = seedPlace(h.db, 'Work', WORK.lat, WORK.lon);
  return { h, home, work };
}

const trip = (h: Harness, query: string) => h.req({ path: `/api/trip?${query}`, headers: { 'x-pretrip': '1' } });
const pointCalls = (h: Harness) => h.nwsCalls.filter((u) => POINTS_PATH.test(u.pathname));
const forecastCalls = (h: Harness) => h.nwsCalls.filter((u) => u.pathname.startsWith('/gridpoints/'));
// Every NWS call but the alerts, which are kept for 5 minutes instead of 45.
const weatherCalls = (h: Harness) => h.nwsCalls.filter((u) => !ALERTS_PATH.test(u.pathname));
const kept = (h: Harness) => h.db.prepare('SELECT name, time_zone AS zone, nws_hourly_url AS url, nws_checked_at AS at FROM places ORDER BY id').all();

// NWS answers points as usual but gives `forecast` for every forecast.
function nwsWithForecast(forecast: FetchLike): FetchLike {
  const normal = fakeNws();
  return async (url, init) => (POINTS_PATH.test(url.pathname) || ALERTS_PATH.test(url.pathname) ? normal(url, init) : forecast(url, init));
}

const zoneNote = (name: string) => `${name}'s time zone isn't known yet, so its times are in Pacific time.`;

describe('which hour each end gets', () => {
  test('leaving now: the start now, and the destination when you get there', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather).toEqual({
      start: { place: 'Home', when: 'now', at: '2026-12-08T19:00:00.000Z', time: '11:00 AM', day: 'Tue, Dec 8', today: true, temperatureF: 49, rainChance: 20, windMph: 8, summary: 'Mostly Cloudy' },
      end: { place: 'Work', when: 'arrive', at: '2026-12-08T20:12:00.000Z', time: '12:12 PM', day: 'Tue, Dec 8', today: true, temperatureF: 50, rainChance: 20, windMph: 8, summary: 'Mostly Cloudy' },
    });
    expect(res.body.notes).toEqual([]);
    expect(h.nwsCalls.map((u) => u.href).sort()).toEqual([
      'https://api.weather.gov/alerts/active?point=47.1,-122.5',
      'https://api.weather.gov/alerts/active?point=47.6,-122.3',
      'https://api.weather.gov/gridpoints/TST/471,1225/forecast/hourly',
      'https://api.weather.gov/gridpoints/TST/476,1223/forecast/hourly',
      'https://api.weather.gov/points/47.1,-122.5',
      'https://api.weather.gov/points/47.6,-122.3',
    ]);
  });

  test('with an arrive-by time: the start when you leave, and the destination at the arrive-by time', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    // TomTom leaves at 3:55 PM for 5:30 PM; with the 10-minute buffer, 3:45 PM.
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM' });
    expect(res.body.weather.start).toMatchObject({ place: 'Home', when: 'leave', at: '2026-12-08T23:45:00.000Z', time: '3:45 PM', temperatureF: 53 });
    expect(res.body.weather.end).toMatchObject({ place: 'Work', when: 'arrive', at: '2026-12-09T01:30:00.000Z', time: '5:30 PM', today: true, temperatureF: 31 });
  });

  test('tomorrow morning: both hours are tomorrow', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=08:30`);
    expect(res.body.weather.start).toMatchObject({ when: 'leave', at: '2026-12-09T14:45:00.000Z', time: '6:45 AM', day: 'Wed, Dec 9', today: false, temperatureF: 44 });
    expect(res.body.weather.end).toMatchObject({ when: 'arrive', at: '2026-12-09T16:30:00.000Z', time: '8:30 AM', day: 'Wed, Dec 9', today: false, temperatureF: 46 });
  });

  test('when the leave-by time has passed: the start now, and the destination when you would really arrive', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:00`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-now', lateMinutes: 12 });
    expect(res.body.weather.start).toMatchObject({ when: 'now', at: '2026-12-08T19:00:00.000Z', temperatureF: 49 });
    expect(res.body.weather.end).toMatchObject({ when: 'arrive', at: '2026-12-08T20:12:00.000Z', time: '12:12 PM', temperatureF: 50 });
  });

  test('late, with no route leaving now: the destination gets the arrive-by hour, the nearest time known', async () => {
    const routes = fakeRoutes();
    const { h, home, work } = await harness({ fetch: async (u, i) => (u.searchParams.has('arriveAt') ? routes(u, i) : json({}, 500)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:00`);
    expect(res.body.leave).toEqual({ kind: 'leave-now', arrival: null, lateMinutes: null, spareMinutes: null, extraMinutes: 0 });
    expect(res.body.weather.start).toMatchObject({ when: 'now', at: '2026-12-08T19:00:00.000Z' });
    expect(res.body.weather.end).toMatchObject({ when: 'arrive', at: '2026-12-08T20:00:00.000Z', time: '12:00 PM', temperatureF: 50 });
  });

  test("each end gets its own place's forecast", async () => {
    const { h, home, work } = await harness({ nws: fakeNws({ hour: (_start, url) => ({ shortForecast: `Grid ${url.pathname.split('/')[3]}` }) }) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start).toMatchObject({ place: 'Home', summary: 'Grid 471,1225' });
    expect(res.body.weather.end).toMatchObject({ place: 'Work', summary: 'Grid 476,1223' });
  });

  test('with no route, the destination gets the arrive-by hour, or now when no time was given', async () => {
    const { h, home, work } = await harness({ key: undefined });
    const arriving = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(arriving.body.weather.start).toMatchObject({ when: 'now', at: '2026-12-08T19:00:00.000Z' });
    expect(arriving.body.weather.end).toMatchObject({ when: 'arrive', at: '2026-12-09T01:30:00.000Z', temperatureF: 31 });
    const now = await trip(h, `from=${home}&to=${work}`);
    expect(now.body.weather.end).toMatchObject({ when: 'now', at: '2026-12-08T19:00:00.000Z', time: '11:00 AM', temperatureF: 49 });
    expect(now.body.sources).toMatchObject({ startWeather: 'cached', endWeather: 'cached' });
  });

  test('the hour is the one that holds the moment, not the nearest one', async () => {
    // 11:59:59 AM is still the 11 AM hour; noon is the next one.
    const clock = movableClock(new Date('2026-12-08T19:59:59Z'));
    const { h, home, work } = await harness({ clock: clock.now, key: undefined });
    expect((await trip(h, `from=${home}&to=${work}`)).body.weather.start.temperatureF).toBe(49);
    clock.advance(1000);
    expect((await trip(h, `from=${home}&to=${work}`)).body.weather.start.temperatureF).toBe(50);
  });
});

describe('how often NWS is asked', () => {
  test('each place is looked up once and kept, with its time zone', async () => {
    const { h, home, work } = await harness();
    await trip(h, `from=${home}&to=${work}`);
    expect(kept(h)).toEqual([
      { name: 'Home', zone: 'America/Los_Angeles', url: 'https://api.weather.gov/gridpoints/TST/471,1225/forecast/hourly', at: NOW.toISOString() },
      { name: 'Work', zone: 'America/Los_Angeles', url: 'https://api.weather.gov/gridpoints/TST/476,1223/forecast/hourly', at: NOW.toISOString() },
    ]);
  });

  test('a second check within 45 minutes asks NWS for no point or forecast; after that, only the forecasts again', async () => {
    const clock = movableClock();
    const { h, home, work } = await harness({ clock: clock.now });
    await trip(h, `from=${home}&to=${work}`);
    expect(weatherCalls(h)).toHaveLength(4);
    clock.advance(FORECAST_CACHE_MS - 1);
    const again = await trip(h, `from=${home}&to=${work}`);
    expect(again.body.sources).toMatchObject({ startWeather: 'cached', endWeather: 'cached' });
    expect(weatherCalls(h)).toHaveLength(4);
    clock.advance(1);
    const later = await trip(h, `from=${home}&to=${work}`);
    expect(later.body.sources).toMatchObject({ startWeather: 'ok', endWeather: 'ok' });
    expect(weatherCalls(h)).toHaveLength(6);
    expect(pointCalls(h)).toHaveLength(2);
  });

  test("a place's point is looked up again after 7 days; if that fails, the kept one is still used", async () => {
    const clock = movableClock();
    let pointsFail = false;
    const normal = fakeNws({ clock: clock.now });
    const nws: FetchLike = async (url, init) => (pointsFail && POINTS_PATH.test(url.pathname) ? json({}, 500) : normal(url, init));
    const { h, home, work } = await harness({ clock: clock.now, nws });
    await trip(h, `from=${home}&to=${work}`);
    clock.advance(POINT_FRESH_MS - 1);
    await trip(h, `from=${home}&to=${work}`);
    expect(pointCalls(h)).toHaveLength(2);
    clock.advance(1);
    await trip(h, `from=${home}&to=${work}`);
    expect(pointCalls(h)).toHaveLength(4);
    expect(kept(h)).toMatchObject([{ at: new Date(NOW.getTime() + POINT_FRESH_MS).toISOString() }, { at: new Date(NOW.getTime() + POINT_FRESH_MS).toISOString() }]);

    pointsFail = true;
    clock.advance(POINT_FRESH_MS);
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(pointCalls(h)).toHaveLength(6);
    expect(res.body.weather.start).toMatchObject({ place: 'Home', temperatureF: expect.any(Number) });
    expect(res.body.weather.end).toMatchObject({ place: 'Work' });
    expect(res.body.notes).toEqual([]);
  });

  test('NWS is told where a place is to 2 decimals only (about 1 km), however exactly it was saved', async () => {
    const { h } = await harness();
    const a = seedPlace(h.db, 'Exact A', 47.123456, -122.987654);
    const b = seedPlace(h.db, 'Exact B', 47.65432, -122.30001);
    await trip(h, `from=${a}&to=${b}`);
    expect(pointCalls(h).map((u) => u.pathname).sort()).toEqual(['/points/47.12,-122.99', '/points/47.65,-122.3']);
    for (const u of h.nwsCalls) expect(u.href).not.toMatch(/\d\.\d{3}/);
  });

  test('places that share a forecast fetch it once', async () => {
    const { h } = await harness();
    const a = seedPlace(h.db, 'Corner', 47.11, -122.51);
    const b = seedPlace(h.db, 'Shop', 47.12, -122.52);
    const res = await trip(h, `from=${a}&to=${b}`);
    expect(res.body.weather.start.place).toBe('Corner');
    expect(res.body.weather.end.place).toBe('Shop');
    expect(forecastCalls(h).map((u) => u.pathname)).toEqual(['/gridpoints/TST/471,1225/forecast/hourly']);
  });

  test('a failed forecast is not kept: the next check asks again', async () => {
    let fail = true;
    const normal = fakeNws();
    const { h, home, work } = await harness({ nws: nwsWithForecast(async (u, i) => (fail ? json({}, 503) : normal(u, i))) });
    expect((await trip(h, `from=${home}&to=${work}`)).body.sources).toMatchObject({ startWeather: 'unavailable', endWeather: 'unavailable' });
    fail = false;
    expect((await trip(h, `from=${home}&to=${work}`)).body.sources).toMatchObject({ startWeather: 'ok', endWeather: 'ok' });
    expect(forecastCalls(h)).toHaveLength(4);
  });
});

describe("each place's own time zone", () => {
  // Home is in Denver (Mountain time), Work in Los Angeles (Pacific).
  const denverHome = (lat: number) => (lat < 47.3 ? 'America/Denver' : 'America/Los_Angeles');

  test("between two zones: leaving in the start's zone, arriving in the destination's, every time naming its zone", async () => {
    const { h, home, work } = await harness({ nws: fakeNws({ zoneOf: denverHome }) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body.timeZones).toEqual({ from: 'America/Denver', to: 'America/Los_Angeles' });
    // 5:30 PM in Los Angeles, asked of TomTom in Los Angeles time.
    expect(h.calls.find((u) => u.searchParams.has('arriveAt'))!.searchParams.get('arriveAt')).toBe('2026-12-08T17:30:00-08:00');
    expect(res.body.arriveBy).toEqual({ at: '2026-12-09T01:30:00.000Z', time: '5:30 PM PST', day: 'Tue, Dec 8', today: true });
    // TomTom leaves at 3:55 PM Pacific; less the buffer, 3:45 PM Pacific is
    // 4:45 PM in Denver.
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', at: '2026-12-08T23:45:00.000Z', time: '4:45 PM MST', day: 'Tue, Dec 8' });
    expect(res.body.now.arrival).toEqual({ at: '2026-12-08T20:12:00.000Z', time: '12:12 PM PST', day: 'Tue, Dec 8', today: true });
    expect(res.body.weather.start).toMatchObject({ place: 'Home', when: 'leave', time: '4:45 PM MST' });
    expect(res.body.weather.end).toMatchObject({ place: 'Work', when: 'arrive', time: '5:30 PM PST' });
    expect(res.body.notes).toEqual([]);
  });

  test("the arrive-by time is in the destination's zone, even on the first check before any zone is kept", async () => {
    // Work is in Denver this time, and the trip goes there.
    const { h, home, work } = await harness({ nws: fakeNws({ zoneOf: (lat) => (lat > 47.3 ? 'America/Denver' : 'America/Los_Angeles') }) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(h.calls.find((u) => u.searchParams.has('arriveAt'))!.searchParams.get('arriveAt')).toBe('2026-12-08T17:30:00-07:00');
    expect(res.body.arriveBy).toMatchObject({ at: '2026-12-09T00:30:00.000Z', time: '5:30 PM MST' });
    // 95 minutes before, less 10: 3:45 PM Mountain is 2:45 PM in Los Angeles.
    expect(res.body.leave).toMatchObject({ at: '2026-12-08T22:45:00.000Z', time: '2:45 PM PST' });
  });

  test('between two zones, leaving now: the late arrival is in the destination\'s zone', async () => {
    const { h, home, work } = await harness({ nws: fakeNws({ zoneOf: denverHome }) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:00`);
    expect(res.body.leave).toEqual({
      kind: 'leave-now',
      arrival: { at: '2026-12-08T20:12:00.000Z', time: '12:12 PM PST', day: 'Tue, Dec 8', today: true },
      lateMinutes: 12,
      spareMinutes: 0,
      extraMinutes: 0,
    });
    expect(res.body.weather.start).toMatchObject({ when: 'now', time: '12:00 PM MST' });
    expect(res.body.weather.end).toMatchObject({ when: 'arrive', time: '12:12 PM PST' });
  });

  test("near midnight across two zones, each time's day is its own place's day", async () => {
    // 10:00 PM in Los Angeles on Tue Dec 8 is 11:00 PM in Denver. Work is in
    // Denver this time, and the arrival 72 minutes on is already Wednesday
    // there, though still Tuesday in Los Angeles.
    const clock = movableClock(new Date('2026-12-09T06:00:00Z'));
    const workInDenver = (lat: number) => (lat > 47.3 ? 'America/Denver' : 'America/Los_Angeles');
    const { h, home, work } = await harness({ clock: clock.now, nws: fakeNws({ clock: clock.now, zoneOf: workInDenver }) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.now.arrival).toEqual({ at: '2026-12-09T07:12:00.000Z', time: '12:12 AM MST', day: 'Wed, Dec 9', today: false });
    expect(res.body.weather.start).toMatchObject({ when: 'now', time: '10:00 PM PST', day: 'Tue, Dec 8', today: true });
    expect(res.body.weather.end).toMatchObject({ when: 'arrive', time: '12:12 AM MST', day: 'Wed, Dec 9', today: false });
  });

  test('near midnight across two zones, a missing forecast hour is named with its own day', async () => {
    const clock = movableClock(new Date('2026-12-09T06:00:00Z'));
    const points = fakeNws({ clock: clock.now, zoneOf: (lat) => (lat > 47.3 ? 'America/Denver' : 'America/Los_Angeles') });
    // Hours up to 07:00 UTC only: now is covered, the arrival at 07:12 is not.
    const short = async () => json({ properties: { periods: [4, 5, 6].map((hour) => nwsPeriod(new Date(Date.UTC(2026, 11, 9, hour)))) } });
    const { h, home, work } = await harness({ clock: clock.now, nws: async (u, i) => (POINTS_PATH.test(u.pathname) || ALERTS_PATH.test(u.pathname) ? points(u, i) : short()) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start).toMatchObject({ place: 'Home' });
    expect(res.body.notes).toEqual(['No forecast for Work at 12:12 AM MST (Wed, Dec 9).']);
  });

  test("an unknown destination zone is Pacific time, never the start's known zone", async () => {
    const zones = fakeNws({ zoneOf: denverHome });
    const { h, home, work } = await harness({ nws: async (u, i) => (u.pathname === '/points/47.6,-122.3' ? json({}, 404) : zones(u, i)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.timeZones).toEqual({ from: 'America/Denver', to: 'America/Los_Angeles' });
    expect(h.calls.find((u) => u.searchParams.has('arriveAt'))!.searchParams.get('arriveAt')).toBe('2026-12-08T17:30:00-08:00');
    expect(res.body.arriveBy.time).toBe('5:30 PM PST');
    expect(res.body.leave.time).toBe('4:45 PM MST');
    expect(res.body.notes).toContain(zoneNote('Work'));
    expect(res.body.notes).not.toContain(zoneNote('Home'));
  });

  test("an unknown start zone is Pacific time, never the destination's known zone", async () => {
    const zones = fakeNws({ zoneOf: (lat) => (lat > 47.3 ? 'America/Denver' : 'America/Los_Angeles') });
    const { h, home, work } = await harness({ nws: async (u, i) => (u.pathname === '/points/47.1,-122.5' ? json({}, 404) : zones(u, i)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.timeZones).toEqual({ from: 'America/Los_Angeles', to: 'America/Denver' });
    expect(h.calls.find((u) => u.searchParams.has('arriveAt'))!.searchParams.get('arriveAt')).toBe('2026-12-08T17:30:00-07:00');
    expect(res.body.arriveBy.time).toBe('5:30 PM MST');
    // 5:30 PM Mountain, less 95 minutes and the buffer, is 2:45 PM Pacific.
    expect(res.body.leave.time).toBe('2:45 PM PST');
    expect(res.body.notes).toContain(zoneNote('Home'));
    expect(res.body.notes).not.toContain(zoneNote('Work'));
  });

  test('a trip within one zone that is not Pacific: Mountain times, with no zone names', async () => {
    const { h, home, work } = await harness({ nws: fakeNws({ zoneOf: () => 'America/Denver' }) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.timeZones).toEqual({ from: 'America/Denver', to: 'America/Denver' });
    expect(h.calls.find((u) => u.searchParams.has('arriveAt'))!.searchParams.get('arriveAt')).toBe('2026-12-08T17:30:00-07:00');
    expect(res.body.arriveBy).toEqual({ at: '2026-12-09T00:30:00.000Z', time: '5:30 PM', day: 'Tue, Dec 8', today: true });
    expect(res.body.leave).toMatchObject({ at: '2026-12-08T22:45:00.000Z', time: '3:45 PM' });
    expect(res.body.now.arrival).toEqual({ at: '2026-12-08T20:12:00.000Z', time: '1:12 PM', day: 'Tue, Dec 8', today: true });
    expect(res.body.notes).toEqual([]);
  });

  test('a later check uses the kept zones without asking NWS for them', async () => {
    const clock = movableClock();
    const { h, home, work } = await harness({ clock: clock.now, nws: fakeNws({ zoneOf: denverHome }) });
    await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    clock.advance(FORECAST_CACHE_MS);
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(pointCalls(h)).toHaveLength(2);
    expect(res.body.timeZones).toEqual({ from: 'America/Denver', to: 'America/Los_Angeles' });
    expect(res.body.leave).toMatchObject({ time: '4:45 PM MST' });
  });

  test('in one zone, times carry no zone name', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.arriveBy.time).toBe('5:30 PM');
    expect(res.body.leave.time).toBe('3:45 PM');
  });

  test("until a place's zone is known its times are in Pacific time, and a note says so", async () => {
    const { h, home, work } = await harness({ userAgent: undefined });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body.timeZones).toEqual({ from: 'America/Los_Angeles', to: 'America/Los_Angeles' });
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM' });
    expect(res.body.weather).toEqual({ start: null, end: null });
    expect(res.body.sources).toMatchObject({ arriveByRoute: 'ok', leaveNowRoute: 'ok', startWeather: 'unavailable', endWeather: 'unavailable' });
    expect(res.body.notes).toEqual(['Weather unavailable: NWS_USER_AGENT is not set in .env.', zoneNote('Home'), zoneNote('Work')]);
    expect(h.nwsCalls).toHaveLength(0);
    expect(h.logs).toEqual([
      '[pretrip] Trip "Home" to "Work": weather at "Home" failed (NWS_USER_AGENT is not set)',
      '[pretrip] Trip "Home" to "Work": weather at "Work" failed (NWS_USER_AGENT is not set)',
    ]);
  });

  test('a zone NWS gives that is not a real zone is refused: nothing kept, Pacific time, and a note', async () => {
    const { h, home, work } = await harness({ nws: fakeNws({ zoneOf: () => 'Mars/Olympus_Mons' }) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body.timeZones).toEqual({ from: 'America/Los_Angeles', to: 'America/Los_Angeles' });
    expect(res.body.notes).toEqual([
      'Weather at Home unavailable right now (NWS: unexpected response).',
      'Weather at Work unavailable right now (NWS: unexpected response).',
      zoneNote('Home'),
      zoneNote('Work'),
    ]);
    expect(kept(h)).toEqual([
      { name: 'Home', zone: null, url: null, at: null },
      { name: 'Work', zone: null, url: null, at: null },
    ]);
    expect(forecastCalls(h)).toHaveLength(0);
  });
});

describe('when NWS fails, the routes still come back', () => {
  test('NWS answering 500 to everything: routes and leave-by as usual, weather empty, a note for each end', async () => {
    const { h, home, work } = await harness({ nws: async () => json({ detail: 'Unexpected Problem' }, 500) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM' });
    expect(res.body.now).toMatchObject({ travelMinutes: 72 });
    expect(res.body.weather).toEqual({ start: null, end: null });
    expect(res.body.sources).toEqual({ arriveByRoute: 'ok', leaveNowRoute: 'ok', startWeather: 'unavailable', endWeather: 'unavailable' });
    expect(res.body.notes).toEqual([
      // The weather and the alerts failed the same way: one note for each place.
      'Weather and alerts at Home unavailable right now (NWS: HTTP 500).',
      'Weather and alerts at Work unavailable right now (NWS: HTTP 500).',
      zoneNote('Home'),
      zoneNote('Work'),
    ]);
    expect(h.logs).toEqual([
      '[pretrip] Trip "Home" to "Work": weather at "Home" failed (NWS HTTP 500)',
      '[pretrip] Trip "Home" to "Work": weather at "Work" failed (NWS HTTP 500)',
      '[pretrip] Trip "Home" to "Work": alerts at "Home" failed (NWS HTTP 500)',
      '[pretrip] Trip "Home" to "Work": alerts at "Work" failed (NWS HTTP 500)',
    ]);
  });

  test('a forecast that never answers is given up on after the timeout, and the routes still come back', async () => {
    const hang: FetchLike = (_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    const { h, home, work } = await harness({ timeoutMs: 250, nws: nwsWithForecast(hang) });
    const started = Date.now();
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.body.now).toMatchObject({ travelMinutes: 72 });
    expect(res.body.weather).toEqual({ start: null, end: null });
    expect(res.body.notes).toEqual(['Weather at Home unavailable right now (NWS: timed out).', 'Weather at Work unavailable right now (NWS: timed out).']);
  });

  test("a place NWS doesn't cover says so", async () => {
    const normal = fakeNws();
    const { h, home, work } = await harness({ nws: async (u, i) => (u.pathname === '/points/47.6,-122.3' ? json({ title: 'Data Unavailable For Requested Point' }, 404) : normal(u, i)) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start).toMatchObject({ place: 'Home' });
    expect(res.body.weather.end).toBeNull();
    expect(res.body.sources).toMatchObject({ startWeather: 'ok', endWeather: 'unavailable' });
    expect(res.body.notes).toEqual(["No weather for Work: it's outside the area the National Weather Service covers.", zoneNote('Work')]);
    expect(h.logs).toEqual(['[pretrip] Trip "Home" to "Work": weather at "Work" failed (outside the area NWS covers)']);
  });

  test("a forecast that stops before today's arrival names the time alone", async () => {
    // Hours up to noon only: now (11 AM) is covered, the arrival at 12:12 PM is not.
    const upToNoon = async () => json({ properties: { periods: [17, 18, 19].map((hour) => nwsPeriod(new Date(Date.UTC(2026, 11, 8, hour)))) } });
    const { h, home, work } = await harness({ nws: nwsWithForecast(upToNoon) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start).toMatchObject({ place: 'Home', temperatureF: 49 });
    expect(res.body.notes).toEqual(['No forecast for Work at 12:12 PM.']);
  });

  test("a forecast that doesn't reach the hour says so", async () => {
    // Only hours that ended before now.
    const old = async () => json({ properties: { periods: [nwsPeriod(new Date(NOW.getTime() - 2 * 3600_000)), nwsPeriod(new Date(NOW.getTime() - 3600_000))] } });
    const { h, home, work } = await harness({ nws: nwsWithForecast(old) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=08:30`);
    expect(res.body.weather).toEqual({ start: null, end: null });
    expect(res.body.sources).toMatchObject({ startWeather: 'unavailable', endWeather: 'unavailable' });
    expect(res.body.notes).toEqual(['No forecast for Home at 6:45 AM (Wed, Dec 9).', 'No forecast for Work at 8:30 AM (Wed, Dec 9).']);
  });

  test('a forecast address that points anywhere else is never fetched, nor kept', async () => {
    const { h, home, work } = await harness({
      nws: async (u) => json({ properties: { forecastHourly: `https://evil.example${u.pathname}`, timeZone: 'America/Los_Angeles' } }),
    });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.status).toBe(200);
    expect(h.nwsCalls.every((u) => u.origin === 'https://api.weather.gov')).toBe(true);
    expect(weatherCalls(h).every((u) => POINTS_PATH.test(u.pathname))).toBe(true);
    expect(weatherCalls(h)).toHaveLength(2);
    expect(kept(h)).toEqual([
      { name: 'Home', zone: null, url: null, at: null },
      { name: 'Work', zone: null, url: null, at: null },
    ]);
    // Every NWS answer was the same wrong shape, so the weather and the alerts failed alike: one note.
    expect(res.body.notes).toContain('Weather and alerts at Home unavailable right now (NWS: unexpected response).');
  });

  test('NWS never delays the routes past its timeout, even when a new place waits for its zone', async () => {
    const hang: FetchLike = (_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    const { h, home, work } = await harness({ timeoutMs: 250, nws: hang });
    const started = Date.now();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM' });
  });
});

describe('what never leaves the server', () => {
  const UA = 'pretrip (owner@example.invalid)';
  const UA_SPELLINGS = [UA, encodeURIComponent(UA), 'owner@example.invalid', 'owner%40example.invalid', 'pretrip (owner'];

  test('the User-Agent and its email, even when NWS sends them back in its text and its errors', async () => {
    const normal = fakeNws({ hour: () => ({ shortForecast: `Rain. Questions? ${UA} or owner@example.invalid` }) });
    const nws: FetchLike = async (u, i) => {
      // Work's forecast fails with the User-Agent in the error body.
      if (u.pathname.includes('/476,1223/')) return json({ detail: `Request from ${UA} to ${u.href} failed` }, 500);
      return normal(u, i);
    };
    const { h, home, work } = await harness({ userAgent: UA, nws });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.weather.start.summary).toBe('Rain. Questions? [redacted] or [redacted]');
    expect(res.body.notes).toContain('Weather at Work unavailable right now (NWS: HTTP 500).');
    const everything = [res.text, ...h.logs].join('\n').toLowerCase();
    for (const s of UA_SPELLINGS) expect(everything).not.toContain(s.toLowerCase());
  });

  test('coordinates and NWS addresses, which hold them, in the answer or the log', async () => {
    const failing = await harness({ nws: async () => json({}, 500) });
    const outside = await harness({ nws: async () => json({ title: 'Data Unavailable For Requested Point' }, 404) });
    const unset = await harness({ userAgent: undefined });
    const fine = await harness();
    const answers = [
      await trip(failing.h, `from=${failing.home}&to=${failing.work}&arriveBy=17:30`),
      await trip(outside.h, `from=${outside.home}&to=${outside.work}`),
      await trip(unset.h, `from=${unset.home}&to=${unset.work}`),
      await trip(fine.h, `from=${fine.home}&to=${fine.work}&arriveBy=17:30`),
      await trip(fine.h, `from=${fine.home}&to=${fine.work}`),
    ];
    const logs = [failing, outside, unset, fine].flatMap((x) => x.h.logs);
    // Weather and alerts failing at both ends (4 lines), outside NWS's area the weather alone (2), and a missing
    // User-Agent once per end for the weather (2).
    expect(logs).toHaveLength(8);
    const everything = [...answers.map((r) => r.text), ...logs].join('\n');
    for (const s of ['47.1', '122.5', '47.6', '122.3', 'gridpoints', 'weather.gov', '/points/', 'TST']) expect(everything).not.toContain(s);
  });

  test("a place's kept forecast address and zone, in the saved-places list", async () => {
    const { h, home, work } = await harness({ nws: fakeNws({ zoneOf: () => 'America/Denver' }) });
    await trip(h, `from=${home}&to=${work}`);
    expect(kept(h).every((row: any) => row.url !== null)).toBe(true);
    const list = await h.req({ path: '/api/places' });
    expect(list.body.places).toHaveLength(2);
    for (const place of list.body.places) expect(Object.keys(place).sort()).toEqual(['address', 'id', 'matchedAddress', 'name']);
    for (const s of ['gridpoints', 'weather.gov', 'America/', 'time_zone', 'hourly']) expect(list.text).not.toContain(s);
  });

  test('forecast text comes back as text, markup and all, for the page to show as text', async () => {
    const { h, home, work } = await harness({ nws: fakeNws({ hour: () => ({ shortForecast: '<img src=x onerror="alert(1)">Sunny' }) }) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start.summary).toBe('<img src=x onerror="alert(1)">Sunny');
    expect(res.headers['content-type']).toMatch(/^application\/json/);
  });
});

describe('the wiring the real server uses (appDeps)', () => {
  test("by default NWS is called with Node's fetch, the User-Agent, redirects refused and a 5-second timeout", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const tripwire = globalThis.fetch;
    const answer = fakeNws();
    // Stands in for Node's fetch for this one test: answers like NWS.
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://api.weather.gov/')) return tripwire(input, init);
      seen.push({ url, init });
      return answer(new URL(url), init ?? {});
    };
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    let timeoutCalls: unknown[][] = [];
    let res;
    try {
      const { h, home, work } = await harness({ nws: 'real', userAgent: 'pretrip-tests (nobody@example.invalid)' });
      res = await trip(h, `from=${home}&to=${work}`);
      timeoutCalls = [...timeouts.mock.calls];
    } finally {
      globalThis.fetch = tripwire;
      timeouts.mockRestore();
    }
    expect(res.body.weather.start).toMatchObject({ place: 'Home', temperatureF: 49 });
    expect(seen).toHaveLength(6);
    for (const s of seen) {
      expect(s.init?.redirect).toBe('error');
      expect(s.init?.signal).toBeInstanceOf(AbortSignal);
      expect(s.init?.headers).toEqual({ 'User-Agent': 'pretrip-tests (nobody@example.invalid)', Accept: 'application/geo+json' });
    }
    // Six NWS calls (two points, two forecasts, two alerts) and one TomTom route, each given 5 seconds.
    expect(timeoutCalls).toEqual([[5000], [5000], [5000], [5000], [5000], [5000], [5000]]);
  });
});

describe('an unknown rain chance', () => {
  test('stays unknown in the answer, not 0', async () => {
    const { h, home, work } = await harness({ nws: fakeNws({ hour: () => ({ probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: null } }) }) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start.rainChance).toBeNull();
    expect(res.body.weather.end.rainChance).toBeNull();
  });
});

describe('routes are unchanged by weather', () => {
  test('TomTom is asked exactly as before', async () => {
    const { h, home, work } = await harness();
    await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(h.calls.filter((u) => ROUTE_PATH.test(u.pathname))).toHaveLength(2);
    expect(h.calls.every((u) => u.origin === 'https://api.tomtom.com')).toBe(true);
  });
});

