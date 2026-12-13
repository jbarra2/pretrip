// The daily TomTom request count. The free tier allows 2,500 requests a day;
// pretrip stops at 2,000. A request is counted before it is sent, so one that
// fails still counts, as it does at TomTom. Days are UTC days, so the count
// never depends on the machine's time zone.

import type { Db } from './db.ts';
import { clock, dayLabel, sameDay } from './time.ts';

export const TOMTOM_DAILY_LIMIT = 2000;

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

// When the count starts again: the next UTC midnight, strictly after now.
export function nextReset(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

// That moment in the zone's own time: "4:00 PM", or "4:00 PM (Wed, Dec 9)"
// when it isn't today there; with withZone, "4:00 PM PST".
export function resetLabel(now: Date, tz: string, withZone = false): string {
  const at = nextReset(now);
  const time = clock(at, tz, withZone);
  return sameDay(at, now, tz) ? time : `${time} (${dayLabel(at, tz)})`;
}

export interface Usage {
  // The most requests allowed in one UTC day.
  readonly limit: number;
  // Counts one request and returns true, or returns false at the limit
  // without counting.
  reserve(now: Date): boolean;
  today(now: Date): number;
}

export function tomtomUsage(db: Db, limit = TOMTOM_DAILY_LIMIT): Usage {
  // One statement, so the check and the count can't be split by another
  // request.
  const bump = db.prepare<{ day: string; limit: number }>(
    `INSERT INTO tomtom_usage (day, count) VALUES (@day, 1)
     ON CONFLICT (day) DO UPDATE SET count = count + 1 WHERE count < @limit`,
  );
  const read = db.prepare<[string], { count: number }>('SELECT count FROM tomtom_usage WHERE day = ?');
  return {
    limit,
    reserve(now) {
      if (limit <= 0) return false;
      return bump.run({ day: utcDay(now), limit }).changes === 1;
    },
    today(now) {
      return read.get(utcDay(now))?.count ?? 0;
    },
  };
}
