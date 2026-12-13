// Saved places: add (geocoded once, when saved), list and delete.
// The address and coordinates never go into a log line: logs name the place.

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import type { Log } from './log.ts';
import { DEFAULT_TIME_ZONE } from './time.ts';
import { TomTomError, type TomTom } from './tomtom.ts';
import { resetLabel } from './usage.ts';

export const MAX_PLACES = 50;
export const NAME_MAX = 40;
export const ADDRESS_MAX = 200;

// Letters (any language), digits, spaces and a little punctuation. Nothing
// that is markup, a control character or a direction mark.
const NAME_CHARS = /^[\p{L}\p{M}\p{N} '&().,-]+$/u;
const ADDRESS_CHARS = /^[\p{L}\p{M}\p{N} '&().,#/-]+$/u;

const squash = (s: string) => s.trim().replace(/ {2,}/g, ' ');

export const NewPlace = z.strictObject({
  name: z
    .string()
    .transform(squash)
    .pipe(z.string().min(1, 'Give the place a name.').max(NAME_MAX, `Keep the name to ${NAME_MAX} characters.`).regex(NAME_CHARS, 'Use letters, numbers, spaces and simple punctuation in the name.')),
  address: z
    .string()
    .transform(squash)
    .pipe(
      z
        .string()
        .min(3, 'Enter an address.')
        .max(ADDRESS_MAX, `Keep the address to ${ADDRESS_MAX} characters.`)
        .regex(ADDRESS_CHARS, 'Use letters, numbers, spaces and simple punctuation (, . # / -) in the address.'),
    ),
});

// A place ID as it appears in a URL: a whole number from 1, at most 9 digits.
export const PlaceId = z
  .string()
  .regex(/^[1-9]\d{0,8}$/, 'Place IDs are whole numbers.')
  .transform(Number);

export interface PlaceView {
  id: number;
  name: string;
  address: string;
  matchedAddress: string;
}

export interface PlacePoint {
  id: number;
  name: string;
  lat: number;
  lon: number;
  // From the weather service, once looked up: the place's time zone, where
  // its hourly forecast lives, and when that was looked up (all three, or
  // none).
  timeZone: string | null;
  hourlyUrl: string | null;
  pointCheckedAt: string | null;
}

interface PlaceRow {
  id: number;
  name: string;
  address: string;
  matched_address: string;
}

const view = (r: PlaceRow): PlaceView => ({ id: r.id, name: r.name, address: r.address, matchedAddress: r.matched_address });

export function placeStore(db: Db) {
  const all = db.prepare<[], PlaceRow>('SELECT id, name, address, matched_address FROM places ORDER BY name COLLATE NOCASE, id');
  const count = db.prepare<[], { n: number }>('SELECT count(*) AS n FROM places');
  const named = db.prepare<[string], { id: number }>('SELECT id FROM places WHERE name = ?');
  // One statement, so two saves at once can't both pass the cap.
  const insert = db.prepare<{ name: string; address: string; matched: string; lat: number; lon: number; at: string; max: number }>(
    `INSERT INTO places (name, address, matched_address, lat, lon, created_at)
     SELECT @name, @address, @matched, @lat, @lon, @at
     WHERE (SELECT count(*) FROM places) < @max`,
  );
  const byRowid = db.prepare<[number | bigint], PlaceRow>('SELECT id, name, address, matched_address FROM places WHERE rowid = ?');
  const remove = db.prepare<[number], { name: string }>('DELETE FROM places WHERE id = ? RETURNING name');
  const located = db.prepare<[number], PlacePoint>(
    'SELECT id, name, lat, lon, time_zone AS timeZone, nws_hourly_url AS hourlyUrl, nws_checked_at AS pointCheckedAt FROM places WHERE id = ?',
  );
  const point = db.prepare<{ id: number; lat: number; lon: number; zone: string; url: string; at: string }>(
    'UPDATE places SET time_zone = @zone, nws_hourly_url = @url, nws_checked_at = @at WHERE id = @id AND lat = @lat AND lon = @lon',
  );

  return {
    list: (): PlaceView[] => all.all().map(view),
    // A place with its coordinates, for the server's own use (routes and
    // weather). The coordinates never go into an answer or a log line.
    find: (id: number): PlacePoint | undefined => located.get(id),
    count: (): number => count.get()?.n ?? 0,
    nameTaken: (name: string): boolean => named.get(name) !== undefined,
    // Returns the new place, or 'full' at the cap. Throws on a duplicate name.
    add(p: { name: string; address: string; matchedAddress: string; lat: number; lon: number }, now: Date): PlaceView | 'full' {
      const result = insert.run({ name: p.name, address: p.address, matched: p.matchedAddress, lat: p.lat, lon: p.lon, at: now.toISOString(), max: MAX_PLACES });
      if (result.changes === 0) return 'full';
      const row = byRowid.get(result.lastInsertRowid);
      if (!row) throw new Error('saved place not found');
      return view(row);
    },
    // Keeps the weather service's answer for the place it was asked about. A
    // place deleted meanwhile stays deleted, and a new place given the same
    // ID somewhere else is left alone.
    savePoint(place: { id: number; lat: number; lon: number }, p: { hourlyUrl: string; timeZone: string }, now: Date): void {
      point.run({ id: place.id, lat: place.lat, lon: place.lon, zone: p.timeZone, url: p.hourlyUrl, at: now.toISOString() });
    },
    // Returns the deleted place's name, or undefined if there was none.
    remove: (id: number): string | undefined => remove.get(id)?.name,
  };
}

export type PlaceStore = ReturnType<typeof placeStore>;

function fail(res: Response, status: number, error: string) {
  res.status(status).json({ error });
}

const DUPLICATE = 'There is already a saved place with that name. Pick another name, or delete the old one first.';
const FULL = `You have ${MAX_PLACES} saved places, the most allowed. Delete one first.`;

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

export function placesRouter(deps: { store: PlaceStore; tomtom: TomTom; log: Log; now: () => Date; dailyLimit: number }): Router {
  const { store, tomtom, log, now, dailyLimit } = deps;
  const router = Router();

  router.get('/', (_req, res) => {
    res.json({ places: store.list() });
  });

  router.post('/', async (req: Request, res: Response) => {
    const parsed = NewPlace.safeParse(req.body);
    if (!parsed.success) {
      const unknownField = parsed.error.issues.some((i) => i.code === 'unrecognized_keys');
      const message = unknownField ? 'Send only a name and an address.' : (parsed.error.issues[0]?.message ?? 'Check the name and address.');
      // Zod's own messages for a missing or wrong-typed field are technical.
      const safe = parsed.error.issues[0]?.code === 'invalid_type' ? 'Send a name and an address as text.' : message;
      return fail(res, 400, safe);
    }
    const { name, address } = parsed.data;
    // Checked before geocoding, so a request that can't be saved costs no
    // TomTom request. The insert checks both again.
    if (store.count() >= MAX_PLACES) return fail(res, 409, FULL);
    if (store.nameTaken(name)) return fail(res, 409, DUPLICATE);

    let found;
    try {
      found = await tomtom.geocode(address);
    } catch (err) {
      if (!(err instanceof TomTomError)) throw err;
      log(`Could not save place "${name}": ${err.reason === 'failed' ? `TomTom ${err.message}` : err.reason === 'daily-limit' ? "TomTom's daily limit is reached" : err.message}`);
      if (err.reason === 'no-key') return fail(res, 503, 'Addresses can\'t be looked up: TOMTOM_API_KEY is not set in .env. Nothing was saved.');
      if (err.reason === 'daily-limit')
        // A place being saved has no zone yet: the reset is told in Pacific
        // time, and says so.
        return fail(res, 503, `TomTom's daily limit for pretrip (${dailyLimit.toLocaleString('en-US')} requests) is reached. Try again after ${resetLabel(now(), DEFAULT_TIME_ZONE, true)}. Nothing was saved.`);
      return fail(res, 502, `Couldn't look up that address right now (TomTom: ${err.message}). Nothing was saved.`);
    }
    if (!found) {
      log(`Could not save place "${name}": no match for its address`);
      return fail(res, 422, 'TomTom found no match for that address. Check it, or add the city and state. Nothing was saved.');
    }

    let place;
    try {
      place = store.add({ name, address, ...found }, now());
    } catch (err) {
      if (isUniqueViolation(err)) return fail(res, 409, DUPLICATE);
      throw err;
    }
    if (place === 'full') return fail(res, 409, FULL);
    log(`Saved place "${name}"`);
    res.status(201).json({ place });
  });

  router.delete('/:id', (req: Request, res: Response) => {
    const id = PlaceId.safeParse(req.params.id);
    if (!id.success) return fail(res, 400, 'Place IDs are whole numbers.');
    const name = store.remove(id.data);
    if (name === undefined) return fail(res, 404, 'There is no saved place with that ID.');
    log(`Deleted place "${name}"`);
    res.status(204).end();
  });

  return router;
}
