// Traffic incidents along the route, in the trip check over HTTP: which are
// shown and how, the boxes asked for, how often TomTom is asked, and every
// way it can fail. Places, TomTom and NWS are made up.

import { afterEach, describe, expect, test } from 'vitest';
import { INCIDENTS_CACHE_MAX, INCIDENTS_CACHE_MS } from '../src/trip.ts';
import type { FetchLike } from '../src/upstream.ts';
import { fakeNws, fakeRoutes, INCIDENTS_PATH, incidentFeature, json, KEY_SPELLINGS, NOW, ROUTE_PATH, seedPlace, start, type Harness, type StartOptions } from './helpers.ts';

const open: Harness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

// NOW is Tue Dec 8 2026, 11:00 AM in Los Angeles. Home is at 47.1,-122.5.
// The made-up route leaving now runs straight north from Home for 20 km, a
// point every 50 m.
const EAST = 1 / 75_924;
const NORTH = 1 / 111_195;
const LINE = Array.from({ length: 401 }, (_, i) => ({ lat: 47.1 + i * 50 * NORTH, lon: -122.5 }));
// A shape given in metres east and north of Home.
const at = (e: number, n: number) => ({ lat: 47.1 + n * NORTH, lon: -122.5 + e * EAST });
const onRoute = (fromN: number, toN: number) => [at(0, fromN), at(0, (fromN + toN) / 2), at(0, toN)];
// Whether the box an incidents request asks for holds the point.
const inBox = (u: URL, p: { lat: number; lon: number }) => {
  const [minLon, minLat, maxLon, maxLat] = (u.searchParams.get('bbox') as string).split(',').map(Number) as [number, number, number, number];
  return p.lat >= minLat && p.lat <= maxLat && p.lon >= minLon && p.lon <= maxLon;
};
// The two ends of the route a routing request asks for.
const routeEnds = (u: URL) =>
  (ROUTE_PATH.exec(u.pathname)![1] as string).split(':').map((p) => {
    const [lat, lon] = p.split(',').map(Number) as [number, number];
    return { lat, lon };
  });

async function harness(opts: StartOptions & { line?: { lat: number; lon: number }[] | ((url: URL) => { lat: number; lon: number }[]); incidents?: (url: URL) => unknown[] } = {}) {
  const { line = LINE, incidents, ...rest } = opts;
  const h = await start({ fetch: fakeRoutes({ clock: rest.clock, line, incidents }), ...rest });
  open.push(h);
  const home = seedPlace(h.db, 'Home', 47.1, -122.5);
  const work = seedPlace(h.db, 'Work', 47.6, -122.3);
  return { h, home, work };
}
const trip = (h: Harness, query: string) => h.req({ path: `/api/trip?${query}`, headers: { 'x-pretrip': '1' } });
const incidentCalls = (h: Harness) => h.calls.filter((u) => INCIDENTS_PATH.test(u.pathname));

describe('the incidents shown', () => {
  test('with no route line, no incidents are asked for and there is no list', async () => {
    const h = await start({ fetch: fakeRoutes() });
    open.push(h);
    const home = seedPlace(h.db, 'Home', 47.1, -122.5);
    const work = seedPlace(h.db, 'Work', 47.6, -122.3);
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents).toBeNull();
    expect(incidentCalls(h)).toHaveLength(0);
    expect(res.body.notes).toEqual([]);
  });

  test('with a route line of one point, no incidents are asked for and there is no list', async () => {
    const { h, home, work } = await harness({ line: [at(0, 0)] });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents).toBeNull();
    expect(incidentCalls(h)).toHaveLength(0);
  });

  test('with none along the route, an empty list; one request, counted against the day', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents).toEqual({ items: [], more: 0 });
    expect(incidentCalls(h)).toHaveLength(1);
    expect(h.usage.today(NOW)).toBe(2);
    expect(res.body.notes).toEqual([]);
  });

  test('asks for the box around the route, with the fields pretrip reads, for now', async () => {
    const { h, home, work } = await harness();
    await trip(h, `from=${home}&to=${work}`);
    const u = incidentCalls(h)[0]!;
    expect(u.origin).toBe('https://api.tomtom.com');
    const [minLon, minLat, maxLon, maxLat] = (u.searchParams.get('bbox') as string).split(',').map(Number) as [number, number, number, number];
    // The route's line plus about 100 m all round.
    expect(minLat).toBeCloseTo(47.1 - 100 * NORTH, 4);
    expect(maxLat).toBeCloseTo(47.1 + 20_000 * NORTH + 100 * NORTH, 4);
    expect(minLon).toBeCloseTo(-122.5 - 100 * EAST, 3);
    expect(maxLon).toBeCloseTo(-122.5 + 100 * EAST, 3);
    expect(u.searchParams.get('timeValidityFilter')).toBe('present');
    expect(u.searchParams.get('language')).toBe('en-US');
  });

  test('an incident along the route: its kind, words, streets and delay; one off the route is left out', async () => {
    const { h, home, work } = await harness({
      incidents: () => [incidentFeature(onRoute(2000, 3000)), incidentFeature([at(150, 5000), at(150, 6000)], { id: 'parallel', iconCategory: 8, magnitudeOfDelay: 4 }), incidentFeature([at(-400, 8000), at(400, 8000)], { id: 'cross', iconCategory: 8, magnitudeOfDelay: 4 })],
    });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents).toEqual({
      items: [{ kind: 'Traffic jam', description: 'Backed up traffic', from: 'Example Ave', to: 'Sample St', delayMinutes: 3, closed: false }],
      more: 0,
    });
  });

  test('closures and the heaviest first, then the longest delays; at most 5, the rest counted', async () => {
    const list = [
      incidentFeature(onRoute(1000, 1500), { id: 'a', magnitudeOfDelay: 1, delay: 900 }),
      incidentFeature(onRoute(2000, 2500), { id: 'b', iconCategory: 8, magnitudeOfDelay: 4, delay: null, events: [{ code: 401, description: 'Closed' }] }),
      incidentFeature(onRoute(3000, 3500), { id: 'c', magnitudeOfDelay: 3, delay: 120 }),
      incidentFeature(onRoute(4000, 4500), { id: 'd', magnitudeOfDelay: 3, delay: 600 }),
      incidentFeature(onRoute(5000, 5500), { id: 'e', magnitudeOfDelay: 2, delay: 60 }),
      incidentFeature(onRoute(6000, 6500), { id: 'f', magnitudeOfDelay: 2, delay: 30 }),
      incidentFeature(onRoute(7000, 7500), { id: 'g', magnitudeOfDelay: 0, delay: null }),
    ];
    const { h, home, work } = await harness({ incidents: () => list });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents.items.map((i: { delayMinutes: number | null; closed: boolean }) => [i.closed, i.delayMinutes])).toEqual([
      [true, null],
      [false, 10],
      [false, 2],
      [false, 1],
      [false, null],
    ]);
    expect(res.body.incidents.more).toBe(2);
  });

  test("closed means the road is closed, whatever the delay, or TomTom's indefinite delay (size 4) of any kind", async () => {
    const list = [
      incidentFeature(onRoute(1000, 1500), { id: 'lane-indefinite', iconCategory: 7, magnitudeOfDelay: 4, delay: null }),
      incidentFeature(onRoute(2000, 2500), { id: 'road-minor', iconCategory: 8, magnitudeOfDelay: 1, delay: 600 }),
      incidentFeature(onRoute(3000, 3500), { id: 'lane-major', iconCategory: 7, magnitudeOfDelay: 3, delay: 300 }),
    ];
    const { h, home, work } = await harness({ incidents: () => list });
    const res = await trip(h, `from=${home}&to=${work}`);
    // Closures first, then by size.
    expect(res.body.incidents.items.map((i: { kind: string; closed: boolean }) => [i.kind, i.closed])).toEqual([
      ['Lane closed', true],
      ['Road closed', true],
      ['Lane closed', false],
    ]);
  });

  test('each kind has a plain name; one TomTom gives no words for is named by its kind alone', async () => {
    const kinds: [number, string][] = [
      [0, 'Incident'],
      [1, 'Crash'],
      [2, 'Fog'],
      [3, 'Dangerous conditions'],
      [4, 'Rain'],
      [5, 'Ice'],
      [6, 'Traffic jam'],
      [7, 'Lane closed'],
      [8, 'Road closed'],
      [9, 'Roadworks'],
      [10, 'Wind'],
      [11, 'Flooding'],
      [12, 'Incident'],
      [14, 'Broken-down vehicle'],
    ];
    for (const [category, kind] of kinds) {
      const { h, home, work } = await harness({ incidents: () => [incidentFeature(onRoute(2000, 3000), { iconCategory: category, events: [], from: null, to: null, delay: null })] });
      const res = await trip(h, `from=${home}&to=${work}`);
      expect(res.body.incidents.items).toEqual([{ kind, description: null, from: null, to: null, delayMinutes: null, closed: category === 8 }]);
    }
  });

  test('a delay under a minute is not given; 70 seconds is about 1 minute, 90 seconds about 2', async () => {
    const run = async (delay: number) => {
      const { h, home, work } = await harness({ incidents: () => [incidentFeature(onRoute(2000, 3000), { delay })] });
      return (await trip(h, `from=${home}&to=${work}`)).body.incidents.items[0].delayMinutes;
    };
    expect(await run(59)).toBeNull();
    expect(await run(60)).toBe(1);
    expect(await run(70)).toBe(1);
    expect(await run(90)).toBe(2);
  });

  test("TomTom's words stay as text, with the key removed, and only the listed fields reach the answer", async () => {
    const { h, home, work } = await harness({
      incidents: () => [incidentFeature(onRoute(2000, 3000), { events: [{ code: 1, description: `<img src=x onerror=alert(1)> for ${KEY_SPELLINGS[0]}` }], from: 'A <b>St</b>', to: 'B St' })],
    });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents.items[0]).toMatchObject({ description: '<img src=x onerror=alert(1)> for [redacted]', from: 'A <b>St</b>' });
    for (const s of KEY_SPELLINGS) expect(res.text).not.toContain(s);
    expect(res.text).not.toContain('made-up-1');
    expect(h.logs).toEqual([]);
  });

  test('an arrive-by trip shows the incidents along the route leaving now', async () => {
    const { h, home, work } = await harness({ incidents: () => [incidentFeature(onRoute(2000, 3000))] });
    const res = await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect(res.body.incidents.items).toHaveLength(1);
    expect(incidentCalls(h)).toHaveLength(1);
  });
});

describe('long trips', () => {
  // 1,500 km north-east, a point every 500 m. Its 4 boxes hold points 0-269,
  // 269-540, 540-814 and 814-1,090 (worked out by hand from the area cap):
  // 1,090 stretches of about 491.7 m, so about 536 km, 333 miles.
  const long = Array.from({ length: 3001 }, (_, i) => at(i * 354, i * 354));

  test('a long route is asked for in at most 4 boxes, and a note says how far it was checked', async () => {
    const { h, home, work } = await harness({ line: long });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(incidentCalls(h)).toHaveLength(4);
    expect(res.body.incidents).toEqual({ items: [], more: 0 });
    expect(res.body.notes).toEqual(['Incidents are checked along the first 333 miles of the trip only.']);
  });

  test("every box's incidents are used: one only the last box has, and one on two boxes' shared point, listed once", async () => {
    const far = incidentFeature(long.slice(1000, 1005), { id: 'far', events: [{ code: 1, description: 'Far jam' }] });
    const shared = incidentFeature(long.slice(538, 543), { id: 'shared', events: [{ code: 1, description: 'Shared jam' }] });
    const { h, home, work } = await harness({
      line: long,
      incidents: (u) => [...(inBox(u, long[1002]!) ? [far] : []), ...(inBox(u, long[540]!) ? [shared] : [])],
    });
    const res = await trip(h, `from=${home}&to=${work}`);
    // Two boxes gave the shared one; only the last gave the far one.
    expect(incidentCalls(h).filter((u) => inBox(u, long[540]!))).toHaveLength(2);
    expect(incidentCalls(h).filter((u) => inBox(u, long[1002]!))).toHaveLength(1);
    expect(res.body.incidents.items.map((i: { description: string }) => i.description)).toEqual(['Shared jam', 'Far jam']);
    expect(res.body.incidents.more).toBe(0);
  });

  test('a route whose line was cut short says so too, even in one box', async () => {
    // 20,005 points 5 m apart, about 100 km: the line keeps the first 20,000.
    const longLine = Array.from({ length: 20_005 }, (_, i) => at(0, i * 5));
    const { h, home, work } = await harness({ line: longLine });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(incidentCalls(h)).toHaveLength(1);
    expect(res.body.notes).toEqual(['Incidents are checked along the first 62 miles of the trip only.']);
  });

  test('so does one running east: the distance counts east-west too', async () => {
    const eastLine = Array.from({ length: 20_005 }, (_, i) => at(i * 5, 0));
    const { h, home, work } = await harness({ line: eastLine });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.notes).toEqual(['Incidents are checked along the first 62 miles of the trip only.']);
  });

  test('a route checked whole has no such note', async () => {
    const { h, home, work } = await harness();
    expect((await trip(h, `from=${home}&to=${work}`)).body.notes).toEqual([]);
  });
});

describe('more incidents than pretrip can check at once', () => {
  // 5,000 lines of 1,000 km across the route: more work than one trip check allows.
  const across = Array.from({ length: 5000 }, (_, i) => {
    const n = 1000 + (i % 18) * 1000;
    return incidentFeature([at(-500_000, n), at(500_000, n)], { id: `x${i}` });
  });

  test('with none judged along the route: no list (never "no incidents"), and a note says some may be missing', async () => {
    const { h, home, work } = await harness({ incidents: () => across });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.now).toMatchObject({ travelMinutes: 72 });
    expect(res.body.incidents).toBeNull();
    expect(res.body.notes).toEqual(['TomTom gave more incidents than pretrip can check at once, so some may be missing.']);
    expect(h.logs).toEqual(['[pretrip] Trip "Home" to "Work": incidents only partly checked (too many to check at once)']);
  });

  test('the next check on the same server starts with a full budget: its incidents are listed, with no note', async () => {
    // Home to Work (20 km) gets the flood; Home to Gym (10 km, its own box) one real incident.
    const { h, home, work } = await harness({
      line: (u) => ((routeEnds(u)[1] as { lat: number }).lat < 47.3 ? LINE.slice(0, 201) : LINE),
      incidents: (u) => (inBox(u, at(0, 15_000)) ? across : [incidentFeature(onRoute(2000, 3000), { id: 'real' })]),
    });
    const gym = seedPlace(h.db, 'Gym', 47.19, -122.5);
    expect((await trip(h, `from=${home}&to=${work}`)).body.incidents).toBeNull();
    const res = await trip(h, `from=${home}&to=${gym}`);
    expect(res.body.incidents.items).toHaveLength(1);
    expect(res.body.notes).toEqual([]);
  });

  test('with one judged along the route first: it is listed, with the same note', async () => {
    const { h, home, work } = await harness({ incidents: () => [incidentFeature(onRoute(2000, 3000), { id: 'real' }), ...across.slice(1)] });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents).toEqual({ items: [{ kind: 'Traffic jam', description: 'Backed up traffic', from: 'Example Ave', to: 'Sample St', delayMinutes: 3, closed: false }], more: 0 });
    expect(res.body.notes).toEqual(['TomTom gave more incidents than pretrip can check at once, so some may be missing.']);
  });
});

describe('a bug, not a TomTom failure', () => {
  test('inside the incidents is not passed off as incidents unavailable: a plain 500, and the log names only its kind', async () => {
    const { h, home, work } = await harness({
      tomtomIncidents: async () => {
        throw new TypeError('boom with details');
      },
    });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong on the server.' });
    expect(res.text).not.toContain('boom');
    expect(h.logs).toEqual(['[pretrip] Unexpected error (TypeError) on a GET API request']);
  });
});

describe('when TomTom cannot give incidents', () => {
  test('a failure: no list, a note, a log line, and the rest of the trip as usual', async () => {
    const routes = fakeRoutes({ line: LINE });
    const fetch: FetchLike = async (u, i) => (INCIDENTS_PATH.test(u.pathname) ? json({ detail: 'nope' }, 500) : routes(u, i));
    const { h, home, work } = await harness({ fetch });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents).toBeNull();
    expect(res.body.now).toMatchObject({ travelMinutes: 72 });
    expect(res.body.notes).toEqual(['Incidents unavailable right now (TomTom: HTTP 500).']);
    expect(h.logs).toEqual(['[pretrip] Trip "Home" to "Work": incidents failed (TomTom HTTP 500)']);
  });

  test('one box failing of several is a failure of them all: no partial list', async () => {
    const long = Array.from({ length: 3001 }, (_, i) => at(i * 354, i * 354));
    let n = 0;
    const routes = fakeRoutes({ line: long });
    const fetch: FetchLike = async (u, i) => {
      if (INCIDENTS_PATH.test(u.pathname)) {
        n += 1;
        if (n === 3) return json({}, 503);
      }
      return routes(u, i);
    };
    const { h, home, work } = await harness({ fetch });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents).toBeNull();
    expect(res.body.notes).toContain('Incidents unavailable right now (TomTom: HTTP 503).');
    expect(res.body.notes.some((note: string) => note.startsWith('Incidents are checked'))).toBe(false);
  });

  test('incidents that never answer are given up on after the timeout', async () => {
    const routes = fakeRoutes({ line: LINE });
    const fetch: FetchLike = async (u, i) => (INCIDENTS_PATH.test(u.pathname) ? new Promise<Response>(() => {}) : routes(u, i));
    const { h, home, work } = await harness({ fetch, timeoutMs: 250 });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.incidents).toBeNull();
    expect(res.body.notes).toEqual(['Incidents unavailable right now (TomTom: timed out).']);
  });

  test('the daily limit reached by the incidents: the route still shows, and a note says when to try again', async () => {
    const { h, home, work } = await harness({ limit: 1 });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.now).toMatchObject({ travelMinutes: 72 });
    expect(res.body.incidents).toBeNull();
    expect(res.body.notes).toEqual(["TomTom's daily limit for pretrip (1 request) is reached, so incidents are unavailable. Try again after 4:00 PM."]);
    expect(incidentCalls(h)).toHaveLength(0);
    expect(h.logs).toEqual([`[pretrip] Trip "Home" to "Work": incidents failed (TomTom's daily limit is reached)`]);
  });

  test('the daily limit across two zones names the zone, like every other time on the trip', async () => {
    // Home is in Denver, Work in Los Angeles: midnight UTC is 5:00 PM in Denver.
    const { h, home, work } = await harness({ limit: 1, nws: fakeNws({ zoneOf: (lat) => (lat < 47.3 ? 'America/Denver' : 'America/Los_Angeles') }) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.notes).toEqual(["TomTom's daily limit for pretrip (1 request) is reached, so incidents are unavailable. Try again after 5:00 PM MST."]);
  });

  test("the status's last TomTom result is the incidents', which come after the route", async () => {
    const routes = fakeRoutes({ line: LINE });
    const fetch: FetchLike = async (u, i) => (INCIDENTS_PATH.test(u.pathname) ? json({}, 502) : routes(u, i));
    const { h, home, work } = await harness({ fetch });
    await trip(h, `from=${home}&to=${work}`);
    expect((await h.req({ path: '/api/status' })).body.tomtom.last).toMatchObject({ result: 'unavailable', reason: 'HTTP 502' });
  });
});

describe('how often TomTom is asked', () => {
  test('incidents are kept for 3 minutes, per box; a repeat inside that asks nothing and gets the same list', async () => {
    let t = NOW.getTime();
    const clock = () => new Date(t);
    const { h, home, work } = await harness({ clock, incidents: () => [incidentFeature(onRoute(2000, 3000))] });
    await trip(h, `from=${home}&to=${work}`);
    t += INCIDENTS_CACHE_MS - 1000;
    const again = await trip(h, `from=${home}&to=${work}`);
    expect(incidentCalls(h)).toHaveLength(1);
    expect(again.body.incidents.items).toHaveLength(1);
    t += 1000;
    await trip(h, `from=${home}&to=${work}`);
    expect(incidentCalls(h)).toHaveLength(2);
    expect(INCIDENTS_CACHE_MS).toBe(3 * 60_000);
  });

  test("each of a long route's boxes is kept: a repeat inside 3 minutes asks for none of the 4 again", async () => {
    let t = NOW.getTime();
    const clock = () => new Date(t);
    const long = Array.from({ length: 3001 }, (_, i) => at(i * 354, i * 354));
    const { h, home, work } = await harness({ clock, line: long });
    await trip(h, `from=${home}&to=${work}`);
    t += 60_000;
    await trip(h, `from=${home}&to=${work}`);
    expect(incidentCalls(h)).toHaveLength(4);
  });

  test('each box is kept under all four of its corners: a longer trip the same way asks again, and finds what lies past the shorter one', async () => {
    let t = NOW.getTime();
    const clock = () => new Date(t);
    // Home to Gym runs 10 km north; Home to Work 20 km north, the same way.
    const { h, home, work } = await harness({
      clock,
      line: (u) => ((routeEnds(u)[1] as { lat: number }).lat < 47.3 ? LINE.slice(0, 201) : LINE),
      incidents: (u) => (inBox(u, at(0, 15_250)) ? [incidentFeature(onRoute(15_000, 15_500))] : []),
    });
    const gym = seedPlace(h.db, 'Gym', 47.19, -122.5);
    expect((await trip(h, `from=${home}&to=${gym}`)).body.incidents).toEqual({ items: [], more: 0 });
    t += 60_000;
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(incidentCalls(h)).toHaveLength(2);
    expect(res.body.incidents.items).toHaveLength(1);
  });

  test('each box is kept under its longitudes too: a route the same way 1 km east asks again, and finds its own', async () => {
    let t = NOW.getTime();
    const clock = () => new Date(t);
    // Home to Work runs 20 km north; Home to Annex the same 20 km north, 1 km east.
    const eastLine = LINE.map((p) => ({ lat: p.lat, lon: p.lon + 1000 * EAST }));
    const { h, home, work } = await harness({
      clock,
      // Work is at -122.3, Annex at -122.4.
      line: (u) => ((routeEnds(u)[1] as { lon: number }).lon < -122.35 ? eastLine : LINE),
      incidents: (u) => (inBox(u, at(1000, 5250)) ? [incidentFeature([at(1000, 5000), at(1000, 5500)])] : []),
    });
    const annex = seedPlace(h.db, 'Annex', 47.6, -122.4);
    expect((await trip(h, `from=${home}&to=${work}`)).body.incidents).toEqual({ items: [], more: 0 });
    t += 60_000;
    const res = await trip(h, `from=${home}&to=${annex}`);
    expect(incidentCalls(h)).toHaveLength(2);
    expect(res.body.incidents.items).toHaveLength(1);
  });

  test('each longitude edge of a box is part of what it is kept under, on its own', async () => {
    let t = NOW.getTime();
    const clock = () => new Date(t);
    // Three routes 20 km north from Home: straight; its last point 1 km east
    // (only the east edge moves); its last point 1 km west (only the west edge).
    const eastEnd = [...LINE.slice(0, -1), at(1000, 20_000)];
    const westEnd = [...LINE.slice(0, -1), at(-1000, 20_000)];
    // Work is at -122.3, Annex at -122.4, Depot at -122.6.
    const { h, home, work } = await harness({
      clock,
      line: (u) => {
        const lon = (routeEnds(u)[1] as { lon: number }).lon;
        return lon < -122.55 ? westEnd : lon < -122.35 ? eastEnd : LINE;
      },
    });
    const annex = seedPlace(h.db, 'Annex', 47.6, -122.4);
    const depot = seedPlace(h.db, 'Depot', 47.6, -122.6);
    for (const to of [work, annex, depot]) {
      await trip(h, `from=${home}&to=${to}`);
      t += 10_000;
    }
    expect(incidentCalls(h)).toHaveLength(3);
  });

  test(`at most ${INCIDENTS_CACHE_MAX} boxes are kept: past that, the oldest is asked for again`, { timeout: 60_000 }, async () => {
    expect(INCIDENTS_CACHE_MAX).toBe(200);
    // 21 places in a row north; each route runs straight between its two ends, so each pair has its own box.
    const { h } = await harness({ line: routeEnds });
    const ids = Array.from({ length: 21 }, (_, i) => seedPlace(h.db, `P${i}`, 47 + i / 100, -122));
    const pairs: [number, number][] = [];
    for (let i = 0; i < ids.length; i += 1) for (let j = i + 1; j < ids.length; j += 1) pairs.push([ids[i]!, ids[j]!]);
    for (const [a, b] of pairs.slice(0, 201)) await trip(h, `from=${a}&to=${b}`);
    expect(incidentCalls(h)).toHaveLength(201);
    // The newest box and the second oldest are still kept; the first was pushed out.
    await trip(h, `from=${pairs[200]![0]}&to=${pairs[200]![1]}`);
    await trip(h, `from=${pairs[1]![0]}&to=${pairs[1]![1]}`);
    expect(incidentCalls(h)).toHaveLength(201);
    await trip(h, `from=${pairs[0]![0]}&to=${pairs[0]![1]}`);
    expect(incidentCalls(h)).toHaveLength(202);
  });

  test('a failed answer is not kept: the next trip asks again', async () => {
    let fail = true;
    const routes = fakeRoutes({ line: LINE });
    const fetch: FetchLike = async (u, i) => (fail && INCIDENTS_PATH.test(u.pathname) ? json({}, 500) : routes(u, i));
    const { h, home, work } = await harness({ fetch });
    await trip(h, `from=${home}&to=${work}`);
    fail = false;
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(incidentCalls(h)).toHaveLength(2);
    expect(res.body.incidents).toEqual({ items: [], more: 0 });
  });
});
