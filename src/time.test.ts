import { describe, expect, test } from 'vitest';
import { clock, dayLabel, instantOf, isTimeZone, nextAt, offsetMinutes, rfc3339, sameDay } from './time.ts';

const LA = 'America/Los_Angeles';

// Runs fn with the machine set to each zone, and checks it returns the same.
function sameInEveryMachineZone<T>(fn: () => T): T {
  const saved = process.env.TZ;
  const results: string[] = [];
  let first: T | undefined;
  try {
    for (const tz of ['UTC', LA, 'Pacific/Auckland', 'Asia/Kolkata']) {
      process.env.TZ = tz;
      const r = fn();
      first ??= r;
      results.push(JSON.stringify(r));
    }
  } finally {
    process.env.TZ = saved;
  }
  expect(new Set(results).size).toBe(1);
  return first as T;
}

describe('instantOf', () => {
  test('an ordinary winter and summer morning', () => {
    expect(instantOf({ year: 2026, month: 12, day: 9, hour: 8, minute: 30 }, LA).toISOString()).toBe('2026-12-09T16:30:00.000Z');
    expect(instantOf({ year: 2027, month: 7, day: 1, hour: 8, minute: 30 }, LA).toISOString()).toBe('2027-07-01T15:30:00.000Z');
  });

  test('the spring-forward day: 2:30 AM does not exist and becomes 3:30 AM PDT', () => {
    const at = instantOf({ year: 2027, month: 3, day: 14, hour: 2, minute: 30 }, LA);
    expect(at.toISOString()).toBe('2027-03-14T10:30:00.000Z');
    expect(rfc3339(at, LA)).toBe('2027-03-14T03:30:00-07:00');
  });

  test('the spring-forward day: times either side of the gap', () => {
    expect(rfc3339(instantOf({ year: 2027, month: 3, day: 14, hour: 1, minute: 59 }, LA), LA)).toBe('2027-03-14T01:59:00-08:00');
    expect(rfc3339(instantOf({ year: 2027, month: 3, day: 14, hour: 3, minute: 0 }, LA), LA)).toBe('2027-03-14T03:00:00-07:00');
    expect(rfc3339(instantOf({ year: 2027, month: 3, day: 14, hour: 8, minute: 30 }, LA), LA)).toBe('2027-03-14T08:30:00-07:00');
  });

  test('the fall-back day: 1:30 AM happens twice, and the first (earlier) one is used', () => {
    const at = instantOf({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, LA);
    expect(at.toISOString()).toBe('2026-11-01T08:30:00.000Z');
    expect(rfc3339(at, LA)).toBe('2026-11-01T01:30:00-07:00');
    expect(rfc3339(instantOf({ year: 2026, month: 11, day: 1, hour: 8, minute: 30 }, LA), LA)).toBe('2026-11-01T08:30:00-08:00');
  });

  test('the day before a change, late in the evening', () => {
    expect(rfc3339(instantOf({ year: 2027, month: 3, day: 13, hour: 23, minute: 0 }, LA), LA)).toBe('2027-03-13T23:00:00-08:00');
    expect(rfc3339(instantOf({ year: 2026, month: 10, day: 31, hour: 23, minute: 30 }, LA), LA)).toBe('2026-10-31T23:30:00-07:00');
  });

  test('gives the same instant whatever the machine time zone', () => {
    sameInEveryMachineZone(() => instantOf({ year: 2027, month: 3, day: 14, hour: 2, minute: 30 }, LA).toISOString());
    sameInEveryMachineZone(() => instantOf({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, LA).toISOString());
  });
});

describe('nextAt', () => {
  test('later today when that time is still ahead', () => {
    const now = new Date('2026-12-08T15:00:00Z'); // 7:00 AM PST
    expect(rfc3339(nextAt(now, 8, 30, LA), LA)).toBe('2026-12-08T08:30:00-08:00');
  });

  test('tomorrow when that time has passed, or is right now', () => {
    expect(rfc3339(nextAt(new Date('2026-12-08T17:00:00Z'), 8, 30, LA), LA)).toBe('2026-12-09T08:30:00-08:00');
    expect(rfc3339(nextAt(new Date('2026-12-08T16:30:00Z'), 8, 30, LA), LA)).toBe('2026-12-09T08:30:00-08:00');
  });

  test("uses the place's date, not UTC's: 11 PM PST is already tomorrow in UTC", () => {
    const now = new Date('2026-12-09T07:00:00Z'); // Dec 8, 11:00 PM PST
    expect(rfc3339(nextAt(now, 23, 30, LA), LA)).toBe('2026-12-08T23:30:00-08:00');
    expect(rfc3339(nextAt(now, 8, 0, LA), LA)).toBe('2026-12-09T08:00:00-08:00');
  });

  test('across the spring-forward night', () => {
    const now = new Date('2027-03-14T07:00:00Z'); // Mar 13, 11:00 PM PST
    expect(rfc3339(nextAt(now, 8, 30, LA), LA)).toBe('2027-03-14T08:30:00-07:00');
    expect(rfc3339(nextAt(now, 2, 30, LA), LA)).toBe('2027-03-14T03:30:00-07:00');
  });

  test('across the fall-back night', () => {
    const now = new Date('2026-11-01T06:00:00Z'); // Oct 31, 11:00 PM PDT
    expect(rfc3339(nextAt(now, 8, 30, LA), LA)).toBe('2026-11-01T08:30:00-08:00');
  });

  test('the same whatever the machine time zone', () => {
    sameInEveryMachineZone(() => nextAt(new Date('2026-12-09T07:00:00Z'), 8, 0, LA).toISOString());
  });
});

describe('labels', () => {
  test("show the place's local time and day", () => {
    const at = new Date('2026-12-09T15:42:00Z');
    expect(sameInEveryMachineZone(() => clock(at, LA))).toBe('7:42 AM');
    expect(sameInEveryMachineZone(() => dayLabel(at, LA))).toBe('Wed, Dec 9');
  });

  test('a time can name its zone, for a trip between two zones', () => {
    const winter = new Date('2026-12-09T15:42:00Z');
    const summer = new Date('2027-07-01T15:42:00Z');
    expect(sameInEveryMachineZone(() => clock(winter, LA, true))).toBe('7:42 AM PST');
    expect(sameInEveryMachineZone(() => clock(summer, LA, true))).toBe('8:42 AM PDT');
    expect(clock(winter, 'America/Denver', true)).toBe('8:42 AM MST');
    expect(clock(winter, 'America/New_York', true)).toBe('10:42 AM EST');
    expect(clock(winter, 'America/Denver')).toBe('8:42 AM');
  });

  test('a zone ahead of UTC gets a plus sign', () => {
    expect(rfc3339(new Date('2026-12-08T19:00:00Z'), 'Pacific/Auckland')).toBe('2026-12-09T08:00:00+13:00');
    expect(rfc3339(new Date('2026-12-08T19:00:00Z'), 'Asia/Kolkata')).toBe('2026-12-09T00:30:00+05:30');
    expect(rfc3339(new Date('2026-12-08T19:00:00Z'), 'UTC')).toBe('2026-12-08T19:00:00+00:00');
  });

  test('offsets in winter and summer', () => {
    expect(offsetMinutes(new Date('2026-12-09T00:00:00Z'), LA)).toBe(-480);
    expect(offsetMinutes(new Date('2027-07-01T00:00:00Z'), LA)).toBe(-420);
  });

  test('sameDay compares calendar days in the zone', () => {
    expect(sameDay(new Date('2026-12-09T07:00:00Z'), new Date('2026-12-08T09:00:00Z'), LA)).toBe(true);
    expect(sameDay(new Date('2026-12-09T08:30:00Z'), new Date('2026-12-09T07:30:00Z'), LA)).toBe(false);
  });

  test('isTimeZone', () => {
    expect(isTimeZone(LA)).toBe(true);
    expect(isTimeZone('Not/AZone')).toBe(false);
  });
});
