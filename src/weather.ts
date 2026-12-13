// Weather for a trip's two ends, from NWS.
//
// - Each place's NWS point (its forecast address and time zone) is kept in
//   the database and looked up again after 7 days. If that lookup fails, the
//   point already kept is still used.
// - Each forecast is kept for 45 minutes. Places that share one forecast
//   fetch it once.
// - A failure is never kept.

import { ttlCache } from './cache.ts';
import { isHourlyUrl, isUsTimeZone, NwsError, type Hour, type Nws, type NwsPoint } from './nws.ts';
import type { PlacePoint, PlaceStore } from './places.ts';

export const POINT_FRESH_MS = 7 * 24 * 3600_000;
export const FORECAST_CACHE_MS = 45 * 60_000;
export const FORECAST_CACHE_MAX = 100;

export type PointResult = { ok: true; point: NwsPoint } | { ok: false; error: NwsError };
export type ForecastResult = { ok: true; hours: Hour[]; cached: boolean } | { ok: false; error: NwsError };

// The point kept for a place, if it is whole and still looks right.
function kept(place: PlacePoint): (NwsPoint & { checkedAt: number }) | undefined {
  const { hourlyUrl, timeZone, pointCheckedAt } = place;
  if (hourlyUrl === null || timeZone === null || pointCheckedAt === null) return undefined;
  if (!isHourlyUrl(hourlyUrl) || !isUsTimeZone(timeZone)) return undefined;
  return { hourlyUrl, timeZone, checkedAt: Date.parse(pointCheckedAt) };
}

export function weatherService(deps: { nws: Nws; store: PlaceStore; now: () => Date }) {
  const forecasts = ttlCache<Hour[]>(deps.now, FORECAST_CACHE_MS, FORECAST_CACHE_MAX);

  return {
    async point(place: PlacePoint): Promise<PointResult> {
      const old = kept(place);
      if (old) {
        // A clock that went back, or a time that can't be read, makes the
        // kept point's age unknown: look again.
        const t = deps.now().getTime();
        if (t >= old.checkedAt && t - old.checkedAt < POINT_FRESH_MS) return { ok: true, point: { hourlyUrl: old.hourlyUrl, timeZone: old.timeZone } };
      }
      try {
        const fresh = await deps.nws.point(place.lat, place.lon);
        deps.store.savePoint(place, fresh, deps.now());
        return { ok: true, point: fresh };
      } catch (err) {
        if (!(err instanceof NwsError)) throw err;
        if (old) return { ok: true, point: { hourlyUrl: old.hourlyUrl, timeZone: old.timeZone } };
        return { ok: false, error: err };
      }
    },

    async forecast(p: PointResult): Promise<ForecastResult> {
      if (!p.ok) return p;
      const url = p.point.hourlyUrl;
      try {
        const { value, cached } = await forecasts(url, () => deps.nws.hourly(url));
        return { ok: true, hours: value, cached };
      } catch (err) {
        if (!(err instanceof NwsError)) throw err;
        return { ok: false, error: err };
      }
    },
  };
}

export type WeatherService = ReturnType<typeof weatherService>;
