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
