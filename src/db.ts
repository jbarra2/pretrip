// The local SQLite database: saved places and the daily TomTom request count.
// It lives in data/ (git-ignored, refused by the hooks), or in memory for tests.

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type Db = Database.Database;

// Each entry moves the schema up one version. Never edit one that has shipped:
// add a new one.
const MIGRATIONS: readonly string[] = [
  `CREATE TABLE places (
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
   ) STRICT;`,
  // Where the weather service keeps each place's hourly forecast, the place's
  // time zone, and when they were looked up: all three or none.
  `ALTER TABLE places ADD COLUMN time_zone TEXT
     CHECK (time_zone IS NULL OR length(time_zone) BETWEEN 1 AND 64);
   ALTER TABLE places ADD COLUMN nws_hourly_url TEXT
     CHECK (nws_hourly_url IS NULL OR (length(nws_hourly_url) <= 100
       AND nws_hourly_url GLOB 'https://api.weather.gov/gridpoints/*/forecast/hourly'));
   ALTER TABLE places ADD COLUMN nws_checked_at TEXT
     CHECK ((nws_checked_at IS NULL) = (time_zone IS NULL) AND (nws_checked_at IS NULL) = (nws_hourly_url IS NULL));`,
];

export function migrate(db: Db): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > MIGRATIONS.length) throw new Error('The database is from a newer version of pretrip');
  for (let v = current; v < MIGRATIONS.length; v += 1) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v] as string);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}
