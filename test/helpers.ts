// Shared test helpers: the real app on a real 127.0.0.1 port, with a real
// in-memory database, a fake TomTom and a fake NWS. Places are made up.

import type { Server } from 'node:http';
import { request } from 'node:http';
import { appDeps, createApp, listen, portOf } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';
import { consoleLog } from '../src/log.ts';
import { placeStore } from '../src/places.ts';
import { DEFAULT_TIME_ZONE, rfc3339 } from '../src/time.ts';
import type { FetchLike } from '../src/upstream.ts';
import type { Usage } from '../src/usage.ts';

// A key with characters that URL encoding changes, like a real key could.
export const KEY = 'FAKE+TOMTOM/KEY-FOR-TESTS';
export const KEY_SPELLINGS = [KEY, encodeURIComponent(KEY), new URLSearchParams({ k: KEY }).toString().slice(2)];
export const NOW = new Date('2026-12-08T19:00:00Z');

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// A made-up geocoder: any address matches at a fixed point, except ones
// containing "Nowhere", which match nothing.
export function geocodeBody(address: string, over: Record<string, unknown> = {}) {
  if (address.includes('Nowhere')) return { summary: { numResults: 0 }, results: [] };
  return {
    summary: { numResults: 1 },
    results: [{ type: 'Point Address', address: { freeformAddress: `${address} (matched)` }, position: { lat: 47.01, lon: -122.91 }, ...over }],
  };
}

export function addressOf(url: URL): string {
  const m = /^\/search\/2\/geocode\/(.*)\.json$/.exec(url.pathname);
  if (!m?.[1]) throw new Error(`unexpected TomTom path ${url.pathname}`);
  return decodeURIComponent(m[1]);
}

export const fakeTomTom: FetchLike = async (url) => json(geocodeBody(addressOf(url)));

// A TomTom route answer in the recorded shape, made-up numbers: the summary
// only, or with `line` its points too (as a route leaving now comes).
export function routeBody(r: { departure: Date; arrival: Date; travel: number; noTraffic?: number; length?: number; line?: { lat: number; lon: number }[] }, over: Record<string, unknown> = {}) {
  const summary = {
    lengthInMeters: r.length ?? 40234,
    travelTimeInSeconds: r.travel,
    trafficDelayInSeconds: 0,
    trafficLengthInMeters: 0,
    departureTime: rfc3339(r.departure, DEFAULT_TIME_ZONE),
    arrivalTime: rfc3339(r.arrival, DEFAULT_TIME_ZONE),
    ...(r.noTraffic === undefined ? {} : { noTrafficTravelTimeInSeconds: r.noTraffic, historicTrafficTravelTimeInSeconds: r.travel, liveTrafficIncidentsTravelTimeInSeconds: r.travel }),
    ...over,
  };
  const points = r.line?.map((p) => ({ latitude: p.lat, longitude: p.lon }));
  return { formatVersion: '0.0.12', routes: [{ summary, legs: [points ? { summary, points } : { summary }], sections: [{ startPointIndex: 0, endPointIndex: 9, sectionType: 'TRAVEL_MODE', travelMode: 'car' }] }] };
}

export const INCIDENTS_PATH = /^\/traffic\/services\/5\/incidentDetails$/;

// A made-up TomTom incident in the recorded shape, along `shape` (lat, lon).
export function incidentFeature(shape: { lat: number; lon: number }[], over: Record<string, unknown> = {}) {
  const coordinates = shape.map((p) => [p.lon, p.lat]);
  return {
    type: 'Feature',
    geometry: coordinates.length === 1 ? { type: 'Point', coordinates: coordinates[0] } : { type: 'LineString', coordinates },
    properties: { id: 'made-up-1', iconCategory: 6, magnitudeOfDelay: 2, events: [{ code: 101, description: 'Backed up traffic' }], from: 'Example Ave', to: 'Sample St', length: 900, delay: 180, ...over },
  };
}

export const ROUTE_PATH = /^\/routing\/1\/calculateRoute\/([^/]+)\/json$/;

// A made-up TomTom that answers geocodes, routes and incidents. An arrive-by
// route arrives exactly when asked and takes arriveTravel seconds; a route
// leaving now leaves at clock() and takes nowTravel seconds, noTraffic of them
// without traffic, and carries `line` when one is given (with none, pretrip
// asks for no incidents; a function gives each route its own, from the route's
// URL). Incidents are none, unless incidents() gives some.
export function fakeRoutes(
  opts: {
    clock?: () => Date;
    arriveTravel?: number;
    nowTravel?: number;
    noTraffic?: number;
    line?: { lat: number; lon: number }[] | ((url: URL) => { lat: number; lon: number }[]);
    incidents?: (url: URL) => unknown[];
  } = {},
): FetchLike {
  const clock = opts.clock ?? (() => NOW);
  return async (url) => {
    if (url.pathname.startsWith('/search/')) return json(geocodeBody(addressOf(url)));
    if (INCIDENTS_PATH.test(url.pathname)) return json({ incidents: opts.incidents?.(url) ?? [] });
    if (!ROUTE_PATH.test(url.pathname)) throw new Error(`unexpected TomTom path ${url.pathname}`);
    const arriveAt = url.searchParams.get('arriveAt');
    if (arriveAt) {
      const arrival = new Date(arriveAt);
      const travel = opts.arriveTravel ?? 95 * 60;
      return json(routeBody({ departure: new Date(arrival.getTime() - travel * 1000), arrival, travel }));
    }
    const departure = clock();
    const travel = opts.nowTravel ?? 72 * 60;
    return json(routeBody({ departure, arrival: new Date(departure.getTime() + travel * 1000), travel, noTraffic: opts.noTraffic ?? 60 * 60, line: typeof opts.line === 'function' ? opts.line(url) : opts.line }));
  };
}

// A made-up NWS forecast hour in the recorded shape.
export function nwsPeriod(start: Date, over: Record<string, unknown> = {}) {
  return {
    number: 1,
    name: '',
    startTime: rfc3339(start, DEFAULT_TIME_ZONE),
    endTime: rfc3339(new Date(start.getTime() + 3600_000), DEFAULT_TIME_ZONE),
    isDaytime: true,
    temperature: 30 + start.getUTCHours(),
    temperatureUnit: 'F',
    temperatureTrend: null,
    probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 20 },
    dewpoint: { unitCode: 'wmoUnit:degC', value: 5 },
    relativeHumidity: { unitCode: 'wmoUnit:percent', value: 80 },
    windSpeed: '8 mph',
    windDirection: 'SSW',
    icon: 'https://api.weather.gov/icons/land/day/bkn?size=small',
    shortForecast: 'Mostly Cloudy',
    detailedForecast: '',
    ...over,
  };
}

// The forecast address the fake NWS gives a point: one gridpoint per tenth
// of a degree, so places close together share a forecast.
export function gridpointOf(lat: number, lon: number): string {
  return `https://api.weather.gov/gridpoints/TST/${Math.round(lat * 10)},${Math.round(Math.abs(lon) * 10)}/forecast/hourly`;
}

export const POINTS_PATH = /^\/points\/(-?[\d.]+),(-?[\d.]+)$/;
export const ALERTS_PATH = /^\/alerts\/active$/;

// A made-up NWS alert's properties in the recorded shape: a severe winter
// storm warning that ends at 6:00 AM on Wed, Dec 9 in Los Angeles.
export function alertProps(over: Record<string, unknown> = {}) {
  return {
    id: 'urn:test:storm',
    status: 'Actual',
    messageType: 'Alert',
    severity: 'Severe',
    event: 'Winter Storm Warning',
    onset: null,
    expires: null,
    ends: '2026-12-09T06:00:00-08:00',
    ...over,
  };
}

// A made-up NWS. A point answers with its gridpoint and a time zone (Los
// Angeles unless zoneOf says otherwise). A forecast is a week of hours from
// two hours before clock(); each hour's temperature is 30 plus its UTC hour,
// so a test can tell which hour was picked. That makes 00:00 to 02:59 UTC
// (4 to 7 PM in Los Angeles) 32 degrees F or colder: leaving then gets frost
// minutes, so a test there that isn't about frost sets its own temperatures.
// hour() changes any hour, and is
// given the forecast's address, so it can tell places apart.
export function fakeNws(
  opts: { clock?: () => Date; zoneOf?: (lat: number, lon: number) => string; hour?: (start: Date, url: URL) => Record<string, unknown>; alerts?: (url: URL) => Record<string, unknown>[] } = {},
): FetchLike {
  const clock = opts.clock ?? (() => NOW);
  return async (url) => {
    // Active alerts: none, unless alerts() gives some (each one's properties).
    if (ALERTS_PATH.test(url.pathname)) {
      return json({ type: 'FeatureCollection', features: (opts.alerts?.(url) ?? []).map((properties) => ({ type: 'Feature', geometry: null, properties })) });
    }
    const point = POINTS_PATH.exec(url.pathname);
    if (point) {
      const lat = Number(point[1]);
      const lon = Number(point[2]);
      return json({ properties: { forecastHourly: gridpointOf(lat, lon), timeZone: opts.zoneOf?.(lat, lon) ?? DEFAULT_TIME_ZONE } });
    }
    if (!/^\/gridpoints\/[A-Z]{3}\/\d+,\d+\/forecast\/hourly$/.test(url.pathname)) throw new Error(`unexpected NWS path ${url.pathname}`);
    const first = Math.floor(clock().getTime() / 3600_000) * 3600_000 - 2 * 3600_000;
    const periods = Array.from({ length: 7 * 24 }, (_, i) => {
      const start = new Date(first + i * 3600_000);
      return nwsPeriod(start, opts.hour?.(start, url) ?? {});
    });
    return json({ properties: { units: 'us', periods } });
  };
}

// Saves a made-up place straight into the database (no geocode call).
export function seedPlace(db: Db, name: string, lat: number, lon: number): number {
  const saved = placeStore(db).add({ name, address: `${name} Rd, Exampleville`, matchedAddress: `${name} Rd, Exampleville (test)`, lat, lon }, NOW);
  if (saved === 'full') throw new Error('places full');
  return saved.id;
}

export interface Harness {
  db: Db;
  usage: Usage;
  logs: string[];
  // Requests to TomTom, and to NWS.
  calls: URL[];
  nwsCalls: URL[];
  port: number;
  server: Server;
  req: (opts: ReqOpts) => Promise<Res>;
  close: () => Promise<void>;
}

export interface StartOptions {
  // A fake TomTom. 'real' uses the app's own default (Node's fetch), which
  // the test setup's tripwire stops before anything leaves the machine.
  fetch?: FetchLike | 'real';
  // A fake NWS; the default is fakeNws() on the harness clock.
  nws?: FetchLike | 'real';
  key?: string | undefined;
  userAgent?: string | undefined;
  limit?: number;
  timeoutMs?: number;
  publicDir?: string;
  // 'real' uses the app's own default clock (tests fake Date with vi instead).
  now?: 'real';
  // A clock the test moves; the default is fixed at NOW.
  clock?: () => Date;
  bufferMinutes?: number;
  geocode?: (address: string) => Promise<unknown>;
  route?: (...args: unknown[]) => Promise<unknown>;
  // Stands in for the NWS alerts call itself (past the health wrapper).
  nwsAlerts?: (...args: unknown[]) => Promise<unknown>;
  // Stands in for TomTom's incidents call (past the health wrapper).
  tomtomIncidents?: (...args: unknown[]) => Promise<unknown>;
}

export async function start(opts: StartOptions = {}): Promise<Harness> {
  const db = openDb(':memory:');
  const logs: string[] = [];
  const calls: URL[] = [];
  const inner = opts.fetch === 'real' ? undefined : (opts.fetch ?? fakeTomTom);
  const recording: FetchLike | undefined = inner
    ? (url, init) => {
        calls.push(new URL(url));
        return inner(url, init);
      }
    : undefined;
  const nwsCalls: URL[] = [];
  const nwsInner = opts.nws === 'real' ? undefined : (opts.nws ?? fakeNws({ clock: opts.clock }));
  const nwsRecording: FetchLike | undefined = nwsInner
    ? (url, init) => {
        nwsCalls.push(new URL(url));
        return nwsInner(url, init);
      }
    : undefined;
  const deps = appDeps({
    config: {
      tomtomKey: 'key' in opts ? opts.key : KEY,
      nwsUserAgent: 'userAgent' in opts ? opts.userAgent : 'pretrip-tests (nobody@example.invalid)',
      bufferMinutes: opts.bufferMinutes,
    },
    db,
    log: consoleLog((line) => logs.push(line)),
    now: opts.now === 'real' ? undefined : (opts.clock ?? (() => NOW)),
    fetch: recording,
    nwsFetch: nwsRecording,
    tomtomDailyLimit: opts.limit,
    timeoutMs: opts.timeoutMs,
    publicDir: opts.publicDir,
  });
  if (opts.geocode) deps.tomtom.geocode = opts.geocode as typeof deps.tomtom.geocode;
  if (opts.route) deps.tomtom.route = opts.route as typeof deps.tomtom.route;
  if (opts.nwsAlerts) deps.nws.alerts = opts.nwsAlerts as typeof deps.nws.alerts;
  if (opts.tomtomIncidents) deps.tomtom.incidents = opts.tomtomIncidents as typeof deps.tomtom.incidents;
  const app = createApp(deps);
  const server = await listen(app, 0);
  const port = portOf(server);
  const usage = deps.usage;
  return {
    db,
    usage,
    logs,
    calls,
    nwsCalls,
    port,
    server,
    req: (o) => send(port, o),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

export interface ReqOpts {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  json?: unknown;
}

export interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  body: any;
}

// node:http rather than fetch, so tests can send any Host, Origin or
// Sec-Fetch-Site header and any raw path, as a hostile page or tool could.
export function send(port: number, o: ReqOpts): Promise<Res> {
  const headers: Record<string, string> = { host: `127.0.0.1:${port}`, ...o.headers };
  let body = o.body;
  if (o.json !== undefined) {
    body = JSON.stringify(o.json);
    headers['content-type'] ??= 'application/json';
  }
  if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body: parsed });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

export function postPlace(h: Harness, name: string, address: string, headers: Record<string, string> = {}) {
  return h.req({ method: 'POST', path: '/api/places', json: { name, address }, headers });
}

export function rowCount(db: Db): number {
  return (db.prepare('SELECT count(*) AS n FROM places').get() as { n: number }).n;
}
