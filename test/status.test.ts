// GET /api/status over HTTP: the day's TomTom count and when it starts again,
// and each source's last result, with only pretrip's own short reasons.
// Places, TomTom and NWS are made up.

import { afterEach, describe, expect, test } from 'vitest';
import type { FetchLike } from '../src/upstream.ts';
import { ALERTS_PATH, fakeNws, fakeRoutes, json, KEY_SPELLINGS, POINTS_PATH, postPlace, seedPlace, start, type Harness, type StartOptions } from './helpers.ts';

const open: Harness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

// NOW is Tue Dec 8 2026, 11:00 AM in Los Angeles (19:00 UTC).
const UA = 'pretrip-tests (nobody@example.invalid)';

async function harness(opts: StartOptions = {}) {
  const h = await start({ fetch: fakeRoutes(), ...opts });
  open.push(h);
  const home = seedPlace(h.db, 'Home', 47.1, -122.5);
  const work = seedPlace(h.db, 'Work', 47.6, -122.3);
  return { h, home, work };
}
const status = async (h: Harness) => (await h.req({ path: '/api/status' })).body;
const trip = (h: Harness, query: string) => h.req({ path: `/api/trip?${query}`, headers: { 'x-pretrip': '1' } });

describe('the TomTom count', () => {
  test('before anything is called: the count, the limit, when it starts again, and no results yet', async () => {
    const { h } = await harness();
    expect(await status(h)).toEqual({
      tomtom: {
        keySet: true,
        requestsToday: 0,
        dailyLimit: 2000,
        // The next UTC midnight, told in Pacific time.
        resetsAt: { at: '2026-12-09T00:00:00.000Z', time: '4:00 PM PST', day: 'Tue, Dec 8', today: true },
        last: null,
      },
      nws: { userAgentSet: true, last: null },
    });
  });

  test('after 4 PM Pacific the count starts again tomorrow, and says which day', async () => {
    const { h } = await harness({ clock: () => new Date('2026-12-09T01:00:00Z') });
    expect((await status(h)).tomtom.resetsAt).toEqual({ at: '2026-12-10T00:00:00.000Z', time: '4:00 PM PST', day: 'Wed, Dec 9', today: false });
  });

  test('asking for the status calls nothing outside and counts nothing', async () => {
    const { h, home, work } = await harness();
    await trip(h, `from=${home}&to=${work}`);
    const calls = [h.calls.length, h.nwsCalls.length];
    const before = await status(h);
    const after = await status(h);
    expect([h.calls.length, h.nwsCalls.length]).toEqual(calls);
    expect(after.tomtom.requestsToday).toBe(before.tomtom.requestsToday);
    expect(after.tomtom.requestsToday).toBe(1);
  });
});

describe("each source's last result", () => {
  test('a trip that works: both sources ok, with when', async () => {
    const { h, home, work } = await harness();
    await trip(h, `from=${home}&to=${work}`);
    const body = await status(h);
    expect(body.tomtom.last).toEqual({ result: 'ok', at: '2026-12-08T19:00:00.000Z' });
    expect(body.nws.last).toEqual({ result: 'ok', at: '2026-12-08T19:00:00.000Z' });
  });

  test("a failure gives pretrip's short reason, never the answer's text, the key or the contact", async () => {
    // TomTom and NWS answer with errors that quote the key and the contact.
    const loud = async () => json({ error: `bad key ${KEY_SPELLINGS[0]} from ${UA} at https://api.tomtom.com/x?key=${KEY_SPELLINGS[1]}` }, 500);
    const normal = fakeNws();
    // Points and alerts answer at once; the forecasts fail a little later, so
    // theirs is the last NWS result, and only the forecasts can set it.
    const nws: FetchLike = async (u, i) => {
      if (POINTS_PATH.test(u.pathname) || ALERTS_PATH.test(u.pathname)) return normal(u, i);
      await new Promise((r) => setTimeout(r, 20));
      return loud();
    };
    const { h, home, work } = await harness({ fetch: loud, nws });
    await trip(h, `from=${home}&to=${work}`);
    const body = await status(h);
    expect(body.tomtom.last).toEqual({ result: 'unavailable', reason: 'HTTP 500', at: '2026-12-08T19:00:00.000Z' });
    expect(body.nws.last).toEqual({ result: 'unavailable', reason: 'HTTP 500', at: '2026-12-08T19:00:00.000Z' });
    const text = JSON.stringify(body);
    for (const spelling of KEY_SPELLINGS) expect(text).not.toContain(spelling);
    expect(text).not.toContain('nobody@example.invalid');
    expect(text).not.toContain('bad key');
  });

  test("NWS's point lookup counts as an NWS result too", async () => {
    // Alerts answer at once; the point lookups fail a little later (and so no
    // forecast is asked), so only the point lookups can set the last result.
    const normal = fakeNws();
    const nws: FetchLike = async (u, i) => {
      if (ALERTS_PATH.test(u.pathname)) return normal(u, i);
      await new Promise((r) => setTimeout(r, 20));
      return json({}, 502);
    };
    const { h, home, work } = await harness({ nws });
    await trip(h, `from=${home}&to=${work}`);
    expect((await status(h)).nws.last).toEqual({ result: 'unavailable', reason: 'HTTP 502', at: '2026-12-08T19:00:00.000Z' });
  });

  test('a source that times out says so', async () => {
    const points = fakeNws();
    const nws: FetchLike = async (u, i) => (POINTS_PATH.test(u.pathname) ? points(u, i) : new Promise<Response>(() => {}));
    const { h, home, work } = await harness({ nws, timeoutMs: 250 });
    await trip(h, `from=${home}&to=${work}`);
    expect((await status(h)).nws.last).toMatchObject({ result: 'unavailable', reason: 'timed out' });
  });

  test('saving a place counts as a TomTom result too: the daily limit, then a missing key', async () => {
    const limited = await harness({ limit: 0 });
    await postPlace(limited.h, 'Gym', '1 Main St');
    expect((await status(limited.h)).tomtom.last).toMatchObject({ result: 'unavailable', reason: 'daily limit reached' });

    const keyless = await harness({ key: undefined });
    await postPlace(keyless.h, 'Gym', '1 Main St');
    expect((await status(keyless.h)).tomtom.last).toMatchObject({ result: 'unavailable', reason: 'TOMTOM_API_KEY is not set' });
  });

  test('a working answer after a failure is ok again', async () => {
    let fail = true;
    const routes = fakeRoutes();
    const { h, home, work } = await harness({ fetch: async (u, i) => (fail ? json({}, 503) : routes(u, i)) });
    await trip(h, `from=${home}&to=${work}`);
    expect((await status(h)).tomtom.last).toMatchObject({ result: 'unavailable', reason: 'HTTP 503' });
    fail = false;
    await trip(h, `from=${work}&to=${home}`);
    expect((await status(h)).tomtom.last).toEqual({ result: 'ok', at: '2026-12-08T19:00:00.000Z' });
  });

  test("when a trip's two routes end differently, the status gives the one that finished last", async () => {
    // The leave-now route answers at once; the arrive-by route times out after it.
    const routes = fakeRoutes();
    const { h, home, work } = await harness({ timeoutMs: 250, fetch: async (u, i) => (u.searchParams.has('arriveAt') ? new Promise<Response>(() => {}) : routes(u, i)) });
    await trip(h, `from=${home}&to=${work}&arriveBy=17:30`);
    expect((await status(h)).tomtom.last).toMatchObject({ result: 'unavailable', reason: 'timed out' });
  });

  test('another site still cannot read the status', async () => {
    const { h } = await harness();
    const res = await h.req({ path: '/api/status', headers: { 'sec-fetch-site': 'cross-site' } });
    expect(res.status).toBe(403);
    expect(res.text).not.toContain('requestsToday');
  });
});
