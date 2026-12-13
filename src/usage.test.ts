import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { openDb } from './db.ts';
import { nextReset, resetLabel, TOMTOM_DAILY_LIMIT, tomtomUsage, utcDay } from './usage.ts';

describe('the daily TomTom count', () => {
  test('the limit is 2,000, under the free 2,500', () => {
    expect(TOMTOM_DAILY_LIMIT).toBe(2000);
  });

  test('counts up to the limit, then refuses without counting', () => {
    const db = openDb(':memory:');
    const usage = tomtomUsage(db, 3);
    const now = new Date('2026-12-08T12:00:00Z');
    expect([usage.reserve(now), usage.reserve(now), usage.reserve(now)]).toEqual([true, true, true]);
    expect(usage.reserve(now)).toBe(false);
    expect(usage.reserve(now)).toBe(false);
    expect(usage.today(now)).toBe(3);
    db.close();
  });

  test('with no limit given, it allows 2,000 a day and refuses the 2,001st', () => {
    const db = openDb(':memory:');
    const usage = tomtomUsage(db);
    const now = new Date('2026-12-08T12:00:00Z');
    expect(usage.limit).toBe(2000);
    for (let i = 0; i < 2000; i += 1) expect(usage.reserve(now)).toBe(true);
    expect(usage.reserve(now)).toBe(false);
    expect(usage.today(now)).toBe(2000);
    db.close();
  });

  test('a limit of 0 refuses everything', () => {
    const db = openDb(':memory:');
    expect(tomtomUsage(db, 0).reserve(new Date())).toBe(false);
    db.close();
  });

  test('days are UTC days, whatever the machine or the place', () => {
    // 11:30 PM in Los Angeles on Dec 8 is already Dec 9 in UTC.
    expect(utcDay(new Date('2026-12-08T23:30:00-08:00'))).toBe('2026-12-09');
    const db = openDb(':memory:');
    const usage = tomtomUsage(db, 1);
    expect(usage.reserve(new Date('2026-12-08T23:59:59Z'))).toBe(true);
    expect(usage.reserve(new Date('2026-12-08T23:59:59Z'))).toBe(false);
    expect(usage.reserve(new Date('2026-12-09T00:00:00Z'))).toBe(true);
    expect(usage.today(new Date('2026-12-09T10:00:00Z'))).toBe(1);
    db.close();
  });

  test('the count starts again at the next UTC midnight, strictly after now', () => {
    expect(nextReset(new Date('2026-12-08T19:00:00Z')).toISOString()).toBe('2026-12-09T00:00:00.000Z');
    expect(nextReset(new Date('2026-12-08T23:59:59.999Z')).toISOString()).toBe('2026-12-09T00:00:00.000Z');
    // At midnight itself the new day has begun, so the next reset is a day on.
    expect(nextReset(new Date('2026-12-09T00:00:00Z')).toISOString()).toBe('2026-12-10T00:00:00.000Z');
    expect(nextReset(new Date('2026-12-31T12:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  test("the reset is told in the place's own time: today, or naming the day", () => {
    const LA = 'America/Los_Angeles';
    // 11:00 AM PST: the count starts again at 4:00 PM today.
    expect(resetLabel(new Date('2026-12-08T19:00:00Z'), LA)).toBe('4:00 PM');
    // 5:00 PM PST is already the next UTC day: the next reset is tomorrow at 4.
    expect(resetLabel(new Date('2026-12-09T01:00:00Z'), LA)).toBe('4:00 PM (Wed, Dec 9)');
    // In summer it's 5:00 PM PDT, and in Denver 5:00 PM MST.
    expect(resetLabel(new Date('2027-07-01T12:00:00Z'), LA)).toBe('5:00 PM');
    expect(resetLabel(new Date('2026-12-08T19:00:00Z'), 'America/Denver')).toBe('5:00 PM');
  });

  test('the reset can name its zone, for a time that belongs to no place or to a trip across two zones', () => {
    expect(resetLabel(new Date('2026-12-08T19:00:00Z'), 'America/Los_Angeles', true)).toBe('4:00 PM PST');
    expect(resetLabel(new Date('2026-12-09T01:00:00Z'), 'America/Los_Angeles', true)).toBe('4:00 PM PST (Wed, Dec 9)');
    expect(resetLabel(new Date('2026-12-08T19:00:00Z'), 'America/Denver', true)).toBe('5:00 PM MST');
  });

  test('the count survives a restart', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pretrip-usage-'));
    try {
      const file = path.join(dir, 'pretrip.db');
      const now = new Date('2026-12-08T12:00:00Z');
      const first = openDb(file);
      tomtomUsage(first, 2).reserve(now);
      tomtomUsage(first, 2).reserve(now);
      first.close();
      const second = openDb(file);
      expect(tomtomUsage(second, 2).reserve(now)).toBe(false);
      expect(tomtomUsage(second, 2).today(now)).toBe(2);
      second.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the database', () => {
  test('opening twice migrates once', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pretrip-db-'));
    try {
      const file = path.join(dir, 'nested', 'pretrip.db');
      openDb(file).close();
      const db = openDb(file);
      expect(db.pragma('user_version', { simple: true })).toBe(2);
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a database from a newer pretrip is refused, not changed', () => {
    const db = openDb(':memory:');
    db.pragma('user_version = 99');
    expect(() => openDbOn(db)).toThrow('newer version');
    db.close();
  });

  test('coordinates out of range are refused by the table itself', () => {
    const db = openDb(':memory:');
    const insert = db.prepare("INSERT INTO places (name, address, matched_address, lat, lon, created_at) VALUES ('A', 'a', 'a', ?, ?, 'now')");
    expect(() => insert.run(91, 0)).toThrow('CHECK constraint failed');
    expect(() => insert.run(-91, 0)).toThrow('CHECK constraint failed');
    expect(() => insert.run(0, 181)).toThrow('CHECK constraint failed');
    expect(() => insert.run(0, -181)).toThrow('CHECK constraint failed');
    expect(() => insert.run(90, -180)).not.toThrow();
    // STRICT: text that isn't a number is refused (text like '47' converts).
    expect(() => insert.run('north', 0)).toThrow();
    expect(() => insert.run(null, 0)).toThrow();
    db.close();
  });
});

// Re-runs the migrations on an open database.
import { migrate } from './db.ts';
function openDbOn(db: ReturnType<typeof openDb>) {
  migrate(db);
}
