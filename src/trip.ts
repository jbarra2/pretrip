// The trip check: GET /api/trip?from=<id>&to=<id>&arriveBy=HH:MM (optional).
//
// It asks TomTom for a route leaving now (trip time, traffic, arrival) and,
// with an arrive-by time, for a route arriving then (when to leave). Each
// route is kept for 3 minutes. It also gives the weather at the start when
// you leave, and at the destination when you arrive, from NWS, and what to
// wear or bring for it (frost adds minutes to clear the windshield, which
// move the leave-by time earlier or the arrival later). If a route or
// the weather can't be had, the answer still comes back, with that part
// empty and a plain note saying why.
//
// Each place's times are in its own time zone, which NWS gives. Until it is
// known, a place uses Pacific time, and a note says so.
//
// Places are named in the answer and the log; their addresses and
// coordinates never are.

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { ttlCache } from './cache.ts';
import { leaveBy, type LeaveBy } from './leave.ts';
import type { Log } from './log.ts';
import { hourAt, type NwsError } from './nws.ts';
import type { PlacePoint, PlaceStore } from './places.ts';
import { clock, DEFAULT_TIME_ZONE, dayLabel, nextAt, rfc3339, sameDay } from './time.ts';
import { isClosed, pickIncidents, routeBoxes, routeIndex } from './incidents.ts';
import { TomTomError, type Incident, type Route, type TomTom } from './tomtom.ts';
import { resetLabel } from './usage.ts';
import { mergeAlerts, type AlertsAtPlace } from './alerts.ts';
import type { AlertsResult, ForecastResult, PointResult, WeatherService } from './weather.ts';
import { frostMinutes, wearOrBring } from './wear.ts';

export const ROUTE_CACHE_MS = 3 * 60_000;
export const ROUTE_CACHE_MAX = 100;
// Incidents along a route, per box asked for, kept like routes.
export const INCIDENTS_CACHE_MS = 3 * 60_000;
export const INCIDENTS_CACHE_MAX = 200;

// What each of TomTom's incident kinds is called on the page.
const INCIDENT_KINDS: Record<number, string> = {
  1: 'Crash',
  2: 'Fog',
  3: 'Dangerous conditions',
  4: 'Rain',
  5: 'Ice',
  6: 'Traffic jam',
  7: 'Lane closed',
  8: 'Road closed',
  9: 'Roadworks',
  10: 'Wind',
  11: 'Flooding',
  14: 'Broken-down vehicle',
};

const METERS_PER_MILE = 1609.344;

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

type Got = { ok: true; route: Route; cached: boolean } | { ok: false; error: TomTomError };

async function attempt(get: Promise<{ value: Route; cached: boolean }>): Promise<Got> {
  try {
    const { value, cached } = await get;
    return { ok: true, route: value, cached };
  } catch (err) {
    if (err instanceof TomTomError) return { ok: false, error: err };
    throw err;
  }
}

const minutes = (seconds: number) => Math.round(seconds / 60);
const status = (g: Got): SourceStatus => (!g.ok ? 'unavailable' : g.cached ? 'cached' : 'ok');

// What the default zone is called in a note.
const DEFAULT_ZONE_NAME = 'Pacific time';

export function tripRouter(deps: {
  store: PlaceStore;
  tomtom: TomTom;
  weather: WeatherService;
  log: Log;
  now: () => Date;
  bufferMinutes: number;
  dailyLimit: number;
}): Router {
  const { store, tomtom, weather, log, now, bufferMinutes, dailyLimit } = deps;
  // Routes from TomTom, kept for 3 minutes, and the incidents in each box
  // asked for along a route, for as long.
  const cached = ttlCache<Route>(now, ROUTE_CACHE_MS, ROUTE_CACHE_MAX);
  const incidentsKept = ttlCache<Incident[]>(now, INCIDENTS_CACHE_MS, INCIDENTS_CACHE_MAX);
  const router = Router();

  // `tz` is the start's zone, for when the daily count starts again; across
  // two zones, that time names its zone like every other. `what` is what is
  // missing, and `those` what the daily limit stops.
  const note = (e: TomTomError, what: string, t: Date, tz: string, named: boolean, those = 'routes') => {
    if (e.reason === 'no-key') return 'Routes unavailable: TOMTOM_API_KEY is not set in .env.';
    if (e.reason === 'daily-limit')
      return `TomTom's daily limit for pretrip (${dailyLimit.toLocaleString('en-US')} ${dailyLimit === 1 ? 'request' : 'requests'}) is reached, so ${those} are unavailable. Try again after ${resetLabel(t, tz, named)}.`;
    return `${what} unavailable right now (TomTom: ${e.message}).`;
  };

  // The incidents along a route's line: every box asked for (each kept for 3
  // minutes), then only those along the route. One box failing fails them
  // all, so a list is never partial without saying so.
  type IncidentsGot = { ok: true; items: Incident[]; more: number; spent: boolean; checkedMeters: number | null } | { ok: false; error: TomTomError };
  async function incidentsAlong(route: Route): Promise<IncidentsGot | null> {
    if (route.line.length < 2) return null;
    const { boxes, coveredMeters, cut } = routeBoxes(route.line);
    try {
      const found = await Promise.all(
        boxes.map(async (b) => (await incidentsKept([b.minLat, b.minLon, b.maxLat, b.maxLon].map((n) => n.toFixed(5)).join(','), () => tomtom.incidents(b))).value),
      );
      const picked = pickIncidents(found.flat(), routeIndex(route.line));
      return { ok: true, ...picked, checkedMeters: cut || route.lineCut ? coveredMeters : null };
    } catch (err) {
      if (err instanceof TomTomError) return { ok: false, error: err };
      throw err;
    }
  }

  const weatherNote = (e: NwsError, name: string) => {
    if (e.reason === 'no-user-agent') return 'Weather unavailable: NWS_USER_AGENT is not set in .env.';
    if (e.reason === 'outside-coverage') return `No weather for ${name}: it's outside the area the National Weather Service covers.`;
    return `Weather at ${name} unavailable right now (NWS: ${e.message}).`;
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
    // Weather alerts need no point lookup: ask for them at once. They are
    // awaited below; until then they're marked handled, so an unexpected
    // failure while the zones are looked up can't stop the server as an
    // unhandled rejection (it still reaches the error handler when awaited).
    const fromAlerts = weather.alerts(from);
    const toAlerts = weather.alerts(to);
    for (const p of [fromAlerts, toAlerts]) p.catch(() => {});
    // Each place's NWS point gives its forecast and its time zone. The check
    // waits for both before asking TomTom, since the arrive-by time is in the
    // destination's zone. A point kept in the database answers at once.
    const fromPoint = weather.point(from);
    const toPoint = weather.point(to);
    const zoneOf = async (point: Promise<PointResult>) => {
      const p = await point;
      return p.ok ? p.point.timeZone : undefined;
    };
    const [fromKnown, toKnown] = await Promise.all([zoneOf(fromPoint), zoneOf(toPoint)]);
    const fromZone = fromKnown ?? DEFAULT_TIME_ZONE;
    const toZone = toKnown ?? DEFAULT_TIME_ZONE;
    // Across two zones, every time names its zone.
    const named = fromZone !== toZone;
    const at = (d: Date, tz: string) => ({ at: d.toISOString(), time: clock(d, tz, named), day: dayLabel(d, tz), today: sameDay(d, t, tz) });
    const moment = (d: Date, tz: string) => (sameDay(d, t, tz) ? clock(d, tz, named) : `${clock(d, tz, named)} (${dayLabel(d, tz)})`);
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
    const fromWeather = fromPoint.then((p) => weather.forecast(p));
    const toWeather = toPoint.then((p) => weather.forecast(p));
    // The incidents along the route leaving now, once its line is back,
    // alongside the weather.
    const alongRoute = leavingNow.then((g) => (g.ok ? incidentsAlong(g.route) : null));
    const [arr, cur, fromForecast, toForecast, fromAlertsResult, toAlertsResult, along] = await Promise.all([
      arriving,
      leavingNow,
      fromWeather,
      toWeather,
      fromAlerts,
      toAlerts,
      alongRoute,
    ]);

    const notes = new Set<string>();
    const fail = (g: Got | undefined, what: string, which: string) => {
      if (!g || g.ok) return;
      notes.add(note(g.error, what, t, fromZone, named));
      const reason = g.error.reason === 'failed' ? `TomTom ${g.error.message}` : g.error.reason === 'daily-limit' ? "TomTom's daily limit is reached" : g.error.message;
      log(`Trip "${from.name}" to "${to.name}": ${which} route failed (${reason})`);
    };
    fail(arr, 'Leave-by time', 'arrive-by');
    fail(cur, 'Traffic', 'leave-now');

    // Incidents along the route: null when there was no route line to check,
    // or TomTom couldn't say (a note then says why).
    let incidents: { items: { kind: string; description: string | null; from: string | null; to: string | null; delayMinutes: number | null; closed: boolean }[]; more: number } | null = null;
    if (along && !along.ok) {
      notes.add(note(along.error, 'Incidents', t, fromZone, named, 'incidents'));
      const reason = along.error.reason === 'failed' ? `TomTom ${along.error.message}` : along.error.reason === 'daily-limit' ? "TomTom's daily limit is reached" : along.error.message;
      log(`Trip "${from.name}" to "${to.name}": incidents failed (${reason})`);
    } else if (along) {
      incidents = {
        items: along.items.map((i) => ({
          kind: INCIDENT_KINDS[i.category] ?? 'Incident',
          description: i.description,
          from: i.from,
          to: i.to,
          delayMinutes: i.delaySeconds !== null && i.delaySeconds >= 60 ? Math.round(i.delaySeconds / 60) : null,
          closed: isClosed(i),
        })),
        more: along.more,
      };
      if (along.checkedMeters !== null) notes.add(`Incidents are checked along the first ${Math.round(along.checkedMeters / METERS_PER_MILE)} miles of the trip only.`);
      // More than pretrip judges in one check: some weren't judged, so never
      // say there are none.
      if (along.spent) {
        notes.add('TomTom gave more incidents than pretrip can check at once, so some may be missing.');
        log(`Trip "${from.name}" to "${to.name}": incidents only partly checked (too many to check at once)`);
        if (incidents.items.length === 0) incidents = null;
      }
    }

    // Frost: if it's freezing where you start when you leave, clearing the
    // windshield takes extra minutes before driving off. The temperature is
    // the start's forecast for that hour; with none, there's no frost time.
    const frostAt = (when: Date) => frostMinutes(fromForecast.ok ? hourAt(fromForecast.hours, when)?.temperatureF : undefined);
    // Leaving now, it's judged now.
    const frostNow = frostAt(t);

    let lb: LeaveBy | undefined;
    // The frost minutes in the plan: in the leave-by time, or in the arrival
    // when leaving now.
    let frost = frostNow;
    if (arr?.ok && arriveAt) {
      const plan = (extraMinutes: number) =>
        leaveBy({
          now: t,
          arriveBy: arriveAt,
          tomtomDeparture: arr.route.departure,
          tomtomArrival: arr.route.arrival,
          bufferMinutes,
          extraMinutes,
          travelNowSeconds: cur.ok ? cur.route.travelSeconds : undefined,
        });
      // Frost moves the leave-by time, which picks the hour frost is judged
      // at. So it is judged at the time you'd leave without it, and the
      // minutes then move that time earlier. No extra route is asked for.
      const without = plan(0);
      frost = frostAt(without.kind === 'leave-by' ? without.leaveBy : t);
      lb = frost > 0 ? plan(frost) : without;
    }
    const leave =
      lb === undefined
        ? null
        : lb.kind === 'leave-by'
          ? { kind: lb.kind, ...at(lb.leaveBy, fromZone), minutesFromNow: lb.minutesFromNow, travelMinutes: minutes((arr as Got & { ok: true }).route.travelSeconds), extraMinutes: frost }
          : { kind: lb.kind, arrival: lb.arrival ? at(lb.arrival, toZone) : null, lateMinutes: lb.lateMinutes ?? null, spareMinutes: lb.spareMinutes ?? null, extraMinutes: frost };

    // From now, not from when the route was fetched, so a cached route still
    // gives the right arrival. Clearing frost comes first. When the plan is to
    // leave now, leaving now counts the plan's frost minutes, so the two
    // arrivals agree even when frost was judged at a leave-by time that it
    // then pushed into the past.
    const nowFrost = lb?.kind === 'leave-now' ? frost : frostNow;
    const arrivalNow = cur.ok ? new Date(t.getTime() + nowFrost * 60_000 + cur.route.travelSeconds * 1000) : undefined;
    const nowTrip =
      cur.ok && arrivalNow
        ? {
            travelMinutes: minutes(cur.route.travelSeconds),
            trafficMinutes: cur.route.trafficSeconds === undefined ? null : minutes(cur.route.trafficSeconds),
            miles: Math.round((cur.route.lengthMeters / 1609.344) * 10) / 10,
            extraMinutes: nowFrost,
            arrival: at(arrivalNow, toZone),
          }
        : null;

    // The weather where you start, when you leave; and where you're going,
    // when you arrive: the arrival if you leave now and would be late, else
    // the arrive-by time (also when late with no route leaving now: the
    // nearest time known), else the arrival leaving now. With no time, now.
    const arrival = (lb?.kind === 'leave-now' ? lb.arrival : undefined) ?? arriveAt ?? arrivalNow;
    const conditions = (place: PlacePoint, zone: string, forecast: ForecastResult, when: Date, kind: string) => {
      if (!forecast.ok) {
        notes.add(weatherNote(forecast.error, place.name));
        const reason = forecast.error.reason === 'failed' ? `NWS ${forecast.error.message}` : forecast.error.message;
        log(`Trip "${from.name}" to "${to.name}": weather at "${place.name}" failed (${reason})`);
        return { weather: null, status: 'unavailable' as SourceStatus };
      }
      const hour = hourAt(forecast.hours, when);
      if (!hour) {
        notes.add(`No forecast for ${place.name} at ${moment(when, zone)}.`);
        return { weather: null, status: 'unavailable' as SourceStatus };
      }
      return {
        weather: { place: place.name, when: kind, ...at(when, zone), temperatureF: hour.temperatureF, rainChance: hour.rainChance, windMph: hour.windMph, summary: hour.summary },
        status: (forecast.cached ? 'cached' : 'ok') as SourceStatus,
      };
    };
    const start = conditions(from, fromZone, fromForecast, lb?.kind === 'leave-by' ? lb.leaveBy : t, lb?.kind === 'leave-by' ? 'leave' : 'now');
    const end = conditions(to, toZone, toForecast, arrival ?? t, arrival ? 'arrive' : 'now');

    // Weather alerts at both ends, as one list; null when neither end's could
    // be had. An alert's text is never logged.
    const alertEnds: [PlacePoint, string, AlertsResult, ForecastResult][] = [
      [from, fromZone, fromAlertsResult, fromForecast],
      [to, toZone, toAlertsResult, toForecast],
    ];
    const gotAlerts: AlertsAtPlace[] = [];
    for (const [place, zone, r, forecast] of alertEnds) {
      if (r.ok) {
        gotAlerts.push({ place: place.name, zone, alerts: r.alerts });
        continue;
      }
      // A missing NWS_USER_AGENT is already noted and logged for the weather.
      if (r.error.reason === 'no-user-agent') {
        notes.add(weatherNote(r.error, place.name));
        continue;
      }
      // NWS doesn't cover the place: the weather's note already says so.
      if (!forecast.ok && forecast.error.reason === 'outside-coverage') continue;
      // When the weather there failed the same way, one note says both, in
      // the weather note's place.
      const weatherFailed = `Weather at ${place.name} unavailable right now (NWS: ${r.error.message}).`;
      if (notes.has(weatherFailed)) {
        const kept = [...notes].map((n) => (n === weatherFailed ? `Weather and alerts at ${place.name} unavailable right now (NWS: ${r.error.message}).` : n));
        notes.clear();
        for (const n of kept) notes.add(n);
      } else {
        notes.add(`Weather alerts at ${place.name} unavailable right now (NWS: ${r.error.message}).`);
      }
      log(`Trip "${from.name}" to "${to.name}": alerts at "${place.name}" failed (NWS ${r.error.message})`);
    }
    const merged = gotAlerts.length > 0 ? mergeAlerts(gotAlerts, t) : null;
    const alerts =
      merged === null
        ? null
        : {
            items: merged.items.map((a) => ({
              event: a.event,
              severity: a.severity,
              places: a.places,
              from: a.onset !== null && a.onset.getTime() > t.getTime() ? at(a.onset, a.zone) : null,
              until: a.until !== null ? at(a.until, a.zone) : null,
            })),
            more: merged.more,
          };

    for (const [place, known] of [
      [from, fromKnown],
      [to, toKnown],
    ] as const) {
      if (known === undefined) notes.add(`${place.name}'s time zone isn't known yet, so its times are in ${DEFAULT_ZONE_NAME}.`);
    }

    res.json({
      from: { id: from.id, name: from.name },
      to: { id: to.id, name: to.name },
      timeZones: { from: fromZone, to: toZone },
      bufferMinutes,
      arriveBy: arriveAt ? at(arriveAt, toZone) : null,
      leave,
      now: nowTrip,
      weather: { start: start.weather, end: end.weather },
      alerts,
      wear: wearOrBring(start.weather, end.weather, frost),
      incidents,
      sources: { arriveByRoute: arr ? status(arr) : null, leaveNowRoute: status(cur), startWeather: start.status, endWeather: end.status },
      notes: [...notes],
    });
  });

  return router;
}
