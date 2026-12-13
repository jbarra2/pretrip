// The database schema and its migrations, on made-up places.

import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';
import { migrate, openDb, type Db } from './db.ts';

// Version 1 exactly as it shipped, so the upgrade is tested on a database like
// the one already on disk.
const V1 = `CREATE TABLE places (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL COLLATE NOCASE UNIQUE,
     address TEXT NOT NULL,
     matched_address TEXT NOT NULL,
     lat REAL NOT NULL CHECK (lat BETWEEN -90 AND 90),
     lon REAL NOT NULL CHECK (lon BETWEEN -180 AND 180),
     created_at TEXT NOT NULL
   ) STRICT;
   CREATE TABLE tomtom_usage (
     day TEXT PRIMARY KEY,
     count INTEGER NOT NULL CHECK (count >= 0)
   ) STRICT;`;

function versionOneWithPlaces(): Db {
  const db = new Database(':memory:');
  db.exec(V1);
  db.pragma('user_version = 1');
  const add = db.prepare('INSERT INTO places (name, address, matched_address, lat, lon, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  add.run('Home', '1 Example Rd', '1 Example Rd, Exampleville', 47.1, -122.5, '2026-12-01T00:00:00.000Z');
  add.run('Work', '2 Sample Ave', '2 Sample Ave, Exampleville', 47.6, -122.3, '2026-12-02T00:00:00.000Z');
  db.prepare('INSERT INTO tomtom_usage (day, count) VALUES (?, ?)').run('2026-12-08', 7);
  return db;
}

const GOOD_URL = 'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly';

function setPoint(db: Db, values: { zone: unknown; url: unknown; at: unknown }) {
  return db.prepare('UPDATE places SET time_zone = ?, nws_hourly_url = ?, nws_checked_at = ? WHERE id = 1').run(values.zone, values.url, values.at);
}

describe('migration 2: where each place gets its forecast, and its time zone', () => {
  test('a version-1 database keeps every place and the request count, with no forecast point yet', () => {
    const db = versionOneWithPlaces();
    const before = db.prepare('SELECT * FROM places ORDER BY id').all();
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(2);
    const after = db.prepare('SELECT * FROM places ORDER BY id').all() as Record<string, unknown>[];
    expect(after).toEqual(before.map((row) => ({ ...(row as object), time_zone: null, nws_hourly_url: null, nws_checked_at: null })));
    expect(db.prepare('SELECT day, count FROM tomtom_usage').all()).toEqual([{ day: '2026-12-08', count: 7 }]);
    db.close();
  });

  test('a new database is at version 2, with the same schema as one upgraded from version 1', () => {
    const db = openDb(':memory:');
    expect(db.pragma('user_version', { simple: true })).toBe(2);
    const upgraded = versionOneWithPlaces();
    migrate(upgraded);
    const schema = (d: Db) => d.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all();
    expect(schema(db)).toEqual(schema(upgraded));
    db.close();
    upgraded.close();
  });

  test('an upgrade that fails part way leaves the database as it was', () => {
    const db = versionOneWithPlaces();
    // A column already there makes the migration's last step fail.
    db.exec('ALTER TABLE places ADD COLUMN nws_checked_at TEXT');
    expect(() => migrate(db)).toThrow('duplicate column');
    const columns = (db.prepare('PRAGMA table_info(places)').all() as { name: string }[]).map((c) => c.name);
    expect(columns).not.toContain('time_zone');
    expect(columns).not.toContain('nws_hourly_url');
    expect(db.pragma('user_version', { simple: true })).toBe(1);
    db.close();
  });

  test('a forecast point is all there or not at all', () => {
    const db = versionOneWithPlaces();
    migrate(db);
    expect(() => setPoint(db, { zone: 'America/Denver', url: GOOD_URL, at: '2026-12-08T19:00:00.000Z' })).not.toThrow();
    expect(() => setPoint(db, { zone: null, url: null, at: null })).not.toThrow();
    expect(() => setPoint(db, { zone: 'America/Denver', url: null, at: null })).toThrow('CHECK constraint failed');
    expect(() => setPoint(db, { zone: null, url: GOOD_URL, at: null })).toThrow('CHECK constraint failed');
    expect(() => setPoint(db, { zone: null, url: null, at: '2026-12-08T19:00:00.000Z' })).toThrow('CHECK constraint failed');
    expect(() => setPoint(db, { zone: 'America/Denver', url: GOOD_URL, at: null })).toThrow('CHECK constraint failed');
    db.close();
  });

  test('the table itself refuses a forecast address that is not an NWS hourly forecast', () => {
    const db = versionOneWithPlaces();
    migrate(db);
    const at = '2026-12-08T19:00:00.000Z';
    for (const url of [
      'https://evil.example/gridpoints/SEW/125,68/forecast/hourly',
      'http://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast',
      'https://api.weather.gov/points/47.1,-122.5',
      'HTTPS://API.WEATHER.GOV/gridpoints/SEW/125,68/forecast/hourly',
      `https://api.weather.gov/gridpoints/${'A'.repeat(100)}/1,1/forecast/hourly`,
    ]) {
      expect(() => setPoint(db, { zone: 'America/Denver', url, at }), url).toThrow('CHECK constraint failed');
    }
    db.close();
  });

  test('the table itself refuses an empty or overlong time zone name', () => {
    const db = versionOneWithPlaces();
    migrate(db);
    const at = '2026-12-08T19:00:00.000Z';
    expect(() => setPoint(db, { zone: '', url: GOOD_URL, at })).toThrow('CHECK constraint failed');
    expect(() => setPoint(db, { zone: 'A'.repeat(65), url: GOOD_URL, at })).toThrow('CHECK constraint failed');
    expect(() => setPoint(db, { zone: 'A'.repeat(64), url: GOOD_URL, at })).not.toThrow();
    db.close();
  });
});
