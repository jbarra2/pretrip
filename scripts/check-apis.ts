// Checks the outside APIs before anything is built on them: one TomTom route
// with an arrive-by time, one leaving now, one geocode, and the NWS point
// lookup and hourly forecast, all for a made-up sample trip. It prints only
// the fields the app will use.
//
//   npm run check:apis              print the check
//   npm run check:apis -- --save    also record each response in test/fixtures/recorded/
//
// npm run loads TOMTOM_API_KEY and NWS_USER_AGENT from .env. The key goes only
// to api.tomtom.com and the User-Agent only to api.weather.gov, and both are
// removed from every line the script prints and every response it records.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const TIME_ZONE = 'America/Los_Angeles';
export const TIMEOUT_MS = 5000;
const ARRIVE_BY_HOUR = 8;
const ARRIVE_BY_MINUTE = 30;
const ARRIVAL_TOLERANCE_MIN = 5;
const MAX_DETAIL_CHARS = 160;

// Made-up sample trip between two city centres. Never a saved place.
const START = { name: 'Olympia (sample)', lat: 47.0379, lon: -122.9007 };
const DESTINATION = { name: 'Seattle (sample)', lat: 47.6062, lon: -122.3321 };
const GEOCODE_QUERY = 'Olympia, WA';

const TOMTOM = 'https://api.tomtom.com';
const NWS = 'https://api.weather.gov';

export const USAGE = 'Usage: npm run check:apis [-- --save]\n  --save  also record each response in test/fixtures/recorded/';

type Env = Readonly<Record<string, string | undefined>>;
export type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

export interface Deps {
  env: Env;
  fetch: FetchLike;
  now: () => Date;
  print: (line: string) => void;
  timeoutMs?: number;
  save?: (fileName: string, text: string) => Promise<void>;
}

export interface Summary {
  passed: number;
  total: number;
}

// A failure whose message is safe to print (after redaction).
class CheckFailure extends Error {}

// ---------------------------------------------------------------------------
// Time

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function zonedParts(instant: Date, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

// Minutes the zone is ahead of UTC at that instant (-480 for PST).
function offsetMinutes(instant: Date, tz: string): number {
  const p = zonedParts(instant, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - instant.getTime()) / 60000);
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// Tomorrow at 8:30 in the zone, as an RFC 3339 time with that day's offset,
// e.g. 2026-12-08T08:30:00-08:00. Uses no local-machine time.
export function arriveByTomorrow(now: Date, tz = TIME_ZONE): string {
  const today = zonedParts(now, tz);
  const next = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  const [y, m, d] = [next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()];
  const wall = Date.UTC(y, m - 1, d, ARRIVE_BY_HOUR, ARRIVE_BY_MINUTE);
  let offset = offsetMinutes(new Date(wall), tz);
  offset = offsetMinutes(new Date(wall - offset * 60000), tz);
  return `${y}-${pad(m)}-${pad(d)}T${pad(ARRIVE_BY_HOUR)}:${pad(ARRIVE_BY_MINUTE)}:00${formatOffset(offset)}`;
}

function localLabel(instant: Date, tz = TIME_ZONE): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(instant);
}

function mins(seconds: number): string {
  return `${Math.round(seconds / 60)} min`;
}

// ---------------------------------------------------------------------------
// Output safety

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The key, the User-Agent and any email address in it, in each spelling they
// can take in a URL or in JSON: raw, encodeURIComponent, query-string form
// (space as +), and JSON-escaped.
function secretsFrom(env: Env): string[] {
  const found: string[] = [];
  const add = (s: string) =>
    found.push(s, encodeURIComponent(s), new URLSearchParams({ s }).toString().slice(2), JSON.stringify(s).slice(1, -1));
  const key = env.TOMTOM_API_KEY;
  const ua = env.NWS_USER_AGENT;
  if (key) add(key);
  if (ua) {
    add(ua);
    for (const match of ua.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*/g)) add(match[0]);
  }
  return [...new Set(found)].filter((s) => s.length >= 4);
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.replace(new RegExp(escapeRegExp(secret), 'gi'), '[redacted]');
  return out;
}

// Control characters (Unicode Cc: escape sequences, line breaks, C1) and every
// text direction mark (Unicode Bidi_Control), so API text can't rewrite the
// terminal or fake a line.
function stripControl(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');
}

// ---------------------------------------------------------------------------
// Reading responses

function unexpected(where: string, what: string): CheckFailure {
  return new CheckFailure(`unexpected response: ${where} is not ${what}`);
}

function obj(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw unexpected(where, 'an object');
  return value as Record<string, unknown>;
}

function list(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw unexpected(where, 'a non-empty list');
  return value;
}

function num(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw unexpected(where, 'a number');
  return value;
}

function optNum(value: unknown, where: string): number | undefined {
  return value === undefined ? undefined : num(value, where);
}

function str(value: unknown, where: string): string {
  if (typeof value !== 'string') throw unexpected(where, 'a string');
  return value;
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// A time is only accepted with its offset: without one, Date would read it in
// the machine's own time zone.
function dateTime(value: unknown, where: string): { text: string; at: Date } {
  if (typeof value !== 'string' || !DATE_TIME.test(value)) throw unexpected(where, 'a date-time with an offset');
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw unexpected(where, 'a date-time with an offset');
  return { text: value, at };
}

// ---------------------------------------------------------------------------
// HTTP

interface Ctx {
  fetch: FetchLike;
  timeoutMs: number;
  // Removes the key and the User-Agent. Must run before any text is cut short,
  // or part of a secret could survive.
  redact: (text: string) => string;
  save?: (fileName: string, text: string) => Promise<void>;
}

// Every character outside printable ASCII becomes a JSON \u escape, so a
// recording holds no invisible or direction-changing characters. JSON.parse
// reads it back to the same data.
function asciiOnly(json: string): string {
  return json.replace(/[^\n\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function networkMessage(err: unknown, timeoutMs: number): string {
  const e = err as { name?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } } | null;
  // AbortSignal.timeout rejects with a TimeoutError, both in fetch and in raceAbort.
  if (e?.name === 'TimeoutError') return `timed out after ${timeoutMs / 1000} s`;
  const cause = e?.cause?.code ?? e?.cause?.message;
  return `network error: ${String(e?.message ?? err)}${cause === undefined ? '' : ` (${String(cause)})`}`;
}

function errorDetail(text: string, redactText: (text: string) => string): string {
  let detail: unknown = text;
  try {
    const body = JSON.parse(text) as Record<string, any>;
    detail = body?.detailedError?.message ?? body?.errorText ?? body?.detail ?? body?.title ?? body?.error?.description ?? body?.message;
  } catch {
    // Not JSON: show the start of the text.
  }
  if (typeof detail !== 'string' || !detail.trim()) return '';
  // Redact first: collapsing whitespace could change how a secret is spelled.
  const flat = redactText(detail).replace(/\s+/g, ' ').trim();
  return `: ${flat.length > MAX_DETAIL_CHARS ? `${flat.slice(0, MAX_DETAIL_CHARS)}...` : flat}`;
}

// GET one JSON document. Refuses any origin but the expected one, refuses
// redirects, and gives up after the timeout, including on a stalled body.
async function getJson(ctx: Ctx, url: URL, origin: string, headers: Record<string, string>, saveAs: string): Promise<unknown> {
  if (url.origin !== origin) throw new CheckFailure(`refused to call ${url.origin}: only ${origin} is expected here`);
  const signal = AbortSignal.timeout(ctx.timeoutMs);
  let res: Response;
  let text: string;
  try {
    res = await raceAbort(ctx.fetch(url, { headers, redirect: 'error', signal }), signal);
    text = await raceAbort(res.text(), signal);
  } catch (err) {
    throw new CheckFailure(networkMessage(err, ctx.timeoutMs));
  }
  if (!res.ok) throw new CheckFailure(`HTTP ${res.status}${errorDetail(text, ctx.redact)}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new CheckFailure('the response was not JSON');
  }
  if (ctx.save) await ctx.save(saveAs, `${asciiOnly(ctx.redact(JSON.stringify(body, null, 2)))}\n`);
  return body;
}

// ---------------------------------------------------------------------------
// TomTom

const TOMTOM_HEADERS = { Accept: 'application/json' };

function routeUrl(key: string, arriveAt?: string): URL {
  const url = new URL(`/routing/1/calculateRoute/${START.lat},${START.lon}:${DESTINATION.lat},${DESTINATION.lon}/json`, TOMTOM);
  url.searchParams.set('key', key);
  url.searchParams.set('traffic', 'true');
  url.searchParams.set('travelMode', 'car');
  url.searchParams.set('routeType', 'fastest');
  if (arriveAt) url.searchParams.set('arriveAt', arriveAt);
  else url.searchParams.set('computeTravelTimeFor', 'all');
  return url;
}

function readRoute(body: unknown) {
  const route = obj(list(obj(body, 'the response').routes, 'routes')[0], 'routes[0]');
  const s = obj(route.summary, 'routes[0].summary');
  const w = 'routes[0].summary';
  let points = 0;
  list(route.legs, 'routes[0].legs').forEach((leg, i) => {
    points += list(obj(leg, `routes[0].legs[${i}]`).points, `routes[0].legs[${i}].points`).length;
  });
  return {
    lengthInMeters: num(s.lengthInMeters, `${w}.lengthInMeters`),
    travelTimeInSeconds: num(s.travelTimeInSeconds, `${w}.travelTimeInSeconds`),
    trafficDelayInSeconds: num(s.trafficDelayInSeconds, `${w}.trafficDelayInSeconds`),
    departure: dateTime(s.departureTime, `${w}.departureTime`),
    arrival: dateTime(s.arrivalTime, `${w}.arrivalTime`),
    noTraffic: optNum(s.noTrafficTravelTimeInSeconds, `${w}.noTrafficTravelTimeInSeconds`),
    historic: optNum(s.historicTrafficTravelTimeInSeconds, `${w}.historicTrafficTravelTimeInSeconds`),
    live: optNum(s.liveTrafficIncidentsTravelTimeInSeconds, `${w}.liveTrafficIncidentsTravelTimeInSeconds`),
    points,
  };
}

function routeLines(r: ReturnType<typeof readRoute>): string[] {
  const lines = [
    `departs  ${localLabel(r.departure.at)} (departureTime ${r.departure.text})`,
    `arrives  ${localLabel(r.arrival.at)} (arrivalTime ${r.arrival.text})`,
    `travel ${mins(r.travelTimeInSeconds)}, traffic delay ${mins(r.trafficDelayInSeconds)}, ${(r.lengthInMeters / 1000).toFixed(1)} km, ${r.points} route points`,
  ];
  if (r.noTraffic !== undefined && r.historic !== undefined && r.live !== undefined) {
    lines.push(`no traffic ${mins(r.noTraffic)}, historic ${mins(r.historic)}, live incidents ${mins(r.live)}`);
  }
  return lines;
}

function geocodeUrl(key: string): URL {
  const url = new URL(`/search/2/geocode/${encodeURIComponent(GEOCODE_QUERY)}.json`, TOMTOM);
  url.searchParams.set('key', key);
  url.searchParams.set('countrySet', 'US');
  url.searchParams.set('limit', '1');
  return url;
}

// ---------------------------------------------------------------------------
// NWS

// NWS answers a point with more than 4 decimals, or a trailing zero, with a
// redirect, which this script refuses.
export function nwsCoord(n: number): string {
  return String(Number(n.toFixed(4)));
}

function readPeriod(value: unknown, where: string) {
  const p = obj(value, where);
  const popField = p.probabilityOfPrecipitation;
  const pop = popField === undefined || popField === null ? null : obj(popField, `${where}.probabilityOfPrecipitation`).value;
  if (pop !== null && pop !== undefined) num(pop, `${where}.probabilityOfPrecipitation.value`);
  return {
    start: dateTime(p.startTime, `${where}.startTime`),
    temperature: num(p.temperature, `${where}.temperature`),
    temperatureUnit: str(p.temperatureUnit, `${where}.temperatureUnit`),
    pop: typeof pop === 'number' ? pop : null,
    windSpeed: str(p.windSpeed, `${where}.windSpeed`),
    windDirection: str(p.windDirection, `${where}.windDirection`),
    shortForecast: str(p.shortForecast, `${where}.shortForecast`),
  };
}

function periodLine(p: ReturnType<typeof readPeriod>): string {
  const rain = p.pop === null ? 'rain n/a' : `rain ${p.pop}%`;
  return `${localLabel(p.start.at)}: ${p.temperature} ${p.temperatureUnit}, ${rain}, wind ${p.windSpeed} ${p.windDirection}, ${p.shortForecast}`;
}

// ---------------------------------------------------------------------------
// The checks

export async function runChecks(deps: Deps): Promise<Summary> {
  const secrets = secretsFrom(deps.env);
  const out = (line: string) => deps.print(stripControl(redact(line, secrets)));
  const ctx: Ctx = {
    fetch: deps.fetch,
    timeoutMs: deps.timeoutMs ?? TIMEOUT_MS,
    redact: (text) => redact(text, secrets),
    save: deps.save,
  };
  const key = deps.env.TOMTOM_API_KEY;
  const ua = deps.env.NWS_USER_AGENT;
  const now = deps.now();
  const arriveAt = arriveByTomorrow(now);
  const requested = new Date(arriveAt);

  const needKey = (): string => {
    if (!key) throw new CheckFailure('TOMTOM_API_KEY is not set (add it to .env)');
    return key;
  };
  const nwsHeaders = (): Record<string, string> => {
    if (!ua) throw new CheckFailure('NWS_USER_AGENT is not set (add it to .env)');
    return { 'User-Agent': ua, Accept: 'application/geo+json' };
  };

  let tomtomArrival: Date | undefined;
  let hourlyUrl: URL | undefined;

  const checks: { name: string; run: () => Promise<string[]> }[] = [
    {
      name: 'TomTom route, arrive by',
      run: async () => {
        const body = await getJson(ctx, routeUrl(needKey(), arriveAt), TOMTOM, TOMTOM_HEADERS, 'tomtom-route-arrive-by.json');
        const route = readRoute(body);
        const offMs = Math.abs(route.arrival.at.getTime() - requested.getTime());
        if (offMs > ARRIVAL_TOLERANCE_MIN * 60000) {
          throw new CheckFailure(
            `arrivalTime ${route.arrival.text} is ${Math.round(offMs / 60000)} min from the requested ${arriveAt}, so arriveAt was not applied`,
          );
        }
        tomtomArrival = route.arrival.at;
        return [`requested arriveAt ${arriveAt}`, ...routeLines(route)];
      },
    },
    {
      name: 'TomTom route, leave now',
      run: async () => routeLines(readRoute(await getJson(ctx, routeUrl(needKey()), TOMTOM, TOMTOM_HEADERS, 'tomtom-route-leave-now.json'))),
    },
    {
      name: 'TomTom geocode',
      run: async () => {
        const body = await getJson(ctx, geocodeUrl(needKey()), TOMTOM, TOMTOM_HEADERS, 'tomtom-geocode.json');
        const top = obj(list(obj(body, 'the response').results, 'results')[0], 'results[0]');
        const position = obj(top.position, 'results[0].position');
        const lat = num(position.lat, 'results[0].position.lat');
        const lon = num(position.lon, 'results[0].position.lon');
        const address = str(obj(top.address, 'results[0].address').freeformAddress, 'results[0].address.freeformAddress');
        const type = str(top.type, 'results[0].type');
        const confidence = top.matchConfidence === undefined ? undefined : optNum(obj(top.matchConfidence, 'results[0].matchConfidence').score, 'results[0].matchConfidence.score');
        return [`"${GEOCODE_QUERY}": ${address} (${type}), ${lat.toFixed(3)}, ${lon.toFixed(3)}${confidence === undefined ? '' : `, confidence ${confidence}`}`];
      },
    },
    {
      name: 'NWS point lookup',
      run: async () => {
        const headers = nwsHeaders();
        const url = new URL(`/points/${nwsCoord(DESTINATION.lat)},${nwsCoord(DESTINATION.lon)}`, NWS);
        const props = obj(obj(await getJson(ctx, url, NWS, headers, 'nws-points.json'), 'the response').properties, 'properties');
        const forecastHourly = str(props.forecastHourly, 'properties.forecastHourly');
        let parsed: URL;
        try {
          parsed = new URL(forecastHourly);
        } catch {
          throw unexpected('properties.forecastHourly', 'a URL');
        }
        const gridId = str(props.gridId, 'properties.gridId');
        const gridX = num(props.gridX, 'properties.gridX');
        const gridY = num(props.gridY, 'properties.gridY');
        const timeZone = str(props.timeZone, 'properties.timeZone');
        hourlyUrl = parsed;
        return [`${DESTINATION.name}: grid ${gridId} ${gridX},${gridY}, time zone ${timeZone}`];
      },
    },
    {
      name: 'NWS hourly forecast',
      run: async () => {
        const headers = nwsHeaders();
        if (!hourlyUrl) throw new CheckFailure('skipped: needs the NWS point lookup, which failed');
        const props = obj(obj(await getJson(ctx, hourlyUrl, NWS, headers, 'nws-forecast-hourly.json'), 'the response').properties, 'properties');
        const periods = list(props.periods, 'properties.periods');
        const spans = periods.map((p, i) => {
          const o = obj(p, `properties.periods[${i}]`);
          return {
            index: i,
            start: dateTime(o.startTime, `properties.periods[${i}].startTime`).at.getTime(),
            end: dateTime(o.endTime, `properties.periods[${i}].endTime`).at.getTime(),
          };
        });
        const covering = (t: Date) => spans.find((s) => s.start <= t.getTime() && t.getTime() < s.end);
        const arrival = tomtomArrival ?? requested;
        const nowSpan = covering(now);
        if (!nowSpan) throw new CheckFailure('no hourly period covers the current time');
        const nowPeriod = readPeriod(periods[nowSpan.index], `properties.periods[${nowSpan.index}]`);
        const arrivalSpan = covering(arrival);
        if (!arrivalSpan) throw new CheckFailure('no hourly period covers the arrival time');
        const arrivalPeriod = readPeriod(periods[arrivalSpan.index], `properties.periods[${arrivalSpan.index}]`);
        const updated = props.updateTime === undefined ? 'unknown' : str(props.updateTime, 'properties.updateTime');
        return [
          `${periods.length} hourly periods, updated ${updated}`,
          `now      ${periodLine(nowPeriod)}`,
          `arrival  ${periodLine(arrivalPeriod)} (${tomtomArrival ? "the hour of TomTom's arrival" : 'the hour of the requested time'})`,
        ];
      },
    },
  ];

  out(`pretrip API check, ${localLabel(now)}`);
  out(`Sample trip: ${START.name} to ${DESTINATION.name}, arrive by ${localLabel(requested)}`);
  out('');
  let passed = 0;
  for (const check of checks) {
    const started = performance.now();
    try {
      const lines = await check.run();
      passed += 1;
      out(`OK      ${check.name} (${Math.round(performance.now() - started)} ms)`);
      for (const line of lines) out(`        ${line}`);
    } catch (err) {
      const message =
        err instanceof CheckFailure ? err.message : `unexpected error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
      out(`FAILED  ${check.name}: ${message}`);
    }
  }
  out('');
  out(`${passed} of ${checks.length} checks passed.`);
  return { passed, total: checks.length };
}

export function parseArgs(argv: readonly string[]): { save: boolean } | { usage: string } {
  if (argv.length === 0) return { save: false };
  if (argv.length === 1 && argv[0] === '--save') return { save: true };
  return { usage: USAGE };
}

// Node's own fetch, passing every option through (redirect and signal matter).
export const realFetch: FetchLike = (url, init) => fetch(url, init);

export const RECORDING_NOTE = 'Recording each response in test/fixtures/recorded/ (key and User-Agent removed).';

export function defaultRecordDir(): string {
  return path.join(import.meta.dirname, '..', 'test', 'fixtures', 'recorded');
}

// The command line: returns the exit code (0 all passed, 1 a check failed, 2
// bad arguments). Tests may pass their own fetch, clock and recording folder.
export async function main(
  argv: readonly string[],
  env: Env,
  io: { log: (line: string) => void; error: (line: string) => void } = { log: console.log, error: console.error },
  opts: { fetch?: FetchLike; now?: () => Date; recordDir?: string } = {},
): Promise<number> {
  const args = parseArgs(argv);
  if ('usage' in args) {
    io.error(args.usage);
    return 2;
  }
  const dir = opts.recordDir ?? defaultRecordDir();
  const save = args.save
    ? async (fileName: string, text: string) => {
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, fileName), text, 'utf8');
      }
    : undefined;
  if (save) io.log(RECORDING_NOTE);
  const { passed, total } = await runChecks({
    env,
    fetch: opts.fetch ?? realFetch,
    now: opts.now ?? (() => new Date()),
    print: io.log,
    save,
  });
  return passed === total ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
