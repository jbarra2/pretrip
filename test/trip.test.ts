// The trip check over HTTP: when to leave for an arrive-by time, the trip if
// you leave now, the route cache, and every way a check is refused or a
// source fails. Places and TomTom are made up.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ROUTE_CACHE_MAX, ROUTE_CACHE_MS } from '../src/trip.ts';
import type { FetchLike } from '../src/upstream.ts';
import { fakeNws, fakeRoutes, json, KEY_SPELLINGS, NOW, ROUTE_PATH, routeBody, seedPlace, start, type Harness, type StartOptions } from './helpers.ts';

const open: Harness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

// NOW is Tue Dec 8 2026, 11:00 AM in Los Angeles (PST, UTC-8).
const MINUTE = 60_000;

async function harness(opts: StartOptions = {}) {
  const h = await start({ fetch: fakeRoutes({ clock: opts.clock }), ...opts });
  open.push(h);
  const home = seedPlace(h.db, 'Home', 47.1, -122.5);
  const work = seedPlace(h.db, 'Work', 47.6, -122.3);
  return { h, home, work };
}

// The page sends X-Pretrip: 1 with every trip check.
const trip = (h: Harness, query: string, headers: Record<string, string> = {}) => h.req({ path: `/api/trip?${query}`, headers: { 'x-pretrip': '1', ...headers } });
const nothingKept = { time_zone: null, nws_hourly_url: null, nws_checked_at: null };
const routeCalls = (h: Harness) => h.calls.filter((u) => ROUTE_PATH.test(u.pathname));

// A made-up NWS that is 45 degrees F every hour, so no leave-by time gets frost minutes.
const aboveFreezing = fakeNws({ hour: () => ({ temperature: 45 }) });

function movableClock(start = NOW) {
  let t = start.getTime();
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
}

describe('the trip if you leave now', () => {
  test('one TomTom route: trip time, what traffic adds, distance and the arrival', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      from: { id: home, name: 'Home' },
      to: { id: work, name: 'Work' },
      timeZones: { from: 'America/Los_Angeles', to: 'America/Los_Angeles' },
      bufferMinutes: 10,
      arriveBy: null,
      leave: null,
      now: {
        travelMinutes: 72,
        trafficMinutes: 12,
        miles: 25,
        extraMinutes: 0,
        arrival: { at: '2026-12-08T20:12:00.000Z', time: '12:12 PM', day: 'Tue, Dec 8', today: true },
      },
      weather: {
        start: { place: 'Home', when: 'now', at: '2026-12-08T19:00:00.000Z', time: '11:00 AM', day: 'Tue, Dec 8', today: true, temperatureF: 49, rainChance: 20, windMph: 8, summary: 'Mostly Cloudy' },
        end: { place: 'Work', when: 'arrive', at: '2026-12-08T20:12:00.000Z', time: '12:12 PM', day: 'Tue, Dec 8', today: true, temperatureF: 50, rainChance: 20, windMph: 8, summary: 'Mostly Cloudy' },
      },
      alerts: { items: [], more: 0 },
      wear: [{ kind: 'jacket', place: 'Home', temperatureF: 49 }],
      // This made-up route comes with no line, so no incidents were asked for.
      incidents: null,
      sources: { arriveByRoute: null, leaveNowRoute: 'ok', startWeather: 'ok', endWeather: 'ok' },
      notes: [],
    });
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(call.origin).toBe('https://api.tomtom.com');
    expect(call.pathname).toBe('/routing/1/calculateRoute/47.100000,-122.500000:47.600000,-122.300000/json');
    expect(Object.fromEntries(call.searchParams)).toEqual({
      traffic: 'true',
      travelMode: 'car',
      routeType: 'fastest',
      // Leaving now, the route's line comes too, for the incidents along it.
      routeRepresentation: 'polyline',
      computeTravelTimeFor: 'all',
      key: expect.any(String),
    });
    expect(h.usage.today(NOW)).toBe(1);
  });

  test('a route with no no-traffic time says nothing about traffic', async () => {
    const { h, home, work } = await harness({
      fetch: async () => json(routeBody({ departure: NOW, arrival: new Date(NOW.getTime() + 30 * MINUTE), travel: 30 * 60 })),
    });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.now).toMatchObject({ travelMinutes: 30, trafficMinutes: null });
  });

  test('times in seconds round to the nearest minute, and miles to the nearest tenth', async () => {
    const cases = [
      // 4292 s is 71.5 minutes and 401 s of traffic is 6.7: both round up. 40234 m is 24.99996 mi.
      { travel: 4292, noTraffic: 3891, length: 40234, want: { travelMinutes: 72, trafficMinutes: 7, miles: 25 } },
      // 4210 s is 70.2 minutes and 380 s of traffic is 6.3: both round down. 40100 m is 24.917 mi.
      { travel: 4210, noTraffic: 3830, length: 40100, want: { travelMinutes: 70, trafficMinutes: 6, miles: 24.9 } },
    ];
    for (const c of cases) {
      const { h, home, work } = await harness({
        fetch: async () => json(routeBody({ departure: NOW, arrival: new Date(NOW.getTime() + c.travel * 1000), travel: c.travel, noTraffic: c.noTraffic, length: c.length })),
      });
      expect((await trip(h, `from=${home}&to=${work}`)).body.now).toMatchObject(c.want);
    }
  });

  test('a no-traffic time longer than the travel time means no traffic, never negative', async () => {
    const { h, home, work } = await harness({
      fetch: async () => json(routeBody({ departure: NOW, arrival: new Date(NOW.getTime() + 30 * MINUTE), travel: 1800, noTraffic: 2000 })),
    });
    expect((await trip(h, `from=${home}&to=${work}`)).body.now).toMatchObject({ trafficMinutes: 0 });
  });

  test('a hand-written TomTom answer in the recorded shape is read', async () => {
    const fixture = JSON.parse(await readFile(path.join(import.meta.dirname, 'fixtures', 'tomtom-route-leave-now.json'), 'utf8')) as unknown;
    const { h, home, work } = await harness({ fetch: async () => json(fixture) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.sources.leaveNowRoute).toBe('ok');
    expect(res.body.now).toEqual({
      travelMinutes: 48,
      trafficMinutes: 7,
      miles: 31.2,
      extraMinutes: 0,
      arrival: { at: '2026-12-08T19:48:00.000Z', time: '11:48 AM', day: 'Tue, Dec 8', today: true },
    });
  });
});

describe('leaving by an arrive-by time', () => {
  test("TomTom's departure for that arrival, minus the buffer", async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body.arriveBy).toEqual({ at: '2026-12-09T01:30:00.000Z', time: '5:30 PM', day: 'Tue, Dec 8', today: true });
    // 95 minutes of driving: TomTom leaves at 3:55 PM, so leave by 3:45 PM.
    expect(res.body.leave).toEqual({
      kind: 'leave-by',
      at: '2026-12-08T23:45:00.000Z',
      time: '3:45 PM',
      day: 'Tue, Dec 8',
      today: true,
      minutesFromNow: 285,
      travelMinutes: 95,
      extraMinutes: 0,
    });
    expect(res.body.now).toMatchObject({ travelMinutes: 72, trafficMinutes: 12 });
    expect(res.body.sources).toEqual({ arriveByRoute: 'ok', leaveNowRoute: 'ok', startWeather: 'ok', endWeather: 'ok' });
    expect(res.body.notes).toEqual([]);

    expect(h.calls).toHaveLength(2);
    const arriveBy = h.calls.find((u) => u.searchParams.has('arriveAt'))!;
    // From the start to the destination, like the route leaving now.
    expect(arriveBy.pathname).toBe('/routing/1/calculateRoute/47.100000,-122.500000:47.600000,-122.300000/json');
    expect(Object.fromEntries(arriveBy.searchParams)).toEqual({
      traffic: 'true',
      travelMode: 'car',
      routeType: 'fastest',
      routeRepresentation: 'summaryOnly',
      arriveAt: '2026-12-08T17:30:00-08:00',
      key: expect.any(String),
    });
    expect(h.calls.filter((u) => u.searchParams.get('computeTravelTimeFor') === 'all')).toHaveLength(1);
    expect(h.usage.today(NOW)).toBe(2);
  });

  test('a time already gone today means tomorrow', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=08:30`);
    expect(h.calls.find((u) => u.searchParams.has('arriveAt'))!.searchParams.get('arriveAt')).toBe('2026-12-09T08:30:00-08:00');
    expect(res.body.arriveBy).toEqual({ at: '2026-12-09T16:30:00.000Z', time: '8:30 AM', day: 'Wed, Dec 9', today: false });
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '6:45 AM', day: 'Wed, Dec 9', today: false });
  });

  test('the time right now also means tomorrow', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=11:00`);
    expect(res.body.arriveBy).toMatchObject({ day: 'Wed, Dec 9', today: false });
  });

  test('the buffer comes from the setting', async () => {
    const { h, home, work } = await harness({ bufferMinutes: 25 });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.bufferMinutes).toBe(25);
    expect(res.body.leave).toMatchObject({ time: '3:30 PM' });
  });

  test("a buffer of 0 is kept, not replaced by the default: leave at TomTom's departure", async () => {
    const { h, home, work } = await harness({ bufferMinutes: 0 });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.bufferMinutes).toBe(0);
    expect(res.body.leave).toMatchObject({ time: '3:55 PM' });
  });

  test('the first and last minute of the day are arrive-by times', async () => {
    const { h, home, work } = await harness();
    const last = await trip(h, `from=${home}&to=${work}&arriveBy=23:59`);
    expect(last.status).toBe(200);
    expect(last.body.arriveBy).toEqual({ at: '2026-12-09T07:59:00.000Z', time: '11:59 PM', day: 'Tue, Dec 8', today: true });
    const first = await trip(h, `from=${home}&to=${work}&arriveBy=00:00`);
    expect(first.status).toBe(200);
    expect(first.body.arriveBy).toEqual({ at: '2026-12-09T08:00:00.000Z', time: '12:00 AM', day: 'Wed, Dec 9', today: false });
  });

  test('the night clocks go back: 8:30 AM is in PST, not PDT', async () => {
    const clock = () => new Date('2026-11-01T06:00:00Z'); // Sat Oct 31, 11:00 PM PDT
    const { h, home, work } = await harness({ clock, fetch: fakeRoutes({ clock }) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=08:30`);
    expect(h.calls.find((u) => u.searchParams.has('arriveAt'))!.searchParams.get('arriveAt')).toBe('2026-11-01T08:30:00-08:00');
    expect(res.body.arriveBy).toMatchObject({ at: '2026-11-01T16:30:00.000Z', time: '8:30 AM', day: 'Sun, Nov 1' });
    expect(res.body.leave).toMatchObject({ time: '6:45 AM', minutesFromNow: 525 });
  });

  test('past the leave-by time: leave now, and how late you will be', async () => {
    const { h, home, work } = await harness();
    // Arrive by noon: TomTom leaves 10:25, so leave by 10:15, already gone.
    // Leaving now (11:00) with 72 minutes of driving arrives 12:12.
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:00`);
    expect(res.body.leave).toEqual({
      kind: 'leave-now',
      arrival: { at: '2026-12-08T20:12:00.000Z', time: '12:12 PM', day: 'Tue, Dec 8', today: true },
      lateMinutes: 12,
      spareMinutes: 0,
      extraMinutes: 0,
    });
  });

  test('past the leave-by time but still on time: the minutes to spare', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:30`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-now', lateMinutes: 0, spareMinutes: 18 });
  });
});

describe('the route cache', () => {
  test('the same trip within 3 minutes makes no TomTom call, and the arrival moves with the clock', async () => {
    const clock = movableClock();
    const { h, home, work } = await harness({ clock: clock.now, fetch: fakeRoutes({ clock: clock.now }) });
    expect((await trip(h, `from=${home}&to=${work}&arriveBy=17:30`)).body.sources).toEqual({ arriveByRoute: 'ok', leaveNowRoute: 'ok', startWeather: 'ok', endWeather: 'ok' });
    clock.advance(ROUTE_CACHE_MS - 1000);
    const again = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(routeCalls(h)).toHaveLength(2);
    expect(again.body.sources).toEqual({ arriveByRoute: 'cached', leaveNowRoute: 'cached', startWeather: 'cached', endWeather: 'cached' });
    expect(again.body.now.arrival.time).toBe('12:14 PM');
    expect(again.body.leave).toMatchObject({ time: '3:45 PM', minutesFromNow: 282 });
  });

  test('after 3 minutes TomTom is asked again', async () => {
    expect(ROUTE_CACHE_MS).toBe(3 * MINUTE);
    const clock = movableClock();
    const { h, home, work } = await harness({ clock: clock.now, fetch: fakeRoutes({ clock: clock.now }) });
    await trip(h, `from=${home}&to=${work}`);
    clock.advance(ROUTE_CACHE_MS);
    const again = await trip(h, `from=${home}&to=${work}`);
    expect(routeCalls(h)).toHaveLength(2);
    expect(again.body.sources.leaveNowRoute).toBe('ok');
  });

  test('a clock that goes backwards does not keep a cached route forever', async () => {
    const clock = movableClock();
    const { h, home, work } = await harness({ clock: clock.now, fetch: fakeRoutes({ clock: clock.now }) });
    await trip(h, `from=${home}&to=${work}`);
    clock.advance(-MINUTE);
    expect((await trip(h, `from=${home}&to=${work}`)).body.sources.leaveNowRoute).toBe('ok');
    expect(routeCalls(h)).toHaveLength(2);
  });

  test('another arrive-by time, or the trip the other way, is a separate route', async () => {
    const { h, home, work } = await harness();
    await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    await trip(h, `from=${home}&to=${work}&arriveBy=17:45`);
    await trip(h, `from=${work}&to=${home}`);
    expect(routeCalls(h)).toHaveLength(4);
  });

  test('a place saved again under a reused ID gets its own route, not the old one', async () => {
    const { h, home, work } = await harness();
    await trip(h, `from=${home}&to=${work}`);
    expect((await h.req({ method: 'DELETE', path: `/api/places/${work}` })).status).toBe(204);
    const again = seedPlace(h.db, 'Gym', 46.9, -122.9);
    expect(again).toBe(work);
    const res = await trip(h, `from=${home}&to=${again}`);
    expect(res.body.sources.leaveNowRoute).toBe('ok');
    expect(routeCalls(h).at(-1)!.pathname).toBe('/routing/1/calculateRoute/47.100000,-122.500000:46.900000,-122.900000/json');
  });

  test('a failed route is not kept: the next check asks again', async () => {
    let fail = true;
    const ok = fakeRoutes();
    const { h, home, work } = await harness({ fetch: async (u, i) => (fail ? json({}, 500) : ok(u, i)) });
    expect((await trip(h, `from=${home}&to=${work}`)).body.sources.leaveNowRoute).toBe('unavailable');
    fail = false;
    expect((await trip(h, `from=${home}&to=${work}`)).body.sources.leaveNowRoute).toBe('ok');
    expect(routeCalls(h)).toHaveLength(2);
  });

  test('two checks at once share one TomTom call', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ok = fakeRoutes();
    // Each check reads the clock once for itself and once in the route cache,
    // and the one TomTom call reads it once for the daily count: five reads
    // mean both checks have reached the cache while the call is still open.
    // With no NWS User-Agent, the weather reads no clock.
    let reads = 0;
    const { h, home, work } = await harness({
      userAgent: undefined,
      clock: () => {
        reads += 1;
        return NOW;
      },
      fetch: async (u, i) => {
        await gate;
        return ok(u, i);
      },
    });
    const both = Promise.all([trip(h, `from=${home}&to=${work}`), trip(h, `from=${home}&to=${work}`)]);
    await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(5));
    release();
    const [a, b] = await both;
    expect(a.body.now.travelMinutes).toBe(72);
    expect(b.body.now.travelMinutes).toBe(72);
    expect(routeCalls(h)).toHaveLength(1);
  });

  test('the cache holds a bounded number of routes', async () => {
    expect(ROUTE_CACHE_MAX).toBe(100);
    const { h, home } = await harness();
    const ids = [];
    for (let i = 0; i < 48; i += 1) ids.push(seedPlace(h.db, `P${i}`, 40 + i / 10, -120));
    for (const id of ids) for (const t of ['06:00', '07:00', '08:00']) await trip(h, `from=${home}&to=${id}&arriveBy=${t}`);
    const before = routeCalls(h).length;
    // Every forecast is still kept (49 of them, under that cache's cap).
    const cached = { arriveByRoute: 'cached', leaveNowRoute: 'cached', startWeather: 'cached', endWeather: 'cached' };
    // Each place added 4 routes, in this order: arrive by 06:00, leave now,
    // arrive by 07:00, arrive by 08:00. That is 192 routes, and the newest 100
    // are kept: from ids[23]'s first route on.
    expect((await trip(h, `from=${home}&to=${ids[40]}&arriveBy=07:00`)).body.sources).toEqual(cached);
    expect((await trip(h, `from=${home}&to=${ids[23]}&arriveBy=06:00`)).body.sources).toEqual(cached);
    expect(routeCalls(h).length).toBe(before);
    expect((await trip(h, `from=${home}&to=${ids[22]}&arriveBy=08:00`)).body.sources).toEqual({ arriveByRoute: 'ok', leaveNowRoute: 'ok', startWeather: 'cached', endWeather: 'cached' });
    // The first trip's routes were pushed out long ago.
    await trip(h, `from=${home}&to=${ids[0]}&arriveBy=06:00`);
    expect(routeCalls(h).length).toBe(before + 4);
  });
});

describe('refused checks', () => {
  const cases: [string, number, string][] = [
    ['', 400, "Pick where you start and where you're going."],
    ['from=1', 400, "Pick where you start and where you're going."],
    ['to=2', 400, "Pick where you start and where you're going."],
    ['from=1&to=1', 400, 'Pick two different places.'],
    ['from=0&to=2', 400, 'Place IDs are whole numbers.'],
    ['from=abc&to=2', 400, 'Place IDs are whole numbers.'],
    ['from=-1&to=2', 400, 'Place IDs are whole numbers.'],
    ['from=1.5&to=2', 400, 'Place IDs are whole numbers.'],
    ['from=01&to=2', 400, 'Place IDs are whole numbers.'],
    ['from=1&to=1234567890', 400, 'Place IDs are whole numbers.'],
    ['from=1&to=2&arriveBy=8:30', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&to=2&arriveBy=24:00', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&to=2&arriveBy=08:60', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&to=2&arriveBy=0830', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&to=2&arriveBy=08:30:00', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&to=2&arriveBy=', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&to=2&arriveBy=%2008:30', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&to=2&arriveBy=08:30%0A', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&to=2&arriveBy=08:30&arriveBy=09:00', 400, 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.'],
    ['from=1&from=2&to=2', 400, "Pick where you start and where you're going."],
    ['from=1&to=2&departAt=08:30', 400, 'Send only from, to and arriveBy.'],
    ['from=1&to=2&key=x', 400, 'Send only from, to and arriveBy.'],
    ['from=1&to=99', 404, 'There is no saved place with that ID.'],
    ['from=99&to=1', 404, 'There is no saved place with that ID.'],
  ];
  for (const [query, status, error] of cases) {
    test(`"${query}" is refused with ${status}, and costs no TomTom request and no weather lookup`, async () => {
      const { h } = await harness();
      const res = await trip(h, query);
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error });
      expect(h.calls).toHaveLength(0);
      expect(h.usage.today(NOW)).toBe(0);
      expect(h.nwsCalls).toHaveLength(0);
      expect(h.db.prepare('SELECT time_zone, nws_hourly_url, nws_checked_at FROM places').all()).toEqual([nothingKept, nothingKept]);
    });
  }

  test('a check from another site is refused before TomTom is asked', async () => {
    const { h, home, work } = await harness();
    expect((await trip(h, `from=${home}&to=${work}`, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await trip(h, `from=${home}&to=${work}`, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await trip(h, `from=${home}&to=${work}`, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect(h.calls).toHaveLength(0);
    expect(h.nwsCalls).toHaveLength(0);
  });

  test('a check without the X-Pretrip header (a plain link, an image, a form) is refused before TomTom is asked', async () => {
    const { h, home, work } = await harness();
    for (const value of [undefined, '0', 'true', '']) {
      const headers: Record<string, string> = value === undefined ? {} : { 'x-pretrip': value };
      const res = await h.req({ path: `/api/trip?from=${home}&to=${work}&arriveBy=17:30`, headers });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'Trip checks must come from the pretrip page (send the X-Pretrip: 1 header).' });
    }
    expect(h.calls).toHaveLength(0);
    expect(h.usage.today(NOW)).toBe(0);
    expect(h.nwsCalls).toHaveLength(0);
    expect(h.db.prepare('SELECT time_zone, nws_hourly_url, nws_checked_at FROM places').all()).toEqual([nothingKept, nothingKept]);
  });

  test('only GET: a POST to the trip is not found', async () => {
    const { h, home, work } = await harness();
    const res = await h.req({ method: 'POST', path: `/api/trip?from=${home}&to=${work}`, json: {} });
    expect(res.status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });

  test('the answer is not cached by the browser', async () => {
    const { h, home, work } = await harness();
    expect((await trip(h, `from=${home}&to=${work}`)).headers['cache-control']).toBe('no-store');
  });
});

describe('when TomTom is not there', () => {
  test('no key: the names and the arrive-by time still come back, with one note', async () => {
    const { h, home, work } = await harness({ key: undefined });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ from: { name: 'Home' }, to: { name: 'Work' }, arriveBy: { time: '5:30 PM' }, leave: null, now: null });
    expect(res.body.sources).toEqual({ arriveByRoute: 'unavailable', leaveNowRoute: 'unavailable', startWeather: 'ok', endWeather: 'ok' });
    expect(res.body.notes).toEqual(['Routes unavailable: TOMTOM_API_KEY is not set in .env.']);
    expect(h.logs).toEqual([
      '[pretrip] Trip "Home" to "Work": arrive-by route failed (TOMTOM_API_KEY is not set)',
      '[pretrip] Trip "Home" to "Work": leave-now route failed (TOMTOM_API_KEY is not set)',
    ]);
    expect(h.calls).toHaveLength(0);
  });

  test('the daily limit reached: no call, and the page is told why', async () => {
    const { h, home, work } = await harness({ limit: 0 });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    // The count starts again at midnight UTC: 4:00 PM in Los Angeles.
    expect(res.body.notes).toEqual(["TomTom's daily limit for pretrip (0 requests) is reached, so routes are unavailable. Try again after 4:00 PM."]);
    expect(res.body.sources).toEqual({ arriveByRoute: 'unavailable', leaveNowRoute: 'unavailable', startWeather: 'ok', endWeather: 'ok' });
    expect(h.logs).toEqual([
      "[pretrip] Trip \"Home\" to \"Work\": arrive-by route failed (TomTom's daily limit is reached)",
      "[pretrip] Trip \"Home\" to \"Work\": leave-now route failed (TomTom's daily limit is reached)",
    ]);
    expect(h.calls).toHaveLength(0);
  });

  test('the real limit of 2,000 is written with its comma', async () => {
    const { h, home, work } = await harness();
    for (let i = 0; i < 2000; i += 1) h.usage.reserve(NOW);
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.notes).toEqual(["TomTom's daily limit for pretrip (2,000 requests) is reached, so routes are unavailable. Try again after 4:00 PM."]);
  });

  test("the daily limit after 4 PM: try again tomorrow afternoon, naming the day, in the start's own zone", async () => {
    const late = await harness({ limit: 0, clock: () => new Date('2026-12-09T01:00:00Z') });
    const res = await trip(late.h, `from=${late.home}&to=${late.work}`);
    expect(res.body.notes).toEqual(["TomTom's daily limit for pretrip (0 requests) is reached, so routes are unavailable. Try again after 4:00 PM (Wed, Dec 9)."]);

    // Starting in Denver, midnight UTC is 5:00 PM there; the trip crosses into
    // Pacific time, so like every other time on it, this one names its zone.
    const denver = await harness({ limit: 0, nws: fakeNws({ zoneOf: (lat) => (lat < 47.3 ? 'America/Denver' : 'America/Los_Angeles') }) });
    const res2 = await trip(denver.h, `from=${denver.home}&to=${denver.work}`);
    expect(res2.body.notes).toEqual(["TomTom's daily limit for pretrip (0 requests) is reached, so routes are unavailable. Try again after 5:00 PM MST."]);
    // Both ends in Denver: one zone, so no zone name.
    const bothDenver = await harness({ limit: 0, nws: fakeNws({ zoneOf: () => 'America/Denver' }) });
    const res3 = await trip(bothDenver.h, `from=${bothDenver.home}&to=${bothDenver.work}`);
    expect(res3.body.notes).toEqual(["TomTom's daily limit for pretrip (0 requests) is reached, so routes are unavailable. Try again after 5:00 PM."]);
  });

  test('the arrive-by route timing out still shows the trip if you leave now', async () => {
    const ok = fakeRoutes();
    const { h, home, work } = await harness({
      timeoutMs: 250,
      fetch: async (u, i) => (u.searchParams.has('arriveAt') ? new Promise<Response>(() => {}) : ok(u, i)),
    });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body.leave).toBeNull();
    expect(res.body.now).toMatchObject({ travelMinutes: 72 });
    expect(res.body.sources).toEqual({ arriveByRoute: 'unavailable', leaveNowRoute: 'ok', startWeather: 'ok', endWeather: 'ok' });
    expect(res.body.notes).toEqual(['Leave-by time unavailable right now (TomTom: timed out).']);
  });

  test('every source failing at once still answers, with a note for each and nothing else missing', async () => {
    const down = async () => json({}, 503);
    const { h, home, work } = await harness({ fetch: down, nws: down });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ from: { name: 'Home' }, to: { name: 'Work' }, arriveBy: { time: '5:30 PM' }, leave: null, now: null, weather: { start: null, end: null }, alerts: null, wear: null });
    expect(res.body.sources).toEqual({ arriveByRoute: 'unavailable', leaveNowRoute: 'unavailable', startWeather: 'unavailable', endWeather: 'unavailable' });
    expect(res.body.notes).toEqual([
      'Leave-by time unavailable right now (TomTom: HTTP 503).',
      'Traffic unavailable right now (TomTom: HTTP 503).',
      'Weather and alerts at Home unavailable right now (NWS: HTTP 503).',
      'Weather and alerts at Work unavailable right now (NWS: HTTP 503).',
      "Home's time zone isn't known yet, so its times are in Pacific time.",
      "Work's time zone isn't known yet, so its times are in Pacific time.",
    ]);
  });

  test('one request left: the arrive-by route gets it, the leave-now route says the limit is reached', async () => {
    const { h, home, work } = await harness({ limit: 1 });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.sources).toEqual({ arriveByRoute: 'ok', leaveNowRoute: 'unavailable', startWeather: 'ok', endWeather: 'ok' });
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM' });
    expect(res.body.notes).toEqual([expect.stringMatching(/^TomTom's daily limit for pretrip \(1 request\) is reached/)]);
    expect(h.calls).toHaveLength(1);
  });

  test('the arrive-by route failing still shows the trip if you leave now', async () => {
    const ok = fakeRoutes();
    const { h, home, work } = await harness({ fetch: async (u, i) => (u.searchParams.has('arriveAt') ? json({ error: 'x' }, 500) : ok(u, i)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.status).toBe(200);
    expect(res.body.leave).toBeNull();
    expect(res.body.now).toMatchObject({ travelMinutes: 72 });
    expect(res.body.sources).toEqual({ arriveByRoute: 'unavailable', leaveNowRoute: 'ok', startWeather: 'ok', endWeather: 'ok' });
    expect(res.body.notes).toEqual(['Leave-by time unavailable right now (TomTom: HTTP 500).']);
    expect(h.logs).toContain('[pretrip] Trip "Home" to "Work": arrive-by route failed (TomTom HTTP 500)');
  });

  test('the leave-now route timing out still shows the leave-by time', async () => {
    const ok = fakeRoutes();
    const { h, home, work } = await harness({
      // Long enough that the healthy arrive-by route never times out on a busy machine.
      timeoutMs: 250,
      fetch: async (u, i) => (u.searchParams.has('arriveAt') ? ok(u, i) : new Promise<Response>(() => {})),
    });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM' });
    expect(res.body.now).toBeNull();
    expect(res.body.notes).toEqual(['Traffic unavailable right now (TomTom: timed out).']);
    expect(h.logs).toContain('[pretrip] Trip "Home" to "Work": leave-now route failed (TomTom timed out)');
  });

  test('past the leave-by time with no route leaving now: leave now, lateness unknown', async () => {
    const ok = fakeRoutes();
    const { h, home, work } = await harness({ fetch: async (u, i) => (u.searchParams.has('arriveAt') ? ok(u, i) : json({}, 503)) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=12:00`);
    expect(res.body.leave).toEqual({ kind: 'leave-now', arrival: null, lateMinutes: null, spareMinutes: null, extraMinutes: 0 });
  });

  const arrival = new Date(NOW.getTime() + 30 * MINUTE);
  const bad: [string, unknown][] = [
    ['no routes', { routes: [] }],
    ['no summary', { routes: [{}] }],
    ['travel time as text', routeBody({ departure: NOW, arrival, travel: 1800 }, { travelTimeInSeconds: '1800' })],
    ['negative travel time', routeBody({ departure: NOW, arrival, travel: -1 })],
    ['travel time of more than a week', routeBody({ departure: NOW, arrival, travel: 8 * 24 * 3600 })],
    ['fractional travel time', routeBody({ departure: NOW, arrival, travel: 1800.5 })],
    ['a length of more than 10,000 km', routeBody({ departure: NOW, arrival, travel: 1800, length: 10_000_001 })],
    ['a negative length', routeBody({ departure: NOW, arrival, travel: 1800, length: -1 })],
    ['a departure that is not a date', routeBody({ departure: NOW, arrival, travel: 1800 }, { departureTime: 'soon' })],
    ['a date with no offset', routeBody({ departure: NOW, arrival, travel: 1800 }, { departureTime: '2026-12-08T11:00:00' })],
    ['an impossible date', routeBody({ departure: NOW, arrival, travel: 1800 }, { arrivalTime: '2026-13-45T11:00:00-08:00' })],
    ['an arrival before the departure', routeBody({ departure: arrival, arrival: NOW, travel: 1800 })],
    ['a negative no-traffic time', routeBody({ departure: NOW, arrival, travel: 1800, noTraffic: -5 })],
  ];
  for (const [what, body] of bad) {
    test(`a TomTom answer with ${what} is not used`, async () => {
      const { h, home, work } = await harness({ fetch: async () => json(body) });
      const res = await trip(h, `from=${home}&to=${work}`);
      expect(res.status).toBe(200);
      expect(res.body.now).toBeNull();
      expect(res.body.notes).toEqual(['Traffic unavailable right now (TomTom: unexpected response).']);
    });
  }

  // TomTom arrives `offset` minutes after the time asked, after an hour's drive.
  const arrivingOff = (offset: number): FetchLike => async (u) => {
    const asked = new Date(u.searchParams.get('arriveAt') ?? NOW);
    const arrival = new Date(asked.getTime() + offset * MINUTE);
    return json(routeBody({ departure: new Date(arrival.getTime() - 3600_000), arrival, travel: 3600, noTraffic: 3000 }));
  };

  test('an arrive-by route that does not arrive when asked is not used', async () => {
    const { h, home, work } = await harness({ fetch: arrivingOff(6) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.leave).toBeNull();
    expect(res.body.notes).toEqual(['Leave-by time unavailable right now (TomTom: unexpected response).']);
  });

  test('an arrive-by route that arrives early (arriveAt ignored) is not used', async () => {
    const { h, home, work } = await harness({ fetch: arrivingOff(-6) });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.leave).toBeNull();
    expect(res.body.notes).toEqual(['Leave-by time unavailable right now (TomTom: unexpected response).']);
  });

  test('an arrive-by route up to 5 minutes late is used, leaving that much earlier so the whole buffer is kept', async () => {
    // TomTom arrives 5:35 and leaves 4:35. Leaving 5 minutes earlier arrives
    // 5:30, and the 10 minute buffer comes off that: leave by 4:20. (Above
    // freezing, so no frost time: the made-up NWS is 30 F at 4 PM.)
    const { h, home, work } = await harness({ fetch: arrivingOff(5), nws: aboveFreezing });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '4:20 PM', travelMinutes: 60 });
  });

  test('an arrive-by route up to 5 minutes early is used as it is', async () => {
    // TomTom arrives 5:25 and leaves 4:25: leave by 4:15 (above freezing).
    const { h, home, work } = await harness({ fetch: arrivingOff(-5), nws: aboveFreezing });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.leave).toMatchObject({ kind: 'leave-by', time: '4:15 PM' });
  });

  test('a route answer leaving now (which carries its line) of up to 8 MiB is read, and a larger one is not', async () => {
    const body = { ...routeBody({ departure: NOW, arrival: new Date(NOW.getTime() + 30 * MINUTE), travel: 1800 }), pad: '' };
    const ofSize = (bytes: number) => ({ ...body, pad: 'x'.repeat(bytes - JSON.stringify(body).length) });
    const answer = async (sized: unknown) => {
      const { h, home, work } = await harness({ fetch: async () => json(sized) });
      return (await trip(h, `from=${home}&to=${work}`)).body;
    };
    const fits = ofSize(8 * 1024 * 1024);
    expect(JSON.stringify(fits)).toHaveLength(8 * 1024 * 1024);
    expect((await answer(fits)).now).toMatchObject({ travelMinutes: 30 });
    const over = ofSize(8 * 1024 * 1024 + 1);
    expect(JSON.stringify(over)).toHaveLength(8 * 1024 * 1024 + 1);
    const refused = await answer(over);
    expect(refused.now).toBeNull();
    expect(refused.notes).toEqual(['Traffic unavailable right now (TomTom: response too large).']);
  });

  test('an arrive-by route answer (the summary only) of up to 1 MiB is read, and a larger one is not', async () => {
    const leaving = fakeRoutes();
    const answer = async (pad: number) => {
      const { h, home, work } = await harness({
        fetch: async (u, i) => {
          if (!u.searchParams.has('arriveAt')) return leaving(u, i);
          const arrival = new Date(u.searchParams.get('arriveAt') as string);
          const body = { ...routeBody({ departure: new Date(arrival.getTime() - 95 * MINUTE), arrival, travel: 95 * 60 }), pad: '' };
          return json({ ...body, pad: 'x'.repeat(pad - JSON.stringify(body).length) });
        },
      });
      return (await trip(h, `from=${home}&to=${work}&arriveBy=17:30`)).body;
    };
    expect((await answer(1024 * 1024)).leave).toMatchObject({ kind: 'leave-by', time: '3:45 PM' });
    const refused = await answer(1024 * 1024 + 1);
    expect(refused.leave).toBeNull();
    expect(refused.notes).toEqual(['Leave-by time unavailable right now (TomTom: response too large).']);
  });
});

describe('a bug, not a TomTom failure', () => {
  test('is not passed off as an unavailable route: a plain 500, and the log names only its kind', async () => {
    const { h, home, work } = await harness({
      route: async () => {
        throw new TypeError('boom with details');
      },
    });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong on the server.' });
    expect(h.logs).toEqual(['[pretrip] Unexpected error (TypeError) on a GET API request']);
  });
});

describe('what never comes back', () => {
  test('the key, addresses and coordinates are in no answer or log line, even when TomTom quotes them', async () => {
    // An error answer quoting the request, as an HTTP error and as a 200.
    const leaky =
      (status: number): FetchLike =>
      async (u) =>
        json({ error: `bad request ${u.toString()}`, detailedError: { message: u.searchParams.get('key') } }, status);
    for (const fetch of [fakeRoutes(), leaky(400), leaky(200)]) {
      const { h, home, work } = await harness({ fetch });
      const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
      for (const text of [res.text, ...h.logs]) {
        for (const k of KEY_SPELLINGS) expect(text).not.toContain(k);
        expect(text).not.toMatch(/47\.1|122\.5|47\.6|122\.3|Rd, Exampleville/);
      }
    }
  });
});
