// Saved places over HTTP: add, list, delete, and every way a save is refused.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { MAX_PLACES, placeStore } from '../src/places.ts';
import type { FetchLike } from '../src/upstream.ts';
import { addressOf, geocodeBody, json, KEY, NOW, postPlace, rowCount, start, type Harness } from './helpers.ts';

const open: Harness[] = [];
async function harness(...args: Parameters<typeof start>) {
  const h = await start(...args);
  open.push(h);
  return h;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

// Waits for a condition, failing with a plain message after 2 seconds.
async function until(ok: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 2000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('adding a place', () => {
  test('geocodes the address once and saves the place', async () => {
    const h = await harness();
    const res = await postPlace(h, 'Home', '100 Example St, Olympia, WA');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      place: { id: 1, name: 'Home', address: '100 Example St, Olympia, WA', matchedAddress: '100 Example St, Olympia, WA (matched)' },
    });
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(call.origin).toBe('https://api.tomtom.com');
    expect(addressOf(call)).toBe('100 Example St, Olympia, WA');
    expect(call.searchParams.get('key')).toBe(KEY);
    expect(call.searchParams.get('countrySet')).toBe('US');
    expect(call.searchParams.get('limit')).toBe('1');
    const row = h.db.prepare('SELECT lat, lon, created_at FROM places').get();
    expect(row).toEqual({ lat: 47.01, lon: -122.91, created_at: NOW.toISOString() });
    expect(h.usage.today(NOW)).toBe(1);

    const list = await h.req({ path: '/api/places' });
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ places: [res.body.place] });
  });

  test('the list is sorted by name, ignoring case, and never includes coordinates', async () => {
    const h = await harness();
    for (const name of ['work', 'Home', 'Gym']) expect((await postPlace(h, name, `${name} Rd, Olympia, WA`)).status).toBe(201);
    const list = await h.req({ path: '/api/places' });
    expect(list.body.places.map((p: { name: string }) => p.name)).toEqual(['Gym', 'Home', 'work']);
    expect(list.text).not.toMatch(/47\.01|122\.91|lat|lon/);
  });

  test('a name of exactly 40 characters and an address of exactly 200 are accepted', async () => {
    const h = await harness();
    const res = await postPlace(h, 'N'.repeat(40), 'a'.repeat(200));
    expect(res.status).toBe(201);
    expect(res.body.place.name).toHaveLength(40);
  });

  test('an address of 3 characters is accepted', async () => {
    const h = await harness();
    expect((await postPlace(h, 'Short', 'Ely')).status).toBe(201);
  });

  test('a matched address of exactly 300 characters is accepted', async () => {
    const h = await harness({ fetch: async (u) => json(geocodeBody(addressOf(u), { address: { freeformAddress: 'm'.repeat(300) } })) });
    const res = await postPlace(h, 'Home', '1 Main St');
    expect(res.status).toBe(201);
    expect(res.body.place.matchedAddress).toHaveLength(300);
  });

  test('a TomTom answer shaped like the recorded one (hand-written, made-up place) is read', async () => {
    const fixture = JSON.parse(await readFile(path.join(import.meta.dirname, 'fixtures', 'tomtom-geocode.json'), 'utf8')) as unknown;
    const h = await harness({ fetch: async () => json(fixture) });
    const res = await postPlace(h, 'Office', '500 Sample Way, Exampleville, WA');
    expect(res.status).toBe(201);
    expect(res.body.place.matchedAddress).toBe('500 Sample Way, Exampleville, WA 98000');
    expect(h.db.prepare('SELECT lat, lon FROM places').get()).toEqual({ lat: 47.12345, lon: -122.54321 });
  });

  test('trims the name and address and squeezes repeated spaces, and saves what it checked', async () => {
    const h = await harness();
    const res = await postPlace(h, '  My   Home ', '  100  Example St,   Olympia  ');
    expect(res.status).toBe(201);
    expect(res.body.place.name).toBe('My Home');
    expect(res.body.place.address).toBe('100 Example St, Olympia');
    expect(addressOf(h.calls[0]!)).toBe('100 Example St, Olympia');
  });

  test('an address with / ? # and .. stays inside one path segment of the geocode URL', async () => {
    const h = await harness();
    const res = await postPlace(h, 'Odd', '../../routing/1 #2');
    expect(res.status).toBe(201);
    const call = h.calls[0]!;
    expect(call.pathname).toBe('/search/2/geocode/..%2F..%2Frouting%2F1%20%232.json');
    expect(call.hash).toBe('');
    expect([...call.searchParams.keys()].sort()).toEqual(['countrySet', 'key', 'limit']);
  });

  test('a name with a quote is stored as written (no SQL injection)', async () => {
    const h = await harness();
    const name = "Bob's (old) place";
    expect((await postPlace(h, name, '1 Main St, Olympia')).status).toBe(201);
    expect((await postPlace(h, "x'); DROP TABLE places; --", '1 Main St')).status).toBe(400);
    expect((await h.req({ path: '/api/places' })).body.places[0].name).toBe(name);
  });

  test('a name already saved, in any case, is refused before TomTom is called', async () => {
    const h = await harness();
    expect((await postPlace(h, 'Home', '1 Main St, Olympia')).status).toBe(201);
    const again = await postPlace(h, 'HOME', '2 Main St, Olympia');
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already a saved place with that name/);
    expect(h.calls).toHaveLength(1);
    expect(rowCount(h.db)).toBe(1);
  });

  test('two saves of the same name at once: one is saved, the other refused', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: FetchLike = async (url) => {
      await gate;
      return json(geocodeBody(addressOf(url)));
    };
    const h = await harness({ fetch: slow });
    const both = Promise.all([postPlace(h, 'Home', '1 Main St'), postPlace(h, 'home', '2 Main St')]);
    await until(() => h.calls.length >= 2, 'both saves to reach TomTom');
    release();
    const statuses = (await both).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409]);
    expect(rowCount(h.db)).toBe(1);
  });

  test(`at ${MAX_PLACES} places a new one is refused before TomTom is called`, async () => {
    expect(MAX_PLACES).toBe(50);
    const h = await harness();
    const store = placeStore(h.db);
    for (let i = 0; i < MAX_PLACES; i += 1) store.add({ name: `P${i}`, address: 'x', matchedAddress: 'x', lat: 1, lon: 1 }, NOW);
    const res = await postPlace(h, 'One more', '1 Main St');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/most allowed/);
    expect(h.calls).toHaveLength(0);
    expect(rowCount(h.db)).toBe(MAX_PLACES);
  });

  test(`two saves at once with room for one: the cap of ${MAX_PLACES} still holds`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: FetchLike = async (url) => {
      await gate;
      return json(geocodeBody(addressOf(url)));
    };
    const h = await harness({ fetch: slow });
    const store = placeStore(h.db);
    for (let i = 0; i < MAX_PLACES - 1; i += 1) store.add({ name: `P${i}`, address: 'x', matchedAddress: 'x', lat: 1, lon: 1 }, NOW);
    const both = Promise.all([postPlace(h, 'A', '1 Main St'), postPlace(h, 'B', '2 Main St')]);
    await until(() => h.calls.length >= 2, 'both saves to reach TomTom');
    release();
    expect((await both).map((r) => r.status).sort()).toEqual([201, 409]);
    expect(rowCount(h.db)).toBe(MAX_PLACES);
  });
});

describe('a save with bad input is refused before TomTom is called', () => {
  const RLO = String.fromCodePoint(0x202e);
  const cases: [string, unknown][] = [
    ['no name', { address: '1 Main St' }],
    ['no address', { name: 'Home' }],
    ['an empty name', { name: '', address: '1 Main St' }],
    ['a name of spaces', { name: '   ', address: '1 Main St' }],
    ['a name of 41 characters', { name: 'x'.repeat(41), address: '1 Main St' }],
    ['a name with markup', { name: '<b>Home</b>', address: '1 Main St' }],
    ['a name with a direction mark', { name: `Home${RLO}`, address: '1 Main St' }],
    ['a name with a line break', { name: 'Ho\nme', address: '1 Main St' }],
    ['a name with a tab', { name: 'Ho\tme', address: '1 Main St' }],
    ['a name that is a number', { name: 7, address: '1 Main St' }],
    ['an address of 2 characters', { name: 'Home', address: 'ab' }],
    ['an address of 201 characters', { name: 'Home', address: 'a'.repeat(201) }],
    ['an address with markup', { name: 'Home', address: '1 <script> St' }],
    ['an address with a control character', { name: 'Home', address: `1 Main St${String.fromCharCode(7)}` }],
    ['an address that is a list', { name: 'Home', address: ['1 Main St'] }],
    ['an unknown field', { name: 'Home', address: '1 Main St', lat: 1 }],
    ['a list instead of an object', [{ name: 'Home', address: '1 Main St' }]],
    ['null', null],
  ];
  for (const [what, body] of cases) {
    test(what, async () => {
      const h = await harness();
      const res = await h.req({ method: 'POST', path: '/api/places', json: body });
      expect(res.status).toBe(400);
      expect(typeof res.body.error).toBe('string');
      expect(h.calls).toHaveLength(0);
      expect(rowCount(h.db)).toBe(0);
    });
  }

  test('a __proto__ field is refused, not ignored', async () => {
    const h = await harness();
    const res = await h.req({ method: 'POST', path: '/api/places', body: '{"name":"Home","address":"1 Main St","__proto__":{"x":1}}', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(400);
    expect(rowCount(h.db)).toBe(0);
  });

  test('a missing or non-text field gets a plain message, not a technical one', async () => {
    const h = await harness();
    for (const body of [{ address: '1 Main St' }, { name: 'Home' }, { name: 7, address: '1 Main St' }, { name: 'Home', address: ['1 Main St'] }]) {
      const res = await h.req({ method: 'POST', path: '/api/places', json: body });
      expect(res.body).toEqual({ error: 'Send a name and an address as text.' });
    }
  });

  test('the error says what to fix without echoing the input', async () => {
    const h = await harness();
    const res = await postPlace(h, '<img src=x>', '1 Main St');
    expect(res.body.error).toBe('Use letters, numbers, spaces and simple punctuation in the name.');
    const long = await postPlace(h, 'Home', 'a'.repeat(201));
    expect(long.body.error).toBe('Keep the address to 200 characters.');
    const extra = await h.req({ method: 'POST', path: '/api/places', json: { name: 'Home', address: '1 Main St', x: 1 } });
    expect(extra.body.error).toBe('Send only a name and an address.');
  });
});

describe('when TomTom cannot answer, nothing is saved', () => {
  test('no key: refused without a call, and the page is told why', async () => {
    const h = await harness({ key: undefined });
    const res = await postPlace(h, 'Home', '1 Main St');
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/TOMTOM_API_KEY is not set/);
    expect(h.calls).toHaveLength(0);
    expect(rowCount(h.db)).toBe(0);
    // A save that can't call TomTom doesn't use up the day's count.
    expect((await h.req({ path: '/api/status' })).body.tomtom).toMatchObject({ keySet: false, requestsToday: 0, dailyLimit: 2000 });
    expect(h.logs).toEqual(['[pretrip] Could not save place "Home": TOMTOM_API_KEY is not set']);
  });

  test('the daily limit: refused without a call', async () => {
    const h = await harness({ limit: 2 });
    expect((await postPlace(h, 'A', '1 Main St')).status).toBe(201);
    expect((await postPlace(h, 'B', '2 Main St')).status).toBe(201);
    const res = await postPlace(h, 'C', '3 Main St');
    expect(res.status).toBe(503);
    // The count starts again at midnight UTC: 4:00 PM in Los Angeles. A place
    // being saved has no zone yet, so the time names Pacific time.
    expect(res.body.error).toBe("TomTom's daily limit for pretrip (2 requests) is reached. Try again after 4:00 PM PST. Nothing was saved.");
    expect(h.calls).toHaveLength(2);
    expect(rowCount(h.db)).toBe(2);
    expect(h.logs.at(-1)).toBe('[pretrip] Could not save place "C": TomTom\'s daily limit is reached');
    expect((await h.req({ path: '/api/status' })).body.tomtom).toMatchObject({ keySet: true, requestsToday: 2, dailyLimit: 2 });
  });

  test('the real limit of 2,000 is written with its comma', async () => {
    const h = await harness();
    for (let i = 0; i < 2000; i += 1) h.usage.reserve(NOW);
    const res = await postPlace(h, 'A', '1 Main St');
    expect(res.body.error).toBe("TomTom's daily limit for pretrip (2,000 requests) is reached. Try again after 4:00 PM PST. Nothing was saved.");
  });

  test("the daily limit after 4 PM Pacific: try again tomorrow, naming the day, by the server's clock", async () => {
    const h = await harness({ limit: 0, clock: () => new Date('2026-12-09T01:00:00Z') });
    const res = await postPlace(h, 'A', '1 Main St');
    expect(res.body.error).toBe("TomTom's daily limit for pretrip (0 requests) is reached. Try again after 4:00 PM PST (Wed, Dec 9). Nothing was saved.");
  });

  test('every TomTom request is counted, including one that fails', async () => {
    const h = await harness({ fetch: async () => json({ error: 'x' }, 500) });
    expect((await postPlace(h, 'A', '1 Main St')).status).toBe(502);
    const status = await h.req({ path: '/api/status' });
    expect(status.body.tomtom).toMatchObject({ keySet: true, requestsToday: 1, dailyLimit: 2000 });
  });

  const failures: [string, FetchLike, RegExp][] = [
    ['an HTTP error', async () => json({ detailedError: { message: 'nope' } }, 403), /TomTom: HTTP 403/],
    ['a network error', async () => Promise.reject(new TypeError('fetch failed')), /TomTom: network error/],
    ['a body that is not JSON', async () => new Response('<html>', { status: 200 }), /TomTom: response was not JSON/],
    ['a response of the wrong shape', async () => json({ results: [{ position: { lat: '47' } }] }), /TomTom: unexpected response/],
    ['a latitude above 90', async (u) => json(geocodeBody(addressOf(u), { position: { lat: 91, lon: 0 } })), /unexpected response/],
    ['a latitude below -90', async (u) => json(geocodeBody(addressOf(u), { position: { lat: -91, lon: 0 } })), /unexpected response/],
    ['a longitude below -180', async (u) => json(geocodeBody(addressOf(u), { position: { lat: 0, lon: -181 } })), /unexpected response/],
    ['a longitude above 180', async (u) => json(geocodeBody(addressOf(u), { position: { lat: 0, lon: 181 } })), /unexpected response/],
    ['an answer over 256 KB', async (u) => json(geocodeBody(addressOf(u), { pad: 'x'.repeat(300 * 1024) })), /TomTom: response too large/],
    ['a matched address over 300 characters', async (u) => json(geocodeBody(addressOf(u), { address: { freeformAddress: 'x'.repeat(301) } })), /unexpected response/],
    ['a matched address of only spaces', async (u) => json(geocodeBody(addressOf(u), { address: { freeformAddress: '   ' } })), /unexpected response/],
  ];
  for (const [what, fetchFn, message] of failures) {
    test(what, async () => {
      const h = await harness({ fetch: fetchFn });
      const res = await postPlace(h, 'Home', '1 Main St');
      expect(res.status).toBe(502);
      expect(res.body.error).toMatch(message);
      expect(res.body.error).toMatch(/Nothing was saved/);
      expect(res.text).not.toContain('Main St');
      expect(rowCount(h.db)).toBe(0);
    });
  }

  test('an answer of about 200 KB is still read', async () => {
    const h = await harness({ fetch: async (u) => json(geocodeBody(addressOf(u), { pad: 'x'.repeat(200 * 1024) })) });
    expect((await postPlace(h, 'Home', '1 Main St')).status).toBe(201);
  });

  test('a geocode that never answers gives up after the timeout', async () => {
    const h = await harness({ fetch: () => new Promise<Response>(() => {}), timeoutMs: 150 });
    const res = await postPlace(h, 'Home', '1 Main St');
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/TomTom: timed out/);
    expect(rowCount(h.db)).toBe(0);
  });

  test('no match: refused with a hint', async () => {
    const h = await harness();
    const res = await postPlace(h, 'Home', '1 Nowhere Ln');
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/no match/);
    expect(res.text).not.toContain('Nowhere');
    expect(rowCount(h.db)).toBe(0);
  });
});

describe('text from TomTom', () => {
  test('control and direction characters in the matched address are replaced', async () => {
    const hostile = `1 Main St${String.fromCharCode(27)}[2J${String.fromCodePoint(0x202e)}\nWA`;
    const h = await harness({ fetch: async (u) => json(geocodeBody(addressOf(u), { address: { freeformAddress: hostile } })) });
    const res = await postPlace(h, 'Home', '1 Main St');
    expect(res.status).toBe(201);
    expect(res.body.place.matchedAddress).toBe('1 Main St [2J WA');
  });

  for (const [what, ch] of [
    ['a zero-width space', String.fromCodePoint(0x200b)],
    ['a tab', '\t'],
    ['a line break', '\n'],
  ] as const) {
    test(`a key split by ${what} is still removed`, async () => {
      const split = `${KEY.slice(0, 6)}${ch}${KEY.slice(6)}`;
      const h = await harness({ fetch: async (u) => json(geocodeBody(addressOf(u), { address: { freeformAddress: `see ${split}` } })) });
      const res = await postPlace(h, 'Home', '1 Main St');
      expect(res.status).toBe(201);
      expect(res.body.place.matchedAddress).toBe('see [redacted]');
    });
  }

  test('text without the key keeps its line breaks as spaces', async () => {
    const h = await harness({ fetch: async (u) => json(geocodeBody(addressOf(u), { address: { freeformAddress: '1 Main St\nOlympia' } })) });
    expect((await postPlace(h, 'Home', '1 Main St')).body.place.matchedAddress).toBe('1 Main St Olympia');
  });

  test('markup in the matched address is kept as plain text in the JSON', async () => {
    const h = await harness({ fetch: async (u) => json(geocodeBody(addressOf(u), { address: { freeformAddress: '<img src=x onerror=alert(1)>' } })) });
    const res = await postPlace(h, 'Home', '1 Main St');
    expect(res.body.place.matchedAddress).toBe('<img src=x onerror=alert(1)>');
    expect(res.headers['content-type']).toMatch(/^application\/json/);
  });
});

describe('deleting a place', () => {
  test('removes only that place', async () => {
    const h = await harness();
    const a = (await postPlace(h, 'Home', '1 Main St')).body.place;
    const b = (await postPlace(h, 'Work', '2 Main St')).body.place;
    const res = await h.req({ method: 'DELETE', path: `/api/places/${a.id}` });
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect((await h.req({ path: '/api/places' })).body.places).toEqual([b]);
  });

  test('an unknown ID is a 404 and changes nothing', async () => {
    const h = await harness();
    await postPlace(h, 'Home', '1 Main St');
    const res = await h.req({ method: 'DELETE', path: '/api/places/999' });
    expect(res.status).toBe(404);
    expect(rowCount(h.db)).toBe(1);
  });

  for (const id of ['abc', '0', '-1', '1.5', '1e3', '01', '1234567890', '%20%31', '1%00']) {
    test(`the ID "${id}" is refused`, async () => {
      const h = await harness();
      await postPlace(h, 'Home', '1 Main St');
      const res = await h.req({ method: 'DELETE', path: `/api/places/${id}` });
      expect(res.status).toBe(400);
      expect(rowCount(h.db)).toBe(1);
    });
  }

  test('a deleted name can be saved again', async () => {
    const h = await harness();
    const a = (await postPlace(h, 'Home', '1 Main St')).body.place;
    await h.req({ method: 'DELETE', path: `/api/places/${a.id}` });
    expect((await postPlace(h, 'home', '3 Main St')).status).toBe(201);
  });
});
