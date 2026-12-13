// Each outside source's last result, for GET /api/status: whether its last
// call answered, when, and if not, pretrip's own short reason ("timed out",
// "HTTP 503", "daily limit reached"). Kept in memory only.
//
// The reason is only ever the message of an error pretrip makes itself for
// that source (TomTomError, NwsError), and only when it is one of the known
// fixed wordings. Any other error keeps none of its text, since it might hold
// a URL, a key or an answer's words.

import { NwsError } from './nws.ts';
import { TomTomError } from './tomtom.ts';

export type SourceName = 'tomtom' | 'nws';

export type LastResult = { result: 'ok'; at: string } | { result: 'unavailable'; reason: string; at: string };

const OWN_ERROR: Record<SourceName, new (...args: never[]) => Error> = { tomtom: TomTomError, nws: NwsError };

// Every reason /api/status may give: the fixed wording of UpstreamError and of
// the two sources' own errors. A message that isn't one of these, even on
// pretrip's own error, is kept as "unexpected error", so a later change that
// puts other text in an error can't reach the status.
const KNOWN_REASON =
  /^(?:HTTP (?:\d{3}|error)|timed out|network error|response too large|response was not JSON|unexpected response|refused to call an unexpected address|daily limit reached|TOMTOM_API_KEY is not set|NWS_USER_AGENT is not set|outside the area NWS covers)$/;

export function sourceHealth(now: () => Date) {
  const last: Record<SourceName, LastResult | null> = { tomtom: null, nws: null };

  return {
    // The same call, with its outcome kept as the source's last result. The
    // value and any error still reach the caller unchanged.
    watch<A extends unknown[], R>(source: SourceName, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
      return async (...args: A) => {
        try {
          const value = await fn(...args);
          last[source] = { result: 'ok', at: now().toISOString() };
          return value;
        } catch (err) {
          const reason = err instanceof OWN_ERROR[source] && KNOWN_REASON.test(err.message) ? err.message : 'unexpected error';
          last[source] = { result: 'unavailable', reason, at: now().toISOString() };
          throw err;
        }
      };
    },
    last(source: SourceName): LastResult | null {
      const r = last[source];
      return r === null ? null : { ...r };
    },
  };
}

export type SourceHealth = ReturnType<typeof sourceHealth>;
