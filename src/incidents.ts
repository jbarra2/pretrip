// Traffic incidents along a trip's route. Pure: no calls, no clock.
//
// - TomTom is asked for the incidents in boxes around the route's line, each
//   under its area cap; a long route is split into a few boxes, and past the
//   most boxes the rest of the route isn't checked (and the answer says how
//   far it was).
// - An incident counts only when it runs along the route: at least half its
//   length, or at least 500 m of it, lies within a few metres of the route's
//   line. A cross street that only touches the route, a parallel street, or
//   the other side of a divided highway does not count.
// - The worst come first: closures, then the heaviest delays by TomTom's
//   measure, then the longest delays, then the longest incidents. Each is
//   listed once.

import type { Incident, LatLon } from './tomtom.ts';

export const INCIDENT_RULES = {
  // An incident's line counts as on the route within this distance of it...
  nearMeters: 25,
  // ...and the incident counts when at least this share of its length does...
  alongShare: 0.5,
  // ...or at least this many metres of it (a long jam the route joins).
  alongMeters: 500,
  // The most incidents listed; the rest are counted.
  maxShown: 5,
  // TomTom refuses a box over 10,000 square km; each box stays under this.
  boxMaxKm2: 9000,
  // The most boxes asked for in one trip check (each one TomTom request).
  maxBoxes: 4,
  // Each box reaches this far past the route's line.
  boxMarginMeters: 100,
} as const;

export interface Box {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}

const METERS_PER_DEG_LAT = 111_195;
const CELL = 200; // metres, well over nearMeters
// The most 200 m pieces of route line indexed: about 20,000 km, far more than
// any drive, so a hostile line can't fill the memory.
export const MAX_ROUTE_PIECES = 100_000;

type XY = [number, number];
type Segment = [XY, XY];

export interface RouteIndex {
  toXY: (p: LatLon) => XY;
  // Every route segment within a cell of each cell, so a place needs one look.
  cells: Map<number, Segment[]>;
  empty: boolean;
}

// One number for a cell; cells reach at most 40,000 km / 200 m = 200,000 from
// the route's start each way, inside the 2^18 offset.
const cellKey = (cx: number, cy: number) => (cx + 262_144) * 524_288 + (cy + 262_144);

// The route's line in metres around its first point. Each segment is cut into
// pieces of at most 200 m, and filed under the cells each piece touches and
// their neighbours: so a place within nearMeters of a segment finds it in its
// own cell.
export function routeIndex(line: LatLon[]): RouteIndex {
  const origin = line[0] ?? { lat: 0, lon: 0 };
  const cos = Math.cos((origin.lat * Math.PI) / 180);
  const toXY = (p: LatLon): XY => [(p.lon - origin.lon) * METERS_PER_DEG_LAT * cos, (p.lat - origin.lat) * METERS_PER_DEG_LAT];
  const cells = new Map<number, Segment[]>();
  let pieces = 0;
  for (let i = 1; i < line.length; i += 1) {
    const a = toXY(line[i - 1] as LatLon);
    const b = toXY(line[i] as LatLon);
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / CELL));
    if (pieces + n > MAX_ROUTE_PIECES) break;
    pieces += n;
    const seg: Segment = [a, b];
    for (let k = 0; k < n; k += 1) {
      const p0x = a[0] + ((b[0] - a[0]) * k) / n;
      const p0y = a[1] + ((b[1] - a[1]) * k) / n;
      const p1x = a[0] + ((b[0] - a[0]) * (k + 1)) / n;
      const p1y = a[1] + ((b[1] - a[1]) * (k + 1)) / n;
      const x0 = Math.floor(Math.min(p0x, p1x) / CELL) - 1;
      const x1 = Math.floor(Math.max(p0x, p1x) / CELL) + 1;
      const y0 = Math.floor(Math.min(p0y, p1y) / CELL) - 1;
      const y1 = Math.floor(Math.max(p0y, p1y) / CELL) + 1;
      for (let x = x0; x <= x1; x += 1) {
        for (let y = y0; y <= y1; y += 1) {
          const key = cellKey(x, y);
          const list = cells.get(key);
          // A segment's pieces are filed one after another, so a repeat is the last one filed.
          if (!list) cells.set(key, [seg]);
          else if (list[list.length - 1] !== seg) list.push(seg);
        }
      }
    }
  }
  return { toXY, cells, empty: line.length < 2 };
}

function segmentDistance(px: number, py: number, a: XY, b: XY): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len2));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

// The most places along one incident that are checked, and the most work
// (places checked plus route segments measured) in one trip check: real
// answers use a small part of either, and a hostile one (lines across the
// globe, or a route line crammed into one spot) can't hold the server up.
export const SAMPLES_PER_INCIDENT = 2000;
export const WORK_PER_CHECK = 5_000_000;

// What's left of a trip check's work; -1 once some work didn't fit.
export interface Budget {
  left: number;
}

// Whether the place is near the route. Each place and each segment measured
// is taken from the budget; once it is spent, nothing is near.
function nearRoute(index: RouteIndex, px: number, py: number, budget: Budget): boolean {
  budget.left -= 1;
  const list = index.cells.get(cellKey(Math.floor(px / CELL), Math.floor(py / CELL)));
  if (!list) return false;
  if (budget.left < list.length) {
    budget.left = -1;
    return false;
  }
  budget.left -= list.length;
  for (const [a, b] of list) if (segmentDistance(px, py, a, b) <= INCIDENT_RULES.nearMeters) return true;
  return false;
}

// The share of the shape's length that lies near the route, measured every
// 5 m along it (further apart for a long one, so about SAMPLES_PER_INCIDENT
// places at most, one more for each of its points). A single point counts
// when it is near. Once the budget is spent, nothing more counts.
export function alongRoute(index: RouteIndex, shape: LatLon[], budget: Budget = { left: WORK_PER_CHECK }): boolean {
  if (index.empty || shape.length === 0) return false;
  // Nothing left for even its points: it can't be judged.
  if (budget.left < shape.length) {
    budget.left = -1;
    return false;
  }
  budget.left -= shape.length;
  const pts = shape.map(index.toXY);
  const first = pts[0] as XY;
  if (pts.length === 1) return nearRoute(index, first[0], first[1], budget);
  let length = 0;
  for (let i = 1; i < pts.length; i += 1) length += Math.hypot((pts[i] as XY)[0] - (pts[i - 1] as XY)[0], (pts[i] as XY)[1] - (pts[i - 1] as XY)[1]);
  const step = Math.max(5, length / SAMPLES_PER_INCIDENT);
  let total = 0;
  let near = 0;
  // Where the shape comes near the route or leaves it, the piece measured
  // there may be near for only part of its length: their sum is how far off
  // the near length can be, so only near - edges is surely along the route.
  let edges = 0;
  let wasNear: boolean | null = null;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1] as XY;
    const b = pts[i] as XY;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len === 0) continue;
    const n = Math.max(1, Math.ceil(len / step));
    const piece = len / n;
    for (let k = 0; k < n; k += 1) {
      // A budget spent partway through leaves the incident half measured: it doesn't count.
      if (budget.left <= 0) {
        budget.left = -1;
        return false;
      }
      const t = (k + 0.5) / n;
      total += piece;
      const isNear = nearRoute(index, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, budget);
      if (isNear) near += piece;
      if (wasNear !== null && isNear !== wasNear) edges += piece;
      wasNear = isNear;
    }
  }
  if (budget.left < 0) return false;
  if (total === 0) return nearRoute(index, first[0], first[1], budget);
  return near / total >= INCIDENT_RULES.alongShare || near - edges >= INCIDENT_RULES.alongMeters;
}

// Closed: the road is closed, or TomTom gives the delay as indefinite (size 4).
export function isClosed(i: Pick<Incident, 'magnitude' | 'category'>): boolean {
  return i.magnitude === 4 || i.category === 8;
}

// The box with the margin added on every side.
function withMargin(b: Box): Box {
  const mid = (((b.minLat + b.maxLat) / 2) * Math.PI) / 180;
  const dLat = INCIDENT_RULES.boxMarginMeters / METERS_PER_DEG_LAT;
  const dLon = INCIDENT_RULES.boxMarginMeters / (METERS_PER_DEG_LAT * Math.max(0.01, Math.cos(mid)));
  return { minLat: b.minLat - dLat, maxLat: b.maxLat + dLat, minLon: b.minLon - dLon, maxLon: b.maxLon + dLon };
}

function areaKm2(b: Box): number {
  const mid = (((b.minLat + b.maxLat) / 2) * Math.PI) / 180;
  return (b.maxLat - b.minLat) * 110.574 * (b.maxLon - b.minLon) * 111.32 * Math.cos(mid);
}

function metersBetween(a: LatLon, b: LatLon): number {
  const cos = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  return Math.hypot((b.lon - a.lon) * METERS_PER_DEG_LAT * cos, (b.lat - a.lat) * METERS_PER_DEG_LAT);
}

// Boxes along the route, each under the area cap and overlapping the next at
// one point, at most maxBoxes; coveredMeters is how far along the route they
// reach, and cut says whether that is short of the end.
export function routeBoxes(line: LatLon[]): { boxes: Box[]; coveredMeters: number; cut: boolean } {
  if (line.length < 2) return { boxes: [], coveredMeters: 0, cut: false };
  const boxes: Box[] = [];
  let start = 0;
  let lastEnd = 0;
  while (start < line.length - 1 && boxes.length < INCIDENT_RULES.maxBoxes) {
    const first = line[start] as LatLon;
    let box: Box = { minLat: first.lat, maxLat: first.lat, minLon: first.lon, maxLon: first.lon };
    let end = start;
    // Grow the box point by point while it stays under the cap; every box
    // takes at least one segment, however long.
    while (end + 1 < line.length) {
      const p = line[end + 1] as LatLon;
      const grown = { minLat: Math.min(box.minLat, p.lat), maxLat: Math.max(box.maxLat, p.lat), minLon: Math.min(box.minLon, p.lon), maxLon: Math.max(box.maxLon, p.lon) };
      if (end > start && areaKm2(withMargin(grown)) > INCIDENT_RULES.boxMaxKm2) break;
      box = grown;
      end += 1;
    }
    boxes.push(withMargin(box));
    lastEnd = end;
    start = end;
  }
  let coveredMeters = 0;
  for (let k = 1; k <= lastEnd; k += 1) coveredMeters += metersBetween(line[k - 1] as LatLon, line[k] as LatLon);
  return { boxes, coveredMeters, cut: lastEnd < line.length - 1 };
}

const worse = (x: Incident, y: Incident) => Number(isClosed(y)) - Number(isClosed(x)) || y.magnitude - x.magnitude || (y.delaySeconds ?? 0) - (x.delaySeconds ?? 0) || (y.lengthMeters ?? 0) - (x.lengthMeters ?? 0);

// The incidents along the route, each once, worst first, at most maxShown;
// spent says the work ran out, so some may not have been judged.
export function pickIncidents(found: Incident[], index: RouteIndex): { items: Incident[]; more: number; spent: boolean } {
  const seen = new Set<string>();
  const along: Incident[] = [];
  const budget: Budget = { left: WORK_PER_CHECK };
  for (const inc of found) {
    if (seen.has(inc.id)) continue;
    seen.add(inc.id);
    if (alongRoute(index, inc.shape, budget)) along.push(inc);
  }
  along.sort(worse);
  return { items: along.slice(0, INCIDENT_RULES.maxShown), more: Math.max(0, along.length - INCIDENT_RULES.maxShown), spent: budget.left < 0 };
}
