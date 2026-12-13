// The National Weather Service (api.weather.gov): where a place's hourly
// forecast lives, the place's time zone, and the forecast itself.
//
// - No key, but every request carries the User-Agent from .env (an app name
//   and a contact). It goes only to api.weather.gov.
// - The point lookup names the forecast's address. pretrip fetches it only if
//   it is an NWS gridpoint hourly forecast, written the one standard way.
// - A failure carries a short fixed reason, never NWS's own text, a URL (they
//   hold coordinates) or the User-Agent.

import { z } from 'zod';
import { redactor, safeText } from './redact.ts';
import { isTimeZone } from './time.ts';
import { getJson, UpstreamError, type FetchLike } from './upstream.ts';

export const NWS_ORIGIN = 'https://api.weather.gov';
export const POINT_MAX_BYTES = 64 * 1024;
export const HOURLY_MAX_BYTES = 2 * 1024 * 1024;

export type NwsReason = 'no-user-agent' | 'outside-coverage' | 'failed';

export class NwsError extends Error {
  readonly reason: NwsReason;
  constructor(reason: NwsReason, detail?: string) {
    super(reason === 'no-user-agent' ? 'NWS_USER_AGENT is not set' : reason === 'outside-coverage' ? 'outside the area NWS covers' : (detail ?? 'failed'));
    this.name = 'NwsError';
    this.reason = reason;
  }
}

const invalid = () => new NwsError('failed', UpstreamError.describe('invalid'));

// A place is sent to NWS to 2 decimals, about 1 km: NWS forecasts in 2.5 km
// squares, so that is enough, and the request (which carries the contact in
// the User-Agent) tells NWS only the neighbourhood. No trailing zero: NWS
// answers one with a redirect, which pretrip refuses.
export function nwsCoord(n: number): string {
  return String(Number(n.toFixed(2)));
}

const HOURLY_PATH = /^\/gridpoints\/[A-Z]{3}\/\d{1,4},\d{1,4}\/forecast\/hourly$/;

// True only for an address like https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly,
// exactly as written: no port, user, query or fragment, and no spelling that a
// URL parser would change.
export function isHourlyUrl(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  return url.href === text && url.origin === NWS_ORIGIN && url.username === '' && url.password === '' && url.search === '' && url.hash === '' && HOURLY_PATH.test(url.pathname);
}

// A US zone name as NWS gives it (America/Denver, America/Indiana/Indianapolis,
// Pacific/Honolulu): NWS covers the US and its territories, and nothing else.
const ZONE_NAME = /^(?:America|Pacific)(?:\/[A-Za-z0-9_+-]+){1,2}$/;

// True only for a real zone with a US name. Used for NWS's answer and again
// for a zone kept in the database.
export function isUsTimeZone(tz: string): boolean {
  return ZONE_NAME.test(tz) && isTimeZone(tz);
}

const PointResponse = z.object({
  properties: z.object({
    forecastHourly: z.string().refine(isHourlyUrl),
    timeZone: z.string().refine(isUsTimeZone),
  }),
});

const DateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/)
  .transform((s) => new Date(s))
  .refine((d) => !Number.isNaN(d.getTime()));

const WIND = /^(\d{1,3})(?: to (\d{1,3}))? mph$/;

const Period = z.object({
  startTime: DateTime,
  endTime: DateTime,
  temperature: z.number(),
  temperatureUnit: z.enum(['F', 'C']),
  probabilityOfPrecipitation: z.object({ value: z.number().min(0).max(100).nullable() }).nullable().optional(),
  windSpeed: z.string().regex(WIND),
  shortForecast: z.string().max(200),
});

const HourlyResponse = z.object({
  properties: z.object({ periods: z.array(Period).min(1).max(400) }),
});

export interface NwsPoint {
  hourlyUrl: string;
  timeZone: string;
}

// One hour of the forecast.
export interface Hour {
  start: Date;
  end: Date;
  temperatureF: number;
  // Percent, or null when NWS gives none.
  rainChance: number | null;
  // The top of any range ("15 to 30 mph" is 30).
  windMph: number;
  summary: string;
}

export interface NwsDeps {
  userAgent: string | undefined;
  fetch: FetchLike;
  timeoutMs?: number;
}

export function nws(deps: NwsDeps) {
  // In case an answer ever quotes the request, the User-Agent (and the email
  // inside it) is removed from any text kept.
  const text = safeText(redactor([deps.userAgent]));

  async function call(url: URL, maxBytes: number, missingMeans: NwsReason): Promise<unknown> {
    if (!deps.userAgent) throw new NwsError('no-user-agent');
    try {
      return await getJson(deps.fetch, url, {
        origin: NWS_ORIGIN,
        headers: { 'User-Agent': deps.userAgent, Accept: 'application/geo+json' },
        timeoutMs: deps.timeoutMs,
        maxBytes,
      });
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      if (err.kind === 'http' && err.status === 404 && missingMeans === 'outside-coverage') throw new NwsError('outside-coverage');
      throw new NwsError('failed', err.message);
    }
  }

  return {
    // Where the point's hourly forecast lives, and its time zone. NWS answers
    // 404 for a point it doesn't cover.
    async point(lat: number, lon: number): Promise<NwsPoint> {
      const url = new URL(`/points/${nwsCoord(lat)},${nwsCoord(lon)}`, NWS_ORIGIN);
      const parsed = PointResponse.safeParse(await call(url, POINT_MAX_BYTES, 'outside-coverage'));
      if (!parsed.success) throw invalid();
      return { hourlyUrl: parsed.data.properties.forecastHourly, timeZone: parsed.data.properties.timeZone };
    },

    // Every hour of the forecast at that address.
    async hourly(hourlyUrl: string): Promise<Hour[]> {
      if (!isHourlyUrl(hourlyUrl)) throw invalid();
      const parsed = HourlyResponse.safeParse(await call(new URL(hourlyUrl), HOURLY_MAX_BYTES, 'failed'));
      if (!parsed.success) throw invalid();
      const hours: Hour[] = [];
      for (const p of parsed.data.properties.periods) {
        if (p.endTime.getTime() <= p.startTime.getTime()) throw invalid();
        const temperatureF = Math.round(p.temperatureUnit === 'C' ? (p.temperature * 9) / 5 + 32 : p.temperature);
        if (temperatureF < -100 || temperatureF > 150) throw invalid();
        const wind = WIND.exec(p.windSpeed) as RegExpExecArray;
        hours.push({
          start: p.startTime,
          end: p.endTime,
          temperatureF,
          rainChance: p.probabilityOfPrecipitation?.value ?? null,
          windMph: Math.max(Number(wind[1]), Number(wind[2] ?? 0)),
          summary: text(p.shortForecast),
        });
      }
      return hours;
    },
  };
}

export type Nws = ReturnType<typeof nws>;

// The hour that holds the moment: start <= t < end.
export function hourAt(hours: readonly Hour[], t: Date): Hour | undefined {
  return hours.find((h) => h.start.getTime() <= t.getTime() && t.getTime() < h.end.getTime());
}
