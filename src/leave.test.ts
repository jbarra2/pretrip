import { describe, expect, test } from 'vitest';
import { leaveBy } from './leave.ts';

const at = (iso: string) => new Date(iso);
const base = {
  now: at('2026-12-09T14:00:00Z'), // 6:00 AM PST
  arriveBy: at('2026-12-09T16:30:00Z'), // 8:30 AM PST
  tomtomDeparture: at('2026-12-09T15:28:00Z'), // 7:28 AM PST
  tomtomArrival: at('2026-12-09T16:30:00Z'), // when asked
  bufferMinutes: 10,
  extraMinutes: 0,
};

describe('leaveBy', () => {
  test("TomTom's departure minus the buffer", () => {
    expect(leaveBy(base)).toEqual({ kind: 'leave-by', leaveBy: at('2026-12-09T15:18:00Z'), minutesFromNow: 78 });
  });

  test('extra time (frost) comes off as well', () => {
    expect(leaveBy({ ...base, extraMinutes: 10 })).toMatchObject({ leaveBy: at('2026-12-09T15:08:00Z') });
  });

  test('a buffer of 0 leaves at TomTom\'s departure', () => {
    expect(leaveBy({ ...base, bufferMinutes: 0 })).toMatchObject({ leaveBy: at('2026-12-09T15:28:00Z') });
  });

  test('seconds in TomTom\'s departure round down, never up', () => {
    expect(leaveBy({ ...base, tomtomDeparture: at('2026-12-09T15:28:59Z') })).toMatchObject({ leaveBy: at('2026-12-09T15:18:00Z') });
  });

  test('TomTom arriving after the time asked moves the leave-by time earlier by as much, so the whole buffer is kept', () => {
    // TomTom leaves 7:28 and arrives 8:33, 3 minutes after 8:30.
    expect(leaveBy({ ...base, tomtomArrival: at('2026-12-09T16:33:00Z') })).toMatchObject({ leaveBy: at('2026-12-09T15:15:00Z') });
    // 20 seconds after: 7:27:40 less the buffer is 7:17:40, shown as 7:17.
    expect(leaveBy({ ...base, tomtomArrival: at('2026-12-09T16:30:20Z') })).toMatchObject({ leaveBy: at('2026-12-09T15:17:00Z') });
  });

  test('TomTom arriving before the time asked changes nothing: the buffer only grows', () => {
    expect(leaveBy({ ...base, tomtomArrival: at('2026-12-09T16:27:00Z') })).toMatchObject({ leaveBy: at('2026-12-09T15:18:00Z') });
  });

  test('one minute before the leave-by time, it is still a leave-by time', () => {
    expect(leaveBy({ ...base, now: at('2026-12-09T15:17:00Z') })).toEqual({ kind: 'leave-by', leaveBy: at('2026-12-09T15:18:00Z'), minutesFromNow: 1 });
  });

  test('at the leave-by minute, it is leave now', () => {
    expect(leaveBy({ ...base, now: at('2026-12-09T15:18:00Z'), travelNowSeconds: 62 * 60 })).toEqual({
      kind: 'leave-now',
      arrival: at('2026-12-09T16:20:00Z'),
      lateMinutes: 0,
      spareMinutes: 10,
    });
  });

  test('past the leave-by time: how late, from a route leaving now', () => {
    // 7:40 AM, 62 minutes of driving: arrives 8:42, 12 minutes late.
    expect(leaveBy({ ...base, now: at('2026-12-09T15:40:00Z'), travelNowSeconds: 62 * 60 })).toEqual({
      kind: 'leave-now',
      arrival: at('2026-12-09T16:42:00Z'),
      lateMinutes: 12,
      spareMinutes: 0,
    });
  });

  test('frost time counts before driving off when leaving now', () => {
    expect(leaveBy({ ...base, now: at('2026-12-09T15:40:00Z'), travelNowSeconds: 62 * 60, extraMinutes: 10 })).toMatchObject({ lateMinutes: 22 });
  });

  test('minutes are rounded to the nearest: 59 seconds late is 1 minute late', () => {
    // 7:40 AM, 61 min 59 s of driving: arrives 8:41:59, against 8:30.
    expect(leaveBy({ ...base, now: at('2026-12-09T15:40:00Z'), travelNowSeconds: 61 * 60 + 59 })).toMatchObject({ lateMinutes: 12 });
    // From 7:18: 71 min 59 s arrives 8:29:59 (on time); 72 min 59 s arrives 8:30:59 (1 min late).
    expect(leaveBy({ ...base, now: at('2026-12-09T15:18:00Z'), travelNowSeconds: 71 * 60 + 59 })).toMatchObject({ lateMinutes: 0, spareMinutes: 0 });
    expect(leaveBy({ ...base, now: at('2026-12-09T15:18:00Z'), travelNowSeconds: 72 * 60 + 59 })).toMatchObject({ lateMinutes: 1, spareMinutes: 0 });
  });

  test('and never rounded up: 20 seconds late is on time, 40 seconds early is 1 minute to spare', () => {
    // From 7:18: 72 min 20 s arrives 8:30:20; 71 min 20 s arrives 8:29:20.
    expect(leaveBy({ ...base, now: at('2026-12-09T15:18:00Z'), travelNowSeconds: 72 * 60 + 20 })).toMatchObject({ lateMinutes: 0, spareMinutes: 0 });
    expect(leaveBy({ ...base, now: at('2026-12-09T15:18:00Z'), travelNowSeconds: 71 * 60 + 20 })).toMatchObject({ lateMinutes: 0, spareMinutes: 1 });
  });

  test('minutes from now round to the nearest: 1 min 40 s is 2 minutes', () => {
    expect(leaveBy({ ...base, now: at('2026-12-09T15:16:20Z') })).toMatchObject({ kind: 'leave-by', minutesFromNow: 2 });
  });

  test('past the leave-by time with no route leaving now: lateness unknown', () => {
    expect(leaveBy({ ...base, now: at('2026-12-09T15:40:00Z') })).toEqual({ kind: 'leave-now', arrival: undefined, lateMinutes: undefined, spareMinutes: undefined });
  });
});
