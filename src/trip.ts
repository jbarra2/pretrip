// The trip check: GET /api/trip?from=<id>&to=<id>&arriveBy=HH:MM (optional).
//
// It asks TomTom for a route leaving now (trip time, traffic, arrival) and,
// with an arrive-by time, for a route arriving then (when to leave). Each
// route is kept for 3 minutes. If a route can't be had, the answer still
// comes back, with that part empty and a plain note saying why.
//
// Places are named in the answer and the log; their addresses and
// coordinates never are.

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { leaveBy } from './leave.ts';
import type { Log } from './log.ts';
import type { PlacePoint, PlaceStore } from './places.ts';
import { clock, DEFAULT_TIME_ZONE, dayLabel, nextAt, rfc3339, sameDay } from './time.ts';
import { TomTomError, type Route, type TomTom } from './tomtom.ts';

export const ROUTE_CACHE_MS = 3 * 60_000;
export const ROUTE_CACHE_MAX = 100;

const PICK = "Pick where you start and where you're going.";
const ARRIVE_BY = 'Give the arrive-by time as HH:MM, from 00:00 to 23:59.';

const Id = z
  .string({ error: PICK })
  .regex(/^[1-9]\d{0,8}$/, 'Place IDs are whole numbers.')
  .transform(Number);

export const TripQuery = z.strictObject({
  from: Id,
  to: Id,
  arriveBy: z
    .string({ error: ARRIVE_BY })
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, ARRIVE_BY)
    .optional(),
});

export type SourceStatus = 'ok' | 'cached' | 'unavailable';

// Routes from TomTom, kept for a while. A route being fetched is shared by
// every check that asks for it meanwhile. A failure is not kept.
export function routeCache(now: () => Date, ttlMs = ROUTE_CACHE_MS, max = ROUTE_CACHE_MAX) {
  const entries = new Map<string, { at: number; route: Promise<Route> }>();
  return async function get(key: string, load: () => Promise<Route>): Promise<{ route: Route; cached: boolean }> {
    const t = now().getTime();
    const hit = entries.get(key);
    if (hit && t >= hit.at && t - hit.at < ttlMs) return { route: await hit.route, cached: true };
    entries.delete(key);
    const route = load();
    entries.set(key, { at: t, route });
    // Oldest first: a Map keeps the order entries were added in.
    while (entries.size > max) entries.delete(entries.keys().next().value as string);
    route.catch(() => {
      if (entries.get(key)?.route === route) entries.delete(key);
    });
    return { route: await route, cached: false };
  };
}

type Got = { ok: true; route: Route; cached: boolean } | { ok: false; error: TomTomError };

async function attempt(get: Promise<{ route: Route; cached: boolean }>): Promise<Got> {
  try {
    return { ok: true, ...(await get) };
  } catch (err) {
    if (err instanceof TomTomError) return { ok: false, error: err };
    throw err;
  }
}

const minutes = (seconds: number) => Math.round(seconds / 60);
const status = (g: Got): SourceStatus => (!g.ok ? 'unavailable' : g.cached ? 'cached' : 'ok');

// Every place uses the default zone for now; a place's own zone comes with
// the weather service's point lookup.
const zoneOf = (_p: PlacePoint) => DEFAULT_TIME_ZONE;

export function tripRouter(deps: { store: PlaceStore; tomtom: TomTom; log: Log; now: () => Date; bufferMinutes: number; dailyLimit: number }): Router {
  const { store, tomtom, log, now, bufferMinutes, dailyLimit } = deps;
  const cached = routeCache(now);
  const router = Router();

  const note = (e: TomTomError, what: string) => {
    if (e.reason === 'no-key') return 'Routes unavailable: TOMTOM_API_KEY is not set in .env.';
    if (e.reason === 'daily-limit')
      return `TomTom's daily limit for pretrip (${dailyLimit.toLocaleString('en-US')} ${dailyLimit === 1 ? 'request' : 'requests'}) is reached, so routes are unavailable. Try again tomorrow.`;
    return `${what} unavailable right now (TomTom: ${e.message}).`;
  };

  router.get('/', async (req: Request, res: Response) => {
    // A trip check spends TomTom requests. Only the page sends this header:
    // another site can't add it without the server's permission, which it
    // never gives.
    if (req.get('x-pretrip') !== '1') {
      res.status(403).json({ error: 'Trip checks must come from the pretrip page (send the X-Pretrip: 1 header).' });
      return;
    }
    const parsed = TripQuery.safeParse(req.query);
    if (!parsed.success) {
      const unknown = parsed.error.issues.some((i) => i.code === 'unrecognized_keys');
      res.status(400).json({ error: unknown ? 'Send only from, to and arriveBy.' : (parsed.error.issues[0]?.message ?? PICK) });
      return;
    }
    const q = parsed.data;
    if (q.from === q.to) {
      res.status(400).json({ error: 'Pick two different places.' });
      return;
    }
    const from = store.find(q.from);
    const to = store.find(q.to);
    if (!from || !to) {
      res.status(404).json({ error: 'There is no saved place with that ID.' });
      return;
    }

    const t = now();
    const fromZone = zoneOf(from);
    const toZone = zoneOf(to);
    const at = (d: Date, tz: string) => ({ at: d.toISOString(), time: clock(d, tz), day: dayLabel(d, tz), today: sameDay(d, t, tz) });
    const ends = `${from.lat},${from.lon}>${to.lat},${to.lon}`;

    let arriveAt: Date | undefined;
    if (q.arriveBy) {
      const [h, m] = q.arriveBy.split(':').map(Number) as [number, number];
      arriveAt = nextAt(t, h, m, toZone);
    }
    // The arrive-by route is asked first, so it gets the last request of the
    // day if only one is left.
    const arriving = arriveAt
      ? attempt(cached(`${ends}@${arriveAt.toISOString()}`, () => tomtom.route(from, to, { instant: arriveAt, text: rfc3339(arriveAt, toZone) })))
      : undefined;
    const leavingNow = attempt(cached(`${ends}@now`, () => tomtom.route(from, to)));
    const [arr, cur] = await Promise.all([arriving, leavingNow]);

    const notes = new Set<string>();
    const fail = (g: Got | undefined, what: string, which: string) => {
      if (!g || g.ok) return;
      notes.add(note(g.error, what));
      const reason = g.error.reason === 'failed' ? `TomTom ${g.error.message}` : g.error.reason === 'daily-limit' ? "TomTom's daily limit is reached" : g.error.message;
      log(`Trip "${from.name}" to "${to.name}": ${which} route failed (${reason})`);
    };
    fail(arr, 'Leave-by time', 'arrive-by');
    fail(cur, 'Traffic', 'leave-now');

    let leave = null;
    if (arr?.ok && arriveAt) {
      const lb = leaveBy({
        now: t,
        arriveBy: arriveAt,
        tomtomDeparture: arr.route.departure,
        tomtomArrival: arr.route.arrival,
        bufferMinutes,
        extraMinutes: 0,
        travelNowSeconds: cur.ok ? cur.route.travelSeconds : undefined,
      });
      leave =
        lb.kind === 'leave-by'
          ? { kind: lb.kind, ...at(lb.leaveBy, fromZone), minutesFromNow: lb.minutesFromNow, travelMinutes: minutes(arr.route.travelSeconds) }
          : { kind: lb.kind, arrival: lb.arrival ? at(lb.arrival, toZone) : null, lateMinutes: lb.lateMinutes ?? null, spareMinutes: lb.spareMinutes ?? null };
    }

    const nowTrip = cur.ok
      ? {
          travelMinutes: minutes(cur.route.travelSeconds),
          trafficMinutes: cur.route.trafficSeconds === undefined ? null : minutes(cur.route.trafficSeconds),
          miles: Math.round((cur.route.lengthMeters / 1609.344) * 10) / 10,
          // From now, not from when the route was fetched, so a cached route
          // still gives the right arrival.
          arrival: at(new Date(t.getTime() + cur.route.travelSeconds * 1000), toZone),
        }
      : null;

    res.json({
      from: { id: from.id, name: from.name },
      to: { id: to.id, name: to.name },
      timeZone: toZone,
      bufferMinutes,
      arriveBy: arriveAt ? at(arriveAt, toZone) : null,
      leave,
      now: nowTrip,
      sources: { arriveByRoute: arr ? status(arr) : null, leaveNowRoute: status(cur) },
      notes: [...notes],
    });
  });

  return router;
}
