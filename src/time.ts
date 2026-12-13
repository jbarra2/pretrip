// Times in a place's own time zone. Nothing here reads the machine's time
// zone: every conversion names the zone it means.

export const DEFAULT_TIME_ZONE = 'America/Los_Angeles';

export interface WallTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
}

const partsFormat = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = partsFormat.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    partsFormat.set(tz, f);
  }
  return f;
}

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// The wall-clock time in the zone at that instant.
export function wallTime(instant: Date, tz: string): WallTime & { second: number } {
  const parts = formatterFor(tz).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

// Minutes the zone is ahead of UTC at that instant (-480 for PST).
export function offsetMinutes(instant: Date, tz: string): number {
  const p = wallTime(instant, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60000);
}

// The instant a wall-clock time happens in the zone.
// - A time skipped when clocks go forward (2:30 AM on the spring day) moves
//   forward by the gap, so 2:30 becomes 3:30.
// - A time that happens twice when clocks go back (1:30 AM on the fall day)
//   is the first one, which is the earlier deadline.
export function instantOf(w: WallTime, tz: string): Date {
  const wallAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  // Try both offsets around that time, earliest instant first.
  const candidates = [
    offsetMinutes(new Date(wallAsUtc - 24 * 3600_000), tz),
    offsetMinutes(new Date(wallAsUtc + 24 * 3600_000), tz),
  ]
    .map((off) => new Date(wallAsUtc - off * 60000))
    .sort((a, b) => a.getTime() - b.getTime());
  for (const c of candidates) {
    const back = wallTime(c, tz);
    if (back.year === w.year && back.month === w.month && back.day === w.day && back.hour === w.hour && back.minute === w.minute) return c;
  }
  // Skipped: the gap is the difference between the two offsets.
  const before = offsetMinutes(new Date(wallAsUtc - 24 * 3600_000), tz);
  return new Date(wallAsUtc - before * 60000);
}

// The next time the clock in the zone shows hh:mm, strictly after now.
export function nextAt(now: Date, hour: number, minute: number, tz: string): Date {
  const today = wallTime(now, tz);
  for (let addDays = 0; addDays < 3; addDays += 1) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + addDays));
    const at = instantOf({ year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour, minute }, tz);
    if (at.getTime() > now.getTime()) return at;
  }
  throw new Error('no next occurrence');
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

// 2026-12-09T08:30:00-08:00: the instant as the zone's wall time with its offset.
export function rfc3339(instant: Date, tz: string): string {
  const w = wallTime(instant, tz);
  const off = offsetMinutes(instant, tz);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// "7:42 AM", or "7:42 AM PST" with the zone named.
export function clock(instant: Date, tz: string, withZone = false): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', ...(withZone ? { timeZoneName: 'short' } : {}) }).format(instant);
}

// "Wed, Dec 9"
export function dayLabel(instant: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(instant);
}

// True when both instants fall on the same calendar day in the zone.
export function sameDay(a: Date, b: Date, tz: string): boolean {
  const x = wallTime(a, tz);
  const y = wallTime(b, tz);
  return x.year === y.year && x.month === y.month && x.day === y.day;
}
