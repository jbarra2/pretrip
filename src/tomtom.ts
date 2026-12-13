// TomTom calls. Every one goes through the daily counter first, and the key is
// sent only to api.tomtom.com. Failures carry a short reason that is safe to
// show and to log; nothing in them comes from the URL or the response text.

import { z } from 'zod';
import { redactor, safeText } from './redact.ts';
import { getJson, UpstreamError, type FetchLike } from './upstream.ts';
import type { Box } from './incidents.ts';
import type { Usage } from './usage.ts';

export const TOMTOM_ORIGIN = 'https://api.tomtom.com';
const HEADERS = { Accept: 'application/json' };

export type TomTomReason = 'no-key' | 'daily-limit' | 'failed';

export class TomTomError extends Error {
  readonly reason: TomTomReason;
  constructor(reason: TomTomReason, detail?: string) {
    super(reason === 'no-key' ? 'TOMTOM_API_KEY is not set' : reason === 'daily-limit' ? 'daily limit reached' : (detail ?? 'failed'));
    this.name = 'TomTomError';
    this.reason = reason;
  }
}

export interface TomTomDeps {
  key: string | undefined;
  fetch: FetchLike;
  usage: Usage;
  now: () => Date;
  timeoutMs?: number;
}

const Lat = z.number().min(-90).max(90);
const Lon = z.number().min(-180).max(180);

const GeocodeResponse = z.object({
  results: z.array(
    z.object({
      position: z.object({ lat: Lat, lon: Lon }),
      address: z.object({ freeformAddress: z.string().max(300) }),
    }),
  ),
});

export interface Geocoded {
  lat: number;
  lon: number;
  matchedAddress: string;
}

export interface LatLon {
  lat: number;
  lon: number;
}

// TomTom's times carry their own offset: 2026-12-09T07:28:15-08:00.
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DateTime = z
  .string()
  .regex(RFC3339)
  .transform((s) => new Date(s))
  .refine((d) => !Number.isNaN(d.getTime()));
const WEEK_SECONDS = 7 * 24 * 3600;
const Seconds = z.number().int().min(0).max(WEEK_SECONDS);

// A route leaving now comes with its line, for the incidents along it: up to
// 8 MiB, enough for a cross-country trip. Only the first MAX_LINE_POINTS are
// kept (about 1,200 km), more than the incident boxes ever reach.
export const ROUTE_LINE_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_LINE_POINTS = 20_000;

const RoutePoint = z.object({ latitude: Lat, longitude: Lon });

const RouteResponse = z.object({
  routes: z
    .array(
      z.object({
        summary: z.object({
          lengthInMeters: z.number().min(0).max(10_000_000),
          travelTimeInSeconds: Seconds,
          departureTime: DateTime,
          arrivalTime: DateTime,
          noTrafficTravelTimeInSeconds: Seconds.optional(),
        }),
        legs: z
          .array(z.object({ points: z.array(RoutePoint).max(250_000).optional() }))
          .max(200)
          .optional(),
      }),
    )
    .min(1),
});

export interface Route {
  lengthMeters: number;
  travelSeconds: number;
  // Travel time minus the time with no traffic, when TomTom gives both.
  trafficSeconds: number | undefined;
  departure: Date;
  arrival: Date;
  // The route's line, for a route leaving now (empty for an arrive-by
  // route); lineCut when it was longer than MAX_LINE_POINTS.
  line: LatLon[];
  lineCut: boolean;
}

// Traffic incidents (TomTom's Traffic Incident Details): only the fields
// pretrip reads are asked for, and only those are kept.
export const INCIDENTS_MAX_BYTES = 4 * 1024 * 1024;
const INCIDENT_FIELDS = '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code},from,to,length,delay}}}';
// TomTom gives a position as [longitude, latitude].
const Position = z.tuple([Lon, Lat]);
const Words = z.string().max(300);

const IncidentsResponse = z.object({
  incidents: z
    .array(
      z.object({
        geometry: z.discriminatedUnion('type', [
          z.object({ type: z.literal('Point'), coordinates: Position }),
          z.object({ type: z.literal('LineString'), coordinates: z.array(Position).min(1).max(10_000) }),
        ]),
        properties: z.object({
          id: z.string().min(1).max(300),
          iconCategory: z.number().int().min(0).max(14),
          magnitudeOfDelay: z.number().int().min(0).max(4),
          events: z
            .array(z.object({ description: Words.optional(), code: z.number().int().optional() }))
            .max(20)
            .optional(),
          from: Words.nullable().optional(),
          to: Words.nullable().optional(),
          length: z.number().min(0).max(10_000_000).nullable().optional(),
          delay: z.number().min(0).max(WEEK_SECONDS).nullable().optional(),
        }),
      }),
    )
    .max(5000),
});

// One incident, as pretrip keeps it. Its words are TomTom's, cleaned.
export interface Incident {
  id: string;
  // TomTom's iconCategory: 1 crash, 6 jam, 7 lane closed, 8 road closed,
  // 9 roadworks, and so on.
  category: number;
  // magnitudeOfDelay: 0 unknown, 1 minor, 2 moderate, 3 major, 4 undefined
  // (closures).
  magnitude: number;
  description: string | null;
  from: string | null;
  to: string | null;
  delaySeconds: number | null;
  lengthMeters: number | null;
  shape: LatLon[];
}

// TomTom's arrival for an arrive-by route came back within a few seconds of
// the time asked in the API check. Further off than this, it wasn't honoured.
export const ARRIVE_AT_SLACK_MS = 5 * 60_000;

const coord = (p: LatLon) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;

export function tomtom(deps: TomTomDeps) {
  // Text from TomTom is shown on the page and saved, so the key is removed
  // from it first, in case a response ever quotes the request. Every piece of
  // text taken from a TomTom response goes through this.
  const text = safeText(redactor([deps.key]));

  async function call(url: URL, maxBytes: number): Promise<unknown> {
    if (!deps.key) throw new TomTomError('no-key');
    if (!deps.usage.reserve(deps.now())) throw new TomTomError('daily-limit');
    url.searchParams.set('key', deps.key);
    try {
      return await getJson(deps.fetch, url, { origin: TOMTOM_ORIGIN, headers: HEADERS, timeoutMs: deps.timeoutMs, maxBytes });
    } catch (err) {
      if (err instanceof UpstreamError) throw new TomTomError('failed', err.message);
      throw err;
    }
  }

  return {
    // The best match for an address in the US, or null when there is none.
    async geocode(address: string): Promise<Geocoded | null> {
      const url = new URL(`/search/2/geocode/${encodeURIComponent(address)}.json`, TOMTOM_ORIGIN);
      url.searchParams.set('countrySet', 'US');
      url.searchParams.set('limit', '1');
      const parsed = GeocodeResponse.safeParse(await call(url, 256 * 1024));
      if (!parsed.success) throw new TomTomError('failed', UpstreamError.describe('invalid'));
      const top = parsed.data.results[0];
      if (!top) return null;
      const matchedAddress = text(top.address.freeformAddress);
      if (!matchedAddress) throw new TomTomError('failed', UpstreamError.describe('invalid'));
      return { lat: top.position.lat, lon: top.position.lon, matchedAddress };
    },

    // A car route with traffic. With arriveAt, TomTom works out when to leave
    // to arrive then (arriveAt.text is that time in the destination's zone);
    // without it, the route leaves now and includes the no-traffic time.
    async route(from: LatLon, to: LatLon, arriveAt?: { instant: Date; text: string }): Promise<Route> {
      const url = new URL(`/routing/1/calculateRoute/${coord(from)}:${coord(to)}/json`, TOMTOM_ORIGIN);
      url.searchParams.set('traffic', 'true');
      url.searchParams.set('travelMode', 'car');
      url.searchParams.set('routeType', 'fastest');
      if (arriveAt) {
        url.searchParams.set('routeRepresentation', 'summaryOnly');
        url.searchParams.set('arriveAt', arriveAt.text);
      } else {
        // Leaving now, the line too, for the incidents along it.
        url.searchParams.set('routeRepresentation', 'polyline');
        url.searchParams.set('computeTravelTimeFor', 'all');
      }
      const parsed = RouteResponse.safeParse(await call(url, arriveAt ? 1024 * 1024 : ROUTE_LINE_MAX_BYTES));
      if (!parsed.success) throw new TomTomError('failed', UpstreamError.describe('invalid'));
      const s = (parsed.data.routes[0] as (typeof parsed.data.routes)[number]).summary;
      const invalid = () => new TomTomError('failed', UpstreamError.describe('invalid'));
      if (s.arrivalTime.getTime() < s.departureTime.getTime()) throw invalid();
      if (arriveAt && Math.abs(s.arrivalTime.getTime() - arriveAt.instant.getTime()) > ARRIVE_AT_SLACK_MS) throw invalid();
      const noTraffic = s.noTrafficTravelTimeInSeconds;
      const points = ((parsed.data.routes[0] as (typeof parsed.data.routes)[number]).legs ?? []).flatMap((leg) => leg.points ?? []);
      return {
        lengthMeters: s.lengthInMeters,
        travelSeconds: s.travelTimeInSeconds,
        trafficSeconds: noTraffic === undefined ? undefined : Math.max(0, s.travelTimeInSeconds - noTraffic),
        departure: s.departureTime,
        arrival: s.arrivalTime,
        line: points.slice(0, MAX_LINE_POINTS).map((p) => ({ lat: p.latitude, lon: p.longitude })),
        lineCut: points.length > MAX_LINE_POINTS,
      };
    },

    // The incidents in effect now inside a box. Each call is one request from
    // the daily count. Words come back cleaned (the key removed); an empty
    // one is null.
    async incidents(box: Box): Promise<Incident[]> {
      const url = new URL('/traffic/services/5/incidentDetails', TOMTOM_ORIGIN);
      url.searchParams.set('bbox', [box.minLon, box.minLat, box.maxLon, box.maxLat].map((n) => n.toFixed(5)).join(','));
      url.searchParams.set('fields', INCIDENT_FIELDS);
      url.searchParams.set('language', 'en-US');
      url.searchParams.set('timeValidityFilter', 'present');
      const parsed = IncidentsResponse.safeParse(await call(url, INCIDENTS_MAX_BYTES));
      if (!parsed.success) throw new TomTomError('failed', UpstreamError.describe('invalid'));
      const words = (s: string | null | undefined) => (s === null || s === undefined ? null : text(s) || null);
      return parsed.data.incidents.map(({ geometry, properties: p }) => ({
        id: p.id,
        category: p.iconCategory,
        magnitude: p.magnitudeOfDelay,
        description: words(p.events?.[0]?.description),
        from: words(p.from),
        to: words(p.to),
        delaySeconds: p.delay ?? null,
        lengthMeters: p.length ?? null,
        shape: geometry.type === 'Point' ? [{ lat: geometry.coordinates[1], lon: geometry.coordinates[0] }] : geometry.coordinates.map(([lon, lat]) => ({ lat, lon })),
      }));
    },
  };
}

export type TomTom = ReturnType<typeof tomtom>;
