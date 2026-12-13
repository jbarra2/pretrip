import { describe, expect, test } from 'vitest';
import { alongRoute, INCIDENT_RULES, isClosed, MAX_ROUTE_PIECES, pickIncidents, routeBoxes, routeIndex, SAMPLES_PER_INCIDENT, WORK_PER_CHECK } from './incidents.ts';
import type { Incident, LatLon } from './tomtom.ts';

// A made-up route straight north from 47.0,-122.0 for 11 km, a point every
// 50 m, as TomTom's line comes. At this latitude a metre east is about
// 1 / 75,924 of a degree of longitude, and a metre north 1 / 111,195 of latitude.
const EAST = 1 / 75_924;
const NORTH = 1 / 111_195;
const line: LatLon[] = Array.from({ length: 221 }, (_, i) => ({ lat: 47 + i * 50 * NORTH, lon: -122 }));
const index = routeIndex(line);

// A straight shape from a to b, given in metres east and north of the start.
const shape = (a: [number, number], b: [number, number], steps = 1): LatLon[] =>
  Array.from({ length: steps + 1 }, (_, i) => {
    const e = a[0] + ((b[0] - a[0]) * i) / steps;
    const n = a[1] + ((b[1] - a[1]) * i) / steps;
    return { lat: 47 + n * NORTH, lon: -122 + e * EAST };
  });

const incident = (over: Partial<Incident> = {}): Incident => ({
  id: 'i1',
  category: 6,
  magnitude: 2,
  description: 'Slow traffic',
  from: 'A St',
  to: 'B St',
  delaySeconds: null,
  lengthMeters: 500,
  shape: shape([0, 2000], [0, 2500]),
  ...over,
});

describe('the rules', () => {
  test('are written down in one place', () => {
    expect(INCIDENT_RULES).toEqual({ nearMeters: 25, alongShare: 0.5, alongMeters: 500, maxShown: 5, boxMaxKm2: 9000, maxBoxes: 4, boxMarginMeters: 100 });
    expect({ SAMPLES_PER_INCIDENT, WORK_PER_CHECK, MAX_ROUTE_PIECES }).toEqual({ SAMPLES_PER_INCIDENT: 2000, WORK_PER_CHECK: 5_000_000, MAX_ROUTE_PIECES: 100_000 });
  });
});

describe('along the route', () => {
  test('an incident lying on the route counts', () => {
    expect(alongRoute(index, shape([0, 2000], [0, 3000]))).toBe(true);
  });

  test('one 20 m to the side still counts, on either side; one 35 m off (the other carriageway) does not', () => {
    expect(alongRoute(index, shape([20, 2000], [20, 3000]))).toBe(true);
    // 20 m west is in the next 200 m cell over from the route's own.
    expect(alongRoute(index, shape([-20, 2000], [-20, 3000]))).toBe(true);
    expect(alongRoute(index, shape([35, 2000], [35, 3000]))).toBe(false);
    expect(alongRoute(index, shape([-35, 2000], [-35, 3000]))).toBe(false);
  });

  test('24 m to the side is near, 27 m is not', () => {
    expect(alongRoute(index, shape([24, 2000], [24, 3000]))).toBe(true);
    expect(alongRoute(index, shape([27, 2000], [27, 3000]))).toBe(false);
  });

  test('a route running east, and a route of one long straight stretch, work the same', () => {
    const east: LatLon[] = Array.from({ length: 221 }, (_, i) => ({ lat: 47, lon: -122 + i * 50 * EAST }));
    const eastIndex = routeIndex(east);
    expect(alongRoute(eastIndex, shape([2000, 0], [3000, 0]))).toBe(true);
    expect(alongRoute(eastIndex, shape([2000, -20], [3000, -20]))).toBe(true);
    expect(alongRoute(eastIndex, shape([2000, 35], [3000, 35]))).toBe(false);
    // A route near the top edge of its 200 m cells, east and north: an
    // incident 15 m past it is in the next cell up, and still near.
    const shifted = routeIndex([{ lat: 47 + 190 * NORTH, lon: -122 + 190 * EAST }, { lat: 47 + 190 * NORTH, lon: -122 + 3190 * EAST }, { lat: 47 + 3190 * NORTH, lon: -122 + 3190 * EAST }]);
    expect(alongRoute(shifted, shape([1000, 205], [2000, 205]))).toBe(true);
    expect(alongRoute(shifted, shape([3205, 1000], [3205, 2000]))).toBe(true);
    // Two points 11 km apart: an incident at the middle is still on the route.
    const straight = routeIndex([line[0]!, line[220]!]);
    expect(alongRoute(straight, shape([0, 5000], [0, 6000]))).toBe(true);
    expect(alongRoute(straight, shape([-20, 5000], [-20, 6000]))).toBe(true);
    expect(alongRoute(straight, shape([35, 5000], [35, 6000]))).toBe(false);
  });

  test('a long jam the route joins counts once 500 m of it is along the route, though most of it is not', () => {
    // 10 km running north: the last 3 km of the route, then 7 km past its end.
    expect(alongRoute(index, shape([0, 8000], [0, 18_000], 20))).toBe(true);
    // Only the last 400 m of the route: not enough.
    expect(alongRoute(index, shape([0, 10_600], [0, 20_600], 20))).toBe(false);
    // Close to the line: 2 km running north past the route's end, 550 m of it
    // along the route counts, 450 m does not (up to 25 m past the end is near).
    expect(alongRoute(index, shape([0, 10_475], [0, 12_475], 20))).toBe(true);
    expect(alongRoute(index, shape([0, 10_575], [0, 12_575], 20))).toBe(false);
  });

  test('a very long line crossing the route, measured at one place on it, does not count by the 500 m rule', () => {
    // 1,200 km, measured about every 600 m. Its middle 590 m stretch, across
    // the route, is measured at one place, right on it: 590 m would count as
    // along the route if that place's whole stretch were taken as near.
    const crossing = [...shape([-600_000, 5000], [-295, 5000]), ...shape([295, 5000], [600_000, 5000])];
    expect(alongRoute(index, crossing)).toBe(false);
  });

  test('exactly half its length along the route is enough', () => {
    // 8 m running north past the route's end at 11,000 m: measured at 11,023 m (near) and 11,027 m (not).
    expect(alongRoute(index, shape([0, 11_021], [0, 11_029]))).toBe(true);
    // 12 m: measured at 11,023 m (near), 11,027 m and 11,031 m: a third.
    expect(alongRoute(index, shape([0, 11_021], [0, 11_033]))).toBe(false);
  });

  test('a parallel street 100 m away does not count', () => {
    expect(alongRoute(index, shape([100, 2000], [100, 3000]))).toBe(false);
  });

  test('a cross street that only touches the route does not count', () => {
    expect(alongRoute(index, shape([-400, 5000], [400, 5000]))).toBe(false);
  });

  test('it counts when at least half its length is along the route, measured by length, not by its points', () => {
    // 600 m along the route, then 400 m off it; then 400 m along, 600 m off.
    expect(alongRoute(index, [...shape([0, 6000], [0, 6600]), ...shape([0, 6600], [400, 6600]).slice(1)])).toBe(true);
    expect(alongRoute(index, [...shape([0, 6000], [0, 6400]), ...shape([0, 6400], [600, 6400]).slice(1)])).toBe(false);
    // Few points on the route, many off it: still mostly along the route by length.
    expect(alongRoute(index, [...shape([0, 7000], [0, 8000]), ...shape([0, 8000], [100, 8000], 20).slice(1)])).toBe(true);
  });

  test('a single point counts when it is on the route, and not 40 m off', () => {
    expect(alongRoute(index, [{ lat: 47 + 4000 * NORTH, lon: -122 + 10 * EAST }])).toBe(true);
    expect(alongRoute(index, [{ lat: 47 + 4000 * NORTH, lon: -122 + 40 * EAST }])).toBe(false);
    // 20 m before the start, in the cell south of the route's first one.
    expect(alongRoute(index, [{ lat: 47 - 20 * NORTH, lon: -122 }])).toBe(true);
  });

  test('beyond the ends of the route does not count', () => {
    expect(alongRoute(index, shape([0, 12_000], [0, 13_000]))).toBe(false);
    expect(alongRoute(index, shape([0, -2000], [0, -1000]))).toBe(false);
  });

  test('an empty shape, or a route of one point, never counts', () => {
    expect(alongRoute(index, [])).toBe(false);
    expect(alongRoute(routeIndex([line[0]!]), shape([0, 0], [0, 10]))).toBe(false);
  });
});

describe('the boxes asked for', () => {
  test('a short route is one box, its points plus a 100 m margin', () => {
    const { boxes, cut } = routeBoxes(line);
    expect(cut).toBe(false);
    expect(boxes).toHaveLength(1);
    const b = boxes[0]!;
    expect(b.minLat).toBeCloseTo(47 - 100 * NORTH, 6);
    expect(b.maxLat).toBeCloseTo(47 + 11_000 * NORTH + 100 * NORTH, 6);
    // The margin in longitude is figured at the box's middle latitude: within a metre here.
    expect(b.minLon).toBeCloseTo(-122 - 100 * EAST, 4);
    expect(b.maxLon).toBeCloseTo(-122 + 100 * EAST, 4);
    expect(b.minLon).toBeLessThan(-122 - 99 * EAST);
    expect(b.maxLon).toBeGreaterThan(-122 + 99 * EAST);
  });

  test('a long diagonal route is split into boxes under the area cap, overlapping at a point, covering it all', () => {
    // 300 km north-east, a point every 500 m.
    const long: LatLon[] = Array.from({ length: 601 }, (_, i) => ({ lat: 47 + i * 354 * NORTH, lon: -122 + i * 354 * EAST }));
    const { boxes, cut } = routeBoxes(long);
    expect(boxes.length).toBeGreaterThan(1);
    expect(boxes.length).toBeLessThanOrEqual(INCIDENT_RULES.maxBoxes);
    for (const b of boxes) expect(areaKm2(b)).toBeLessThanOrEqual(INCIDENT_RULES.boxMaxKm2);
    // Each box but the last is filled close to the cap, so no more are asked for than needed.
    for (const b of boxes.slice(0, -1)) expect(areaKm2(b)).toBeGreaterThan(8500);
    expect(cut).toBe(false);
    // Every stretch between two points lies wholly in one box, the one between two boxes too.
    for (let i = 1; i < long.length; i += 1) expect(boxes.some((b) => inside(b, long[i - 1]!) && inside(b, long[i]!))).toBe(true);
  });

  test('past the most boxes, the rest is cut, and how far along was checked is given', () => {
    // 1,500 km north-east: far more than four boxes.
    const veryLong: LatLon[] = Array.from({ length: 3001 }, (_, i) => ({ lat: 47 + i * 354 * NORTH, lon: -122 + i * 354 * EAST }));
    const { boxes, cut, coveredMeters } = routeBoxes(veryLong);
    expect(boxes).toHaveLength(INCIDENT_RULES.maxBoxes);
    expect(cut).toBe(true);
    // The distance to the last point in a box, against a great-circle sum of the stretches up to it.
    const last = veryLong.findLastIndex((p) => boxes.some((b) => inside(b, p)));
    let greatCircle = 0;
    for (let i = 1; i <= last; i += 1) greatCircle += haversine(veryLong[i - 1]!, veryLong[i]!);
    expect(Math.abs(coveredMeters - greatCircle) / greatCircle).toBeLessThan(0.005);
    // And to the metre, against the same flat measure of each stretch: every stretch up to the last point is counted.
    let flat = 0;
    for (let i = 1; i <= last; i += 1) {
      const a = veryLong[i - 1]!;
      const b = veryLong[i]!;
      flat += Math.hypot((b.lon - a.lon) * 111_195 * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180), (b.lat - a.lat) * 111_195);
    }
    expect(Math.abs(coveredMeters - flat)).toBeLessThan(1);
    expect(coveredMeters).toBeGreaterThan(500_000);
    // Every point up to the covered distance is in a box.
    let walked = 0;
    for (let i = 0; i < veryLong.length; i += 1) {
      if (i > 0) walked += 500;
      if (walked > coveredMeters) break;
      expect(boxes.some((b) => inside(b, veryLong[i]!))).toBe(true);
    }
  });

  test('a single stretch whose box is over the area cap is still one box: the route is covered, not cut', () => {
    // 150 km east and 150 km north in one stretch: about 22,500 square km.
    const far = shape([0, 0], [150_000, 150_000]);
    const { boxes, cut, coveredMeters } = routeBoxes(far);
    expect(boxes).toHaveLength(1);
    expect(areaKm2(boxes[0]!)).toBeGreaterThan(INCIDENT_RULES.boxMaxKm2);
    expect(cut).toBe(false);
    expect(coveredMeters).toBeGreaterThan(200_000);
  });

  test('near the pole the margin stays about 100 m east and west, not a band around the globe', () => {
    const polar: LatLon[] = [
      { lat: 89.9, lon: 10 },
      { lat: 89.91, lon: 10 },
    ];
    const b = routeBoxes(polar).boxes[0]!;
    expect(b.maxLon - b.minLon).toBeLessThan(0.2);
    expect(b.minLon).toBeGreaterThan(9.8);
  });

  test('a route with fewer than two points has no boxes', () => {
    expect(routeBoxes([]).boxes).toEqual([]);
    expect(routeBoxes([line[0]!]).boxes).toEqual([]);
  });
});

describe('the incidents picked', () => {
  test('only those along the route, each once even when two boxes gave it, closures then longest delays first', () => {
    const found = [
      incident({ id: 'a', magnitude: 1, delaySeconds: 600 }),
      incident({ id: 'off', magnitude: 4, shape: shape([150, 1000], [150, 2000]) }),
      incident({ id: 'b', magnitude: 4, category: 8 }),
      incident({ id: 'a', magnitude: 1, delaySeconds: 600 }),
      incident({ id: 'c', magnitude: 2, delaySeconds: 120 }),
      incident({ id: 'd', magnitude: 2, delaySeconds: 900 }),
      incident({ id: 'f', magnitude: 2, delaySeconds: null, lengthMeters: 300 }),
      incident({ id: 'e', magnitude: 2, delaySeconds: null, lengthMeters: 900 }),
      // A road closed that TomTom gives no size of delay for is still a closure.
      incident({ id: 'z', magnitude: 0, category: 8 }),
    ];
    const picked = pickIncidents(found, index);
    expect(picked.items.map((i) => i.id)).toEqual(['b', 'z', 'd', 'c', 'e']);
    expect(picked.more).toBe(2);
  });

  test('closed is a road closed, or a delay TomTom gives as indefinite (size 4), of any kind', () => {
    expect(isClosed({ category: 8, magnitude: 0 })).toBe(true);
    expect(isClosed({ category: 7, magnitude: 4 })).toBe(true);
    expect(isClosed({ category: 7, magnitude: 3 })).toBe(false);
    expect(isClosed({ category: 6, magnitude: 2 })).toBe(false);
  });

  test('none along the route is an empty list', () => {
    expect(pickIncidents([incident({ shape: shape([500, 0], [500, 1000]) })], index)).toEqual({ items: [], more: 0, spent: false });
  });
});

describe('a hostile answer', () => {
  test('a very long incident is measured at about SAMPLES_PER_INCIDENT places, not every 5 m', () => {
    // 1,000 km straight across the route, two points.
    const budget = { left: WORK_PER_CHECK };
    expect(alongRoute(index, shape([-500_000, 5000], [500_000, 5000]), budget)).toBe(false);
    const used = WORK_PER_CHECK - budget.left;
    expect(used).toBeGreaterThanOrEqual(SAMPLES_PER_INCIDENT);
    expect(used).toBeLessThan(SAMPLES_PER_INCIDENT + 100);
  });

  test('a large but ordinary answer is judged in full: 500 incidents of 1 km, a fifth of them along the route', () => {
    const found = Array.from({ length: 500 }, (_, i) => {
      const n = (i * 97) % 10_000;
      // Along the route, or on a street 100 m to 400 m east of it.
      const e = i % 5 === 0 ? 0 : 100 + (i % 4) * 100;
      return incident({ id: `o${i}`, shape: shape([e, n], [e, n + 1000], 10) });
    });
    const picked = pickIncidents(found, index);
    expect(picked.spent).toBe(false);
    expect(picked.items.length + picked.more).toBe(100);
  });

  test('a budget spent partway leaves the incident uncounted, stops measuring, and nothing after it counts', () => {
    // 1 km along the route, then 5 km off it.
    const on = [...shape([0, 2000], [0, 3000]), ...shape([0, 3000], [5000, 3000]).slice(1)];
    const budget = { left: 50 };
    expect(alongRoute(index, on, budget)).toBe(false);
    // Measuring stopped where the budget ran out (-1: spent), not after the rest.
    expect(budget.left).toBe(-1);
    expect(alongRoute(index, on, budget)).toBe(false);
    expect(alongRoute(index, [on[0]!], budget)).toBe(false);
    // With work to spare it counts.
    expect(alongRoute(index, shape([0, 2000], [0, 3000]), { left: 100_000 })).toBe(true);
  });

  test('an incident whose last place could not be measured does not count', () => {
    // 8 m on the route, measured at two places: half of it would be enough.
    const tiny = shape([0, 2000], [0, 2008]);
    const full = { left: WORK_PER_CHECK };
    expect(alongRoute(index, tiny, full)).toBe(true);
    const cost = WORK_PER_CHECK - full.left;
    // The least budget it counts with is all it costs.
    let need = 0;
    while (!alongRoute(index, tiny, { left: need }) && need <= cost) need += 1;
    expect(need).toBe(cost);
    // The same for a single point.
    const point = [tiny[0]!];
    const pointFull = { left: WORK_PER_CHECK };
    expect(alongRoute(index, point, pointFull)).toBe(true);
    const pointCost = WORK_PER_CHECK - pointFull.left;
    expect(pointCost).toBeGreaterThan(2);
    expect(alongRoute(index, point, { left: pointCost - 1 })).toBe(false);
  });

  test('a line of two points in one place counts where that place is near the route', () => {
    const p = { lat: 47 + 2000 * NORTH, lon: -122 };
    expect(alongRoute(index, [p, p])).toBe(true);
    expect(alongRoute(index, [{ lat: p.lat, lon: -122 + 100 * EAST }, { lat: p.lat, lon: -122 + 100 * EAST }])).toBe(false);
  });

  test("each of an incident's points is taken from the budget, even where they don't move", () => {
    const still: LatLon[] = Array.from({ length: 10_000 }, () => ({ lat: 47 + 2000 * NORTH, lon: -122 }));
    const budget = { left: WORK_PER_CHECK };
    expect(alongRoute(index, still, budget)).toBe(true);
    expect(WORK_PER_CHECK - budget.left).toBeGreaterThanOrEqual(10_000);
    const short = { left: 50 };
    expect(alongRoute(index, still, short)).toBe(false);
    expect(short.left).toBe(-1);
  });

  test('one budget serves the whole trip check, not each incident: once it is spent, nothing after is judged', () => {
    // 3,000 lines of 1,000 km across the route (about 2,000 places measured each), then one on it.
    const flood = Array.from({ length: 3000 }, (_, i) => incident({ id: `f${i}`, shape: shape([-500_000, (i * 3) % 11_000], [500_000, (i * 3) % 11_000]) }));
    const real = incident({ id: 'real' });
    expect(pickIncidents([real], index)).toMatchObject({ items: [{ id: 'real' }], spent: false });
    expect(pickIncidents([...flood, real], index)).toEqual({ items: [], more: 0, spent: true });
    // The next check starts with a full budget of its own.
    expect(pickIncidents([real], index)).toMatchObject({ items: [{ id: 'real' }], spent: false });
  });

  test('thousands of lines across the globe are judged in well under the request timeout, and none counts', () => {
    const found = Array.from({ length: 20_000 }, (_, i) => incident({ id: `x${i}`, shape: shape([-500_000, (i * 5) % 11_000], [500_000, (i * 5) % 11_000]) }));
    expect(pickIncidents(found, index)).toEqual({ items: [], more: 0, spent: true });
  });

  test('a route line crammed into one spot: each segment measured is taken from the budget', () => {
    // 20,000 points back and forth over the same 150 m, and an incident 40 m beside it.
    const crammed: LatLon[] = Array.from({ length: 20_000 }, (_, i) => ({ lat: 47 + (i % 2) * 150 * NORTH, lon: -122 }));
    const beside = shape([40, 0], [40, 150]);
    const idx = routeIndex(crammed);
    const budget = { left: WORK_PER_CHECK };
    for (let i = 0; i < 1000 && budget.left > 0; i += 1) expect(alongRoute(idx, beside, budget)).toBe(false);
    expect(budget.left).toBe(-1);
  });

  test('a route line of very long segments is indexed only so far, quickly', () => {
    // 20,000 points jumping 1,000 km back and forth: 100 million 200 m pieces, if all were indexed.
    const jumping: LatLon[] = Array.from({ length: 20_000 }, (_, i) => ({ lat: 40 + (i % 2) * 9, lon: -110 }));
    const idx = routeIndex(jumping);
    // Each 200 m piece is filed under at most 4 x 4 cells, and the cap was reached.
    const filed = [...idx.cells.values()].reduce((sum, list) => sum + list.length, 0);
    expect(filed).toBeLessThanOrEqual(MAX_ROUTE_PIECES * 16);
    expect(filed).toBeGreaterThan(MAX_ROUTE_PIECES);
    // A segment is filed once in each cell, not once for each of its pieces there.
    expect(filed).toBeLessThan(MAX_ROUTE_PIECES * 4);
    // The first stretch is indexed: a place on it is near.
    expect(alongRoute(idx, [{ lat: 41, lon: -110 }])).toBe(true);
  });
});

function areaKm2(b: { minLat: number; maxLat: number; minLon: number; maxLon: number }): number {
  const mid = ((b.minLat + b.maxLat) / 2) * (Math.PI / 180);
  return (b.maxLat - b.minLat) * 110.574 * (b.maxLon - b.minLon) * 111.32 * Math.cos(mid);
}
function haversine(a: LatLon, b: LatLon): number {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}
function inside(b: { minLat: number; maxLat: number; minLon: number; maxLon: number }, p: LatLon): boolean {
  return p.lat >= b.minLat && p.lat <= b.maxLat && p.lon >= b.minLon && p.lon <= b.maxLon;
}
