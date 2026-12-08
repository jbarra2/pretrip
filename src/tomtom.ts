// TomTom calls. Every one goes through the daily counter first, and the key is
// sent only to api.tomtom.com. Failures carry a short reason that is safe to
// show and to log; nothing in them comes from the URL or the response text.

import { z } from 'zod';
import { clean } from './log.ts';
import { redactor } from './redact.ts';
import { getJson, UpstreamError, type FetchLike } from './upstream.ts';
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

export function tomtom(deps: TomTomDeps) {
  // Text from TomTom is shown on the page and saved, so the key is removed
  // from it first, in case a response ever quotes the request.
  const redact = redactor([deps.key]);
  // Every piece of text taken from a TomTom response goes through this.
  // If the text holds the key once every control and invisible character is
  // taken out (a key split by a tab or a zero-width space), that joined-up
  // text is what gets redacted and kept.
  const text = (s: string) => {
    const joined = s.replace(/[\p{Cc}\p{Cf}]/gu, '');
    const source = redact(joined) !== joined ? joined : s.replace(/\p{Cf}/gu, '');
    return clean(redact(source)).replace(/\s+/g, ' ').trim();
  };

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
  };
}

export type TomTom = ReturnType<typeof tomtom>;
