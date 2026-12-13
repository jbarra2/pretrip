// TomTom's route line and its traffic incidents, through the client on its
// own with a made-up fetch. test/fixtures/tomtom-incidents.json is written by
// hand in the shape TomTom answers with (made-up streets and places); TomTom's
// own answers are not republished.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { PROJECT_ROOT } from './config.ts';
import { openDb } from './db.ts';
import { INCIDENTS_MAX_BYTES, MAX_LINE_POINTS, ROUTE_LINE_MAX_BYTES, tomtom, TomTomError } from './tomtom.ts';
import type { FetchLike } from './upstream.ts';
import { tomtomUsage } from './usage.ts';

const KEY = 'TEST-KEY-FOR-INCIDENTS';
const NOW = new Date('2026-12-08T19:00:00Z');
const BOX = { minLat: 47.0, minLon: -122.01, maxLat: 47.1, maxLon: -121.99 };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function client(answer: (url: URL) => Response | Promise<Response>, opts: { key?: string | undefined; limit?: number } = {}) {
  const calls: URL[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    return answer(url);
  };
  const usage = tomtomUsage(openDb(':memory:'), opts.limit ?? 2000);
  const tt = tomtom({ key: 'key' in opts ? opts.key : KEY, fetch, usage, now: () => NOW });
  return { tt, calls, usage };
}

async function tomtomError(p: Promise<unknown>): Promise<TomTomError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TomTomError);
  return err as TomTomError;
}

const fixture = async () => JSON.parse(await readFile(path.join(PROJECT_ROOT, 'test', 'fixtures', 'tomtom-incidents.json'), 'utf8')) as { incidents: any[] };

// A route answer with a line, split over legs as TomTom does.
function routeAnswer(legs: { latitude: number; longitude: number }[][]) {
  const summary = {
    lengthInMeters: 40000,
    travelTimeInSeconds: 3600,
    trafficDelayInSeconds: 0,
    departureTime: '2026-12-08T11:00:00-08:00',
    arrivalTime: '2026-12-08T12:00:00-08:00',
    noTrafficTravelTimeInSeconds: 3300,
  };
  return { routes: [{ summary, legs: legs.map((points) => ({ summary, points })), sections: [] }] };
}

describe("the route's line", () => {
  test('the route leaving now asks for its line; the arrive-by route asks for the summary only', async () => {
    const { tt, calls } = client(() => json(routeAnswer([[{ latitude: 47, longitude: -122 }]])));
    await tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 });
    expect(calls[0]!.searchParams.get('routeRepresentation')).toBe('polyline');
    const at = new Date('2026-12-08T20:00:00Z');
    const arriving = client(() => json({ routes: [{ summary: { ...routeAnswer([]).routes[0]!.summary, arrivalTime: '2026-12-08T12:00:00-08:00' } }] }));
    await arriving.tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 }, { instant: at, text: '2026-12-08T12:00:00-08:00' });
    expect(arriving.calls[0]!.searchParams.get('routeRepresentation')).toBe('summaryOnly');
  });

  test('the line is every leg\'s points in order, as lat and lon', async () => {
    const { tt } = client(() =>
      json(
        routeAnswer([
          [
            { latitude: 47, longitude: -122 },
            { latitude: 47.01, longitude: -122 },
          ],
          [{ latitude: 47.02, longitude: -122.001 }],
        ]),
      ),
    );
    const route = await tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 });
    expect(route.line).toEqual([
      { lat: 47, lon: -122 },
      { lat: 47.01, lon: -122 },
      { lat: 47.02, lon: -122.001 },
    ]);
    expect(route.lineCut).toBe(false);
  });

  test('an answer with no line (the summary shape) has an empty line', async () => {
    const { tt } = client(() => json({ routes: [{ summary: routeAnswer([]).routes[0]!.summary }] }));
    expect((await tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 })).line).toEqual([]);
  });

  test(`only the first ${MAX_LINE_POINTS.toLocaleString('en-US')} points are kept, and the route says it was cut`, async () => {
    const points = Array.from({ length: MAX_LINE_POINTS + 5 }, (_, i) => ({ latitude: 47 + i / 1e6, longitude: -122 }));
    const { tt } = client(() => json(routeAnswer([points])));
    const route = await tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 });
    expect(route.line).toHaveLength(MAX_LINE_POINTS);
    expect(route.lineCut).toBe(true);
    expect(MAX_LINE_POINTS).toBe(20_000);
  });

  test(`a line of exactly ${MAX_LINE_POINTS.toLocaleString('en-US')} points is kept whole, and not said to be cut`, async () => {
    const points = Array.from({ length: MAX_LINE_POINTS }, (_, i) => ({ latitude: 47 + i / 1e6, longitude: -122 }));
    const { tt } = client(() => json(routeAnswer([points])));
    const route = await tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 });
    expect(route.line).toHaveLength(MAX_LINE_POINTS);
    expect(route.lineCut).toBe(false);
  });

  test('a point off the globe makes the answer unexpected', async () => {
    const { tt } = client(() => json(routeAnswer([[{ latitude: 91, longitude: -122 }]])));
    expect((await tomtomError(tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 }))).message).toBe('unexpected response');
    const east = client(() => json(routeAnswer([[{ latitude: 47, longitude: 181 }]])));
    expect((await tomtomError(east.tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 }))).message).toBe('unexpected response');
  });

  test('more than 200 legs, or a leg of more than 250,000 points, makes the answer unexpected', async () => {
    const legs = client(() => json(routeAnswer(Array.from({ length: 201 }, () => []))));
    expect((await tomtomError(legs.tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 }))).message).toBe('unexpected response');
    const point = { latitude: 47, longitude: -122 };
    const points = client(() => json(routeAnswer([Array.from({ length: 250_001 }, () => point)])));
    expect((await tomtomError(points.tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 }))).message).toBe('unexpected response');
    // 200 legs, and 250,000 points in one, are read.
    expect((await client(() => json(routeAnswer(Array.from({ length: 200 }, () => [point])))).tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 })).line).toHaveLength(200);
    expect((await client(() => json(routeAnswer([Array.from({ length: 250_000 }, () => point)]))).tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 })).line).toHaveLength(20_000);
  });

  test('the route leaving now may be up to 8 MiB, for a long line; the arrive-by route 1 MiB', async () => {
    expect(ROUTE_LINE_MAX_BYTES).toBe(8 * 1024 * 1024);
    const big = (size: number) => () => json(routeAnswer([[{ latitude: 47, longitude: -122 }]]), 200, { 'content-length': String(size) });
    const now = client(big(2 * 1024 * 1024));
    expect((await now.tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 })).line).toHaveLength(1);
    const over = client(big(ROUTE_LINE_MAX_BYTES + 1));
    expect((await tomtomError(over.tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 }))).message).toBe('response too large');
    const arriving = client(big(2 * 1024 * 1024));
    const at = new Date('2026-12-08T20:00:00Z');
    expect((await tomtomError(arriving.tt.route({ lat: 47, lon: -122 }, { lat: 47.1, lon: -122 }, { instant: at, text: '2026-12-08T12:00:00-08:00' }))).message).toBe('response too large');
  });
});

describe('incidents in a box', () => {
  test('asks TomTom once, for the box, with the fields pretrip reads, in English, for now, with the key', async () => {
    const { tt, calls } = client(() => json({ incidents: [] }));
    expect(await tt.incidents(BOX)).toEqual([]);
    expect(calls).toHaveLength(1);
    const u = calls[0]!;
    expect(u.origin + u.pathname).toBe('https://api.tomtom.com/traffic/services/5/incidentDetails');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      bbox: '-122.01000,47.00000,-121.99000,47.10000',
      fields: '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code},from,to,length,delay}}}',
      language: 'en-US',
      timeValidityFilter: 'present',
      key: KEY,
    });
  });

  test('the hand-written answer: each incident with its kind, size, words, streets and shape', async () => {
    const body = await fixture();
    const { tt } = client(() => json(body));
    expect(await tt.incidents(BOX)).toEqual([
      {
        id: 'made-up-0001',
        category: 6,
        magnitude: 2,
        description: 'Backed up traffic',
        from: 'Example Ave N',
        to: 'Sample St',
        delaySeconds: 240,
        lengthMeters: 1000.4,
        shape: [
          { lat: 47.018, lon: -122 },
          { lat: 47.0225, lon: -122 },
          { lat: 47.027, lon: -122 },
        ],
      },
      {
        id: 'made-up-0002',
        category: 8,
        magnitude: 4,
        description: 'Bridge closed',
        from: 'Test Way (Old Bridge)',
        to: 'Demo Ave (Old Bridge)',
        delaySeconds: null,
        lengthMeters: 610,
        shape: [
          { lat: 47.05, lon: -121.996 },
          { lat: 47.05, lon: -122.004 },
        ],
      },
      {
        id: 'made-up-0003',
        category: 7,
        magnitude: 0,
        description: 'Lane closed',
        from: 'Model Rd',
        to: 'Mock Pl',
        delaySeconds: null,
        lengthMeters: 220.5,
        shape: [{ lat: 47.08, lon: -122.0001 }],
      },
    ]);
  });

  test('each box costs one request from the daily count; at the limit TomTom is not called', async () => {
    const { tt, calls, usage } = client(() => json({ incidents: [] }), { limit: 1 });
    await tt.incidents(BOX);
    expect(usage.today(NOW)).toBe(1);
    expect((await tomtomError(tt.incidents(BOX))).reason).toBe('daily-limit');
    expect(calls).toHaveLength(1);
  });

  test('with no key, TomTom is not called', async () => {
    const { tt, calls } = client(() => json({ incidents: [] }), { key: undefined });
    expect((await tomtomError(tt.incidents(BOX))).reason).toBe('no-key');
    expect(calls).toHaveLength(0);
  });

  test("TomTom's words are cleaned like any outside text: control characters go, the key is removed, markup stays text", async () => {
    const body = await fixture();
    const first = body.incidents[0];
    first.properties.events = [{ code: 1, description: `Backed\tup <b>traffic</b> near ${KEY}` }];
    first.properties.from = '\u0007';
    first.properties.to = `${KEY}`;
    const { tt } = client(() => json({ incidents: [first] }));
    const [inc] = await tt.incidents(BOX);
    // With the key in it, the text is joined up first (so a key split by a
    // tab is still caught), then redacted: the tab goes without a space.
    expect(inc!.description).toBe('Backedup <b>traffic</b> near [redacted]');
    expect(inc!.from).toBeNull();
    expect(inc!.to).toBe('[redacted]');
    expect(JSON.stringify(inc)).not.toContain(KEY);
  });

  test('words, streets, delay and length may all be missing', async () => {
    const { tt } = client(() =>
      json({ incidents: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-122, 47.05] }, properties: { id: 'x', iconCategory: 1, magnitudeOfDelay: 3, events: [] } }] }),
    );
    expect(await tt.incidents(BOX)).toEqual([{ id: 'x', category: 1, magnitude: 3, description: null, from: null, to: null, delaySeconds: null, lengthMeters: null, shape: [{ lat: 47.05, lon: -122 }] }]);
  });

  const valid = { type: 'Feature', geometry: { type: 'Point', coordinates: [-122, 47.05] }, properties: { id: 'x', iconCategory: 6, magnitudeOfDelay: 1, events: [] } };
  const withProps = (p: Record<string, unknown>) => ({ ...valid, properties: { ...valid.properties, ...p } });
  const bad: [string, unknown][] = [
    ['no incidents list', {}],
    ['an incident with no geometry', { incidents: [{ ...valid, geometry: undefined }] }],
    ['a polygon', { incidents: [{ ...valid, geometry: { type: 'Polygon', coordinates: [[[-122, 47]]] } }] }],
    ['a point off the globe', { incidents: [{ ...valid, geometry: { type: 'Point', coordinates: [-122, 91] } }] }],
    ['a line with no points', { incidents: [{ ...valid, geometry: { type: 'LineString', coordinates: [] } }] }],
    ['a line of more than 10,000 points', { incidents: [{ ...valid, geometry: { type: 'LineString', coordinates: Array.from({ length: 10_001 }, () => [-122, 47]) } }] }],
    ['a kind that is not a whole number', { incidents: [withProps({ iconCategory: 6.5 })] }],
    ['a kind out of range', { incidents: [withProps({ iconCategory: 99 })] }],
    ['a size of delay out of range', { incidents: [withProps({ magnitudeOfDelay: 5 })] }],
    ['a negative delay', { incidents: [withProps({ delay: -1 })] }],
    ['an event description that is too long', { incidents: [withProps({ events: [{ code: 1, description: 'x'.repeat(301) }] })] }],
    ['more than 20 events', { incidents: [withProps({ events: Array.from({ length: 21 }, () => ({ code: 1, description: 'x' })) })] }],
    ['a street name that is too long', { incidents: [withProps({ from: 'x'.repeat(301) })] }],
    ['an end street name that is too long', { incidents: [withProps({ to: 'x'.repeat(301) })] }],
    ['a line with a point off the globe', { incidents: [{ ...valid, geometry: { type: 'LineString', coordinates: [[-122, 47], [-122, 91]] } }] }],
    ['a negative size of delay', { incidents: [withProps({ magnitudeOfDelay: -1 })] }],
    ['a negative kind', { incidents: [withProps({ iconCategory: -1 })] }],
    ['an id that is too long', { incidents: [withProps({ id: 'x'.repeat(301) })] }],
    ['an empty id', { incidents: [withProps({ id: '' })] }],
    ['a delay of more than a week', { incidents: [withProps({ delay: 7 * 24 * 3600 + 1 })] }],
    ['a length of more than 10,000 km', { incidents: [withProps({ length: 10_000_001 })] }],
    ['a negative length', { incidents: [withProps({ length: -1 })] }],
    ['more than 5,000 incidents', { incidents: Array.from({ length: 5001 }, (_, i) => withProps({ id: `x${i}` })) }],
  ];
  test('the allowed edges are read: no length, an event with no words, no events, a line of exactly 10,000 points', async () => {
    const line = Array.from({ length: 10_000 }, (_, i) => [-122, 47 + i / 1e6]);
    const body = {
      incidents: [
        withProps({ id: 'a', length: null }),
        withProps({ id: 'b', events: [{ code: 1 }] }),
        { ...valid, properties: { id: 'c', iconCategory: 6, magnitudeOfDelay: 1 } },
        { ...valid, geometry: { type: 'LineString', coordinates: line }, properties: { ...valid.properties, id: 'd' } },
      ],
    };
    const got = await client(() => json(body)).tt.incidents(BOX);
    expect(got.map((i) => [i.id, i.lengthMeters, i.description, i.shape.length])).toEqual([
      ['a', null, null, 1],
      ['b', null, null, 1],
      ['c', null, null, 1],
      ['d', null, null, 10_000],
    ]);
  });

  for (const [what, body] of bad) {
    test(`an answer with ${what} is refused as unexpected`, async () => {
      const { tt } = client(() => json(body));
      expect((await tomtomError(tt.incidents(BOX))).message).toBe('unexpected response');
    });
  }

  test('an HTTP error is a plain failure, with no text from the answer', async () => {
    const { tt } = client(() => json({ detailedError: { message: `bad key ${KEY}` } }, 403));
    const err = await tomtomError(tt.incidents(BOX));
    expect(err).toMatchObject({ reason: 'failed', message: 'HTTP 403' });
  });

  test('an answer bigger than the cap is refused before it is read', async () => {
    expect(INCIDENTS_MAX_BYTES).toBe(4 * 1024 * 1024);
    const { tt } = client(() => new Response('{}', { headers: { 'content-length': String(INCIDENTS_MAX_BYTES + 1) } }));
    expect((await tomtomError(tt.incidents(BOX))).message).toBe('response too large');
  });

  test('an answer of exactly 4 MiB is read; one byte more is refused as it comes', async () => {
    const padded = (size: number) => () => {
      const body = '{"incidents":[]}';
      return new Response(body + ' '.repeat(size - body.length), { headers: { 'content-type': 'application/json' } });
    };
    expect(await client(padded(INCIDENTS_MAX_BYTES)).tt.incidents(BOX)).toEqual([]);
    expect((await tomtomError(client(padded(INCIDENTS_MAX_BYTES + 1)).tt.incidents(BOX))).message).toBe('response too large');
  });
});
