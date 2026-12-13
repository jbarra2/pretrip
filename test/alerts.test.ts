// NWS weather alerts in the trip check, over HTTP: which alerts are shown and
// how, merged across both ends, how often NWS is asked, and every way it can
// fail. Places, TomTom and NWS are made up.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { FetchLike } from '../src/upstream.ts';
import { ALERTS_CACHE_MS, MAX_ALERTS } from '../src/weather.ts';
import { ALERTS_PATH, alertProps, fakeNws, fakeRoutes, json, POINTS_PATH, seedPlace, start, type Harness, type StartOptions } from './helpers.ts';

const open: Harness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

// NOW is Tue Dec 8 2026, 11:00 AM in Los Angeles (19:00 UTC). Home is at
// 47.1,-122.5 and Work at 47.6,-122.3.
const HOME_POINT = 'point=47.1,-122.5';

async function harness(opts: StartOptions = {}) {
  const h = await start({ fetch: fakeRoutes({ clock: opts.clock }), ...opts });
  open.push(h);
  const home = seedPlace(h.db, 'Home', 47.1, -122.5);
  const work = seedPlace(h.db, 'Work', 47.6, -122.3);
  return { h, home, work };
}
const trip = (h: Harness, query: string) => h.req({ path: `/api/trip?${query}`, headers: { 'x-pretrip': '1' } });
const alertCalls = (h: Harness) => h.nwsCalls.filter((u) => ALERTS_PATH.test(u.pathname));
// Alerts at Home only (by its point), or at both ends.
const atHome = (...list: Record<string, unknown>[]) => fakeNws({ alerts: (url) => (url.search.includes(HOME_POINT) ? list : []) });
const everywhere = (...list: Record<string, unknown>[]) => fakeNws({ alerts: () => list });

describe('the alerts shown', () => {
  test('with none active, an empty list and no note', async () => {
    const { h, home, work } = await harness();
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.alerts).toEqual({ items: [], more: 0 });
    expect(res.body.notes).toEqual([]);
    expect(alertCalls(h).map((u) => u.href).sort()).toEqual(['https://api.weather.gov/alerts/active?point=47.1,-122.5', 'https://api.weather.gov/alerts/active?point=47.6,-122.3']);
  });

  test('an alert at the start: its event, severity, place and when it ends, in the place\'s time', async () => {
    const { h, home, work } = await harness({ nws: atHome(alertProps()) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.alerts).toEqual({
      items: [{ event: 'Winter Storm Warning', severity: 'Severe', places: ['Home'], from: null, until: { at: '2026-12-09T14:00:00.000Z', time: '6:00 AM', day: 'Wed, Dec 9', today: false } }],
      more: 0,
    });
  });

  test('the same event at both ends is one line naming both, the start first', async () => {
    const { h, home, work } = await harness({ nws: everywhere(alertProps()) });
    expect((await trip(h, `from=${work}&to=${home}`)).body.alerts.items).toMatchObject([{ event: 'Winter Storm Warning', places: ['Work', 'Home'] }]);
  });

  test('the same event twice at one place (an alert and its update) is one line, ending at the later end', async () => {
    const { h, home, work } = await harness({
      nws: atHome(alertProps({ id: 'a', ends: '2026-12-08T19:00:00-08:00' }), alertProps({ id: 'b', messageType: 'Update', ends: '2026-12-08T22:00:00-08:00' })),
    });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ places: ['Home'], until: { time: '10:00 PM', today: true } });
  });

  test('merged, an event takes the worst severity, the earliest start, and the latest end', async () => {
    const byPlace = (url: URL) =>
      url.search.includes(HOME_POINT)
        ? [alertProps({ id: 'h', severity: 'Moderate', onset: '2026-12-08T23:00:00-08:00', ends: '2026-12-09T05:00:00-08:00' })]
        : [alertProps({ id: 'w', severity: 'Extreme', onset: '2026-12-08T22:00:00-08:00', ends: '2026-12-09T04:00:00-08:00' })];
    const { h, home, work } = await harness({ nws: fakeNws({ alerts: byPlace }) });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items).toEqual([
      {
        event: 'Winter Storm Warning',
        severity: 'Extreme',
        places: ['Home', 'Work'],
        from: { at: '2026-12-09T06:00:00.000Z', time: '10:00 PM', day: 'Tue, Dec 8', today: true },
        until: { at: '2026-12-09T13:00:00.000Z', time: '5:00 AM', day: 'Wed, Dec 9', today: false },
      },
    ]);
  });

  test('merged the other way round, the worst severity and the earliest start still win', async () => {
    const byPlace = (url: URL) =>
      url.search.includes(HOME_POINT)
        ? [alertProps({ id: 'h', severity: 'Extreme', onset: '2026-12-08T22:00:00-08:00' })]
        : [alertProps({ id: 'w', severity: 'Moderate', onset: '2026-12-08T23:00:00-08:00' })];
    const { h, home, work } = await harness({ nws: fakeNws({ alerts: byPlace }) });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items).toMatchObject([{ severity: 'Extreme', from: { at: '2026-12-09T06:00:00.000Z' } }]);
  });

  test('merged, an unknown start first or an unknown end second still wins', async () => {
    const byPlace = (url: URL) =>
      url.search.includes(HOME_POINT) ? [alertProps({ id: 'h', onset: null, ends: '2026-12-09T04:00:00-08:00' })] : [alertProps({ id: 'w', onset: '2026-12-08T22:00:00-08:00', ends: null })];
    const { h, home, work } = await harness({ nws: fakeNws({ alerts: byPlace }) });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items).toMatchObject([{ places: ['Home', 'Work'], from: null, until: null }]);
  });

  test('an alert already ended at one end adds nothing to the same event still active at the other', async () => {
    const byPlace = (url: URL) =>
      url.search.includes(HOME_POINT)
        ? [alertProps({ id: 'h', severity: 'Extreme', ends: '2026-12-08T10:00:00-08:00' })]
        : [alertProps({ id: 'w', severity: 'Moderate', ends: '2026-12-09T04:00:00-08:00' })];
    const { h, home, work } = await harness({ nws: fakeNws({ alerts: byPlace }) });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items).toMatchObject([{ places: ['Work'], severity: 'Moderate' }]);
    // The other way round: the ended one comes second, after the event is already listed.
    const reversed = await harness({ nws: fakeNws({ alerts: byPlace }) });
    const items2 = (await trip(reversed.h, `from=${reversed.work}&to=${reversed.home}`)).body.alerts.items;
    expect(items2).toEqual([expect.objectContaining({ places: ['Work'], severity: 'Moderate' })]);
  });

  test("across two zones, an alert at the destination alone is in the destination's zone, its start too", async () => {
    const zones = (lat: number) => (lat < 47.3 ? 'America/Denver' : 'America/Los_Angeles');
    const atWork = (url: URL) => (url.search.includes(HOME_POINT) ? [] : [alertProps({ onset: '2026-12-08T22:00:00-08:00' })]);
    const { h, home, work } = await harness({ nws: fakeNws({ zoneOf: zones, alerts: atWork }) });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items).toMatchObject([{ places: ['Work'], from: { time: '10:00 PM PST' }, until: { time: '6:00 AM PST' } }]);
    // At the start alone, the start time is in the start's zone.
    const atHomeOnly = await harness({ nws: fakeNws({ zoneOf: zones, alerts: (url) => (url.search.includes(HOME_POINT) ? [alertProps({ onset: '2026-12-08T22:00:00-08:00' })] : []) }) });
    const items2 = (await trip(atHomeOnly.h, `from=${atHomeOnly.home}&to=${atHomeOnly.work}`)).body.alerts.items;
    expect(items2).toMatchObject([{ places: ['Home'], from: { time: '11:00 PM MST' } }]);
  });

  test('an alert starting exactly now has no "from": it has started', async () => {
    const { h, home, work } = await harness({ nws: atHome(alertProps({ onset: '2026-12-08T11:00:00-08:00' })) });
    expect((await trip(h, `from=${home}&to=${work}`)).body.alerts.items).toMatchObject([{ from: null }]);
  });

  test('alerts are asked at the start of a check, before the point lookups answer', async () => {
    // The point lookups answer only once both alerts requests have arrived;
    // otherwise they never answer, and the weather times out.
    let alertsAsked = 0;
    const normal = fakeNws();
    const nws: FetchLike = async (u, i) => {
      if (ALERTS_PATH.test(u.pathname)) alertsAsked += 1;
      else if (POINTS_PATH.test(u.pathname)) {
        for (let k = 0; k < 20 && alertsAsked < 2; k += 1) await new Promise((r) => setTimeout(r, 10));
        if (alertsAsked < 2) return new Promise<Response>(() => {});
      }
      return normal(u, i);
    };
    const { h, home, work } = await harness({ nws, timeoutMs: 400 });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.weather.start).not.toBeNull();
    expect(res.body.weather.end).not.toBeNull();
  });

  test("the recorded NWS answer, through a trip: the severe watch first, then the two advisories of the same name as one line", async () => {
    const body = JSON.parse(await readFile(path.join(import.meta.dirname, 'fixtures', 'recorded', 'nws-alerts-active.json'), 'utf8')) as { features: { properties: Record<string, unknown> }[] };
    // 3:00 PM on Sat, Dec 12 in Los Angeles, a few hours before it was recorded; no alert changes state in between.
    const clock = () => new Date('2026-12-12T23:00:00Z');
    const { h, home, work } = await harness({ clock, nws: fakeNws({ clock, alerts: () => body.features.map((f) => f.properties) }) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.alerts).toEqual({
      items: [
        {
          event: 'Flood Watch',
          severity: 'Severe',
          places: ['Home', 'Work'],
          from: { at: '2026-12-14T06:00:00.000Z', time: '10:00 PM', day: 'Sun, Dec 13', today: false },
          until: { at: '2026-12-16T12:00:00.000Z', time: '4:00 AM', day: 'Wed, Dec 16', today: false },
        },
        {
          event: 'Winter Weather Advisory',
          severity: 'Moderate',
          places: ['Home', 'Work'],
          from: { at: '2026-12-13T06:00:00.000Z', time: '10:00 PM', day: 'Sat, Dec 12', today: true },
          until: { at: '2026-12-14T06:00:00.000Z', time: '10:00 PM', day: 'Sun, Dec 13', today: false },
        },
      ],
      more: 0,
    });
  });

  test('merged, an unknown start or end wins, since then neither is certain', async () => {
    const byPlace = (url: URL) =>
      url.search.includes(HOME_POINT) ? [alertProps({ id: 'h', onset: '2026-12-08T22:00:00-08:00', ends: null })] : [alertProps({ id: 'w', onset: null, ends: '2026-12-09T04:00:00-08:00' })];
    const { h, home, work } = await harness({ nws: fakeNws({ alerts: byPlace }) });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items).toMatchObject([{ places: ['Home', 'Work'], from: null, until: null }]);
  });

  test('the worst first, then the soonest to end; one with no end comes after those that have one', async () => {
    const list = [
      alertProps({ id: '1', event: 'Frost Advisory', severity: 'Minor' }),
      alertProps({ id: '2', event: 'Special Weather Statement', severity: 'Unknown' }),
      alertProps({ id: '3', event: 'Blizzard Warning', severity: 'Extreme' }),
      alertProps({ id: '4', event: 'Wind Advisory', severity: 'Moderate', ends: '2026-12-08T20:00:00-08:00' }),
      alertProps({ id: '5', event: 'Dense Fog Advisory', severity: 'Moderate', ends: null }),
      alertProps({ id: '6', event: 'Winter Storm Warning', severity: 'Severe' }),
      alertProps({ id: '7', event: 'Freeze Warning', severity: 'Moderate', ends: '2026-12-08T13:00:00-08:00' }),
    ];
    const { h, home, work } = await harness({ nws: atHome(...list) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.alerts.items.map((a: { event: string }) => a.event)).toEqual([
      'Blizzard Warning',
      'Winter Storm Warning',
      'Freeze Warning',
      'Wind Advisory',
      'Dense Fog Advisory',
      'Frost Advisory',
    ]);
    expect(res.body.alerts.more).toBe(1);
    expect(MAX_ALERTS).toBe(6);
  });

  test('an alert that has already ended is left out; one ending later today is kept', async () => {
    const { h, home, work } = await harness({
      nws: atHome(alertProps({ id: 'a', event: 'Ended', ends: '2026-12-08T11:00:00-08:00' }), alertProps({ id: 'b', event: 'Ends at noon', ends: '2026-12-08T12:00:00-08:00' })),
    });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items.map((a: { event: string }) => a.event)).toEqual(['Ends at noon']);
    expect(items[0].until).toEqual({ at: '2026-12-08T20:00:00.000Z', time: '12:00 PM', day: 'Tue, Dec 8', today: true });
  });

  test('one that starts later says from when; one already started does not', async () => {
    const { h, home, work } = await harness({
      nws: atHome(alertProps({ id: 'a', event: 'Flood Watch', onset: '2026-12-08T22:00:00-08:00' }), alertProps({ id: 'b', event: 'Wind Advisory', severity: 'Moderate', onset: '2026-12-08T09:00:00-08:00' })),
    });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items[0]).toMatchObject({ event: 'Flood Watch', from: { at: '2026-12-09T06:00:00.000Z', time: '10:00 PM', today: true } });
    expect(items[1]).toMatchObject({ event: 'Wind Advisory', from: null });
  });

  test('across two zones, every alert time names its zone, in the first place it names', async () => {
    const zones = (lat: number) => (lat < 47.3 ? 'America/Denver' : 'America/Los_Angeles');
    const { h, home, work } = await harness({ nws: fakeNws({ zoneOf: zones, alerts: () => [alertProps()] }) });
    const items = (await trip(h, `from=${home}&to=${work}`)).body.alerts.items;
    expect(items[0]).toMatchObject({ places: ['Home', 'Work'], until: { time: '7:00 AM MST' } });
  });

  test("an event's words stay as text, and nothing else from the alert reaches the answer", async () => {
    const { h, home, work } = await harness({ nws: atHome(alertProps({ event: '<img src=x onerror=alert(1)>', description: 'SECRET DESCRIPTION', headline: 'SECRET HEADLINE', areaDesc: 'SECRET AREA' })) });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.alerts.items[0].event).toBe('<img src=x onerror=alert(1)>');
    expect(res.text).not.toMatch(/SECRET|urn:test/);
  });
});

describe('when NWS cannot give alerts', () => {
  test("one end failing: a note for it, and the other end's alerts still shown", async () => {
    const normal = everywhere(alertProps());
    const nws: FetchLike = async (u, i) => (ALERTS_PATH.test(u.pathname) && u.search.includes(HOME_POINT) ? json({}, 500) : normal(u, i));
    const { h, home, work } = await harness({ nws });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.alerts.items).toMatchObject([{ event: 'Winter Storm Warning', places: ['Work'] }]);
    expect(res.body.notes).toEqual(['Weather alerts at Home unavailable right now (NWS: HTTP 500).']);
    expect(res.body.weather.start).not.toBeNull();
    expect(h.logs).toEqual(['[pretrip] Trip "Home" to "Work": alerts at "Home" failed (NWS HTTP 500)']);
  });

  test('both ends failing: no list, a note for each, and the rest of the trip as usual', async () => {
    const normal = fakeNws();
    const nws: FetchLike = async (u, i) => (ALERTS_PATH.test(u.pathname) ? json({}, 503) : normal(u, i));
    const { h, home, work } = await harness({ nws });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.status).toBe(200);
    expect(res.body.alerts).toBeNull();
    expect(res.body.notes).toEqual(['Weather alerts at Home unavailable right now (NWS: HTTP 503).', 'Weather alerts at Work unavailable right now (NWS: HTTP 503).']);
    expect(res.body.now).not.toBeNull();
    expect(res.body.weather.end).not.toBeNull();
  });

  test('weather and alerts failing the same way at a place make one note; failing differently, two', async () => {
    const same: FetchLike = async (u) => (POINTS_PATH.test(u.pathname) ? fakeNws()(u, {}) : json({}, 500));
    const one = await harness({ nws: same });
    expect((await trip(one.h, `from=${one.home}&to=${one.work}`)).body.notes).toEqual([
      'Weather and alerts at Home unavailable right now (NWS: HTTP 500).',
      'Weather and alerts at Work unavailable right now (NWS: HTTP 500).',
    ]);
    const different: FetchLike = async (u) => (POINTS_PATH.test(u.pathname) ? fakeNws()(u, {}) : json({}, ALERTS_PATH.test(u.pathname) ? 503 : 500));
    const two = await harness({ nws: different });
    expect((await trip(two.h, `from=${two.home}&to=${two.work}`)).body.notes).toEqual([
      'Weather at Home unavailable right now (NWS: HTTP 500).',
      'Weather at Work unavailable right now (NWS: HTTP 500).',
      'Weather alerts at Home unavailable right now (NWS: HTTP 503).',
      'Weather alerts at Work unavailable right now (NWS: HTTP 503).',
    ]);
  });

  test('a merged note keeps its place: the start first', async () => {
    // The weather fails at both ends, the alerts only at Home, the same way.
    const normal = fakeNws();
    const nws: FetchLike = async (u, i) => {
      if (POINTS_PATH.test(u.pathname)) return normal(u, i);
      if (ALERTS_PATH.test(u.pathname) && !u.search.includes(HOME_POINT)) return normal(u, i);
      return json({}, 500);
    };
    const { h, home, work } = await harness({ nws });
    expect((await trip(h, `from=${home}&to=${work}`)).body.notes).toEqual([
      'Weather and alerts at Home unavailable right now (NWS: HTTP 500).',
      'Weather at Work unavailable right now (NWS: HTTP 500).',
    ]);
  });

  test("a place NWS doesn't cover gets one note, not an alerts note too", async () => {
    const normal = fakeNws();
    const nws: FetchLike = async (u, i) =>
      u.pathname === '/points/47.6,-122.3' || (ALERTS_PATH.test(u.pathname) && !u.search.includes(HOME_POINT)) ? json({ title: 'Data Unavailable For Requested Point' }, 404) : normal(u, i);
    const { h, home, work } = await harness({ nws });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.notes).toEqual([
      "No weather for Work: it's outside the area the National Weather Service covers.",
      "Work's time zone isn't known yet, so its times are in Pacific time.",
    ]);
    expect(res.body.alerts).toEqual({ items: [], more: 0 });
    expect(h.logs).toEqual(['[pretrip] Trip "Home" to "Work": weather at "Work" failed (outside the area NWS covers)']);
  });

  test("a place NWS doesn't cover never hides the other end's alerts failing, either way round", async () => {
    for (const [outsidePoint, outsidePath, failingPoint, notes, logs] of [
      [
        'point=47.6,-122.3',
        '/points/47.6,-122.3',
        HOME_POINT,
        ["No weather for Work: it's outside the area the National Weather Service covers.", 'Weather alerts at Home unavailable right now (NWS: HTTP 500).', "Work's time zone isn't known yet, so its times are in Pacific time."],
        ['[pretrip] Trip "Home" to "Work": weather at "Work" failed (outside the area NWS covers)', '[pretrip] Trip "Home" to "Work": alerts at "Home" failed (NWS HTTP 500)'],
      ],
      [
        HOME_POINT,
        '/points/47.1,-122.5',
        'point=47.6,-122.3',
        ["No weather for Home: it's outside the area the National Weather Service covers.", 'Weather alerts at Work unavailable right now (NWS: HTTP 500).', "Home's time zone isn't known yet, so its times are in Pacific time."],
        ['[pretrip] Trip "Home" to "Work": weather at "Home" failed (outside the area NWS covers)', '[pretrip] Trip "Home" to "Work": alerts at "Work" failed (NWS HTTP 500)'],
      ],
    ] as const) {
      const normal = fakeNws();
      const nws: FetchLike = async (u, i) => {
        if (u.pathname === outsidePath || (ALERTS_PATH.test(u.pathname) && u.search.includes(outsidePoint))) return json({ title: 'Data Unavailable For Requested Point' }, 404);
        if (ALERTS_PATH.test(u.pathname) && u.search.includes(failingPoint)) return json({}, 500);
        return normal(u, i);
      };
      const { h, home, work } = await harness({ nws });
      const res = await trip(h, `from=${home}&to=${work}`);
      expect(res.body.alerts).toBeNull();
      expect(res.body.notes).toEqual(notes);
      expect(h.logs).toEqual(logs);
    }
  });

  test('alerts that never answer are given up on after the timeout', async () => {
    const normal = fakeNws();
    const nws: FetchLike = async (u, i) => (ALERTS_PATH.test(u.pathname) ? new Promise<Response>(() => {}) : normal(u, i));
    const { h, home, work } = await harness({ nws, timeoutMs: 250 });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.alerts).toBeNull();
    expect(res.body.notes).toEqual(['Weather alerts at Home unavailable right now (NWS: timed out).', 'Weather alerts at Work unavailable right now (NWS: timed out).']);
  });

  test('with no NWS_USER_AGENT, the one setup note covers alerts too, and NWS is not called', async () => {
    const { h, home, work } = await harness({ userAgent: undefined });
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(res.body.alerts).toBeNull();
    expect(res.body.notes).toEqual([
      'Weather unavailable: NWS_USER_AGENT is not set in .env.',
      "Home's time zone isn't known yet, so its times are in Pacific time.",
      "Work's time zone isn't known yet, so its times are in Pacific time.",
    ]);
    expect(h.nwsCalls).toHaveLength(0);
  });

  test('an unexpected error in the alerts while the zones are looked up reaches the error handler, never stopping the server', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      // The point lookups take a while; the alerts call fails at once, with a
      // programming error rather than an NWS one.
      const normal = fakeNws();
      const slowPoints: FetchLike = async (u, i) => {
        await new Promise((r) => setTimeout(r, 100));
        return normal(u, i);
      };
      const { h, home, work } = await harness({ nws: slowPoints, nwsAlerts: async () => Promise.reject(new TypeError('bug')) });
      const res = await trip(h, `from=${home}&to=${work}`);
      expect(res.status).toBe(500);
      expect(res.text).not.toContain('bug');
      // Give Node's unhandled-rejection check a turn.
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
      expect((await h.req({ path: '/api/status' })).status).toBe(200);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('an alert failing is the last NWS result in the status when it is the only call', async () => {
    let fail = false;
    let t = new Date('2026-12-08T19:00:00Z').getTime();
    const normal = fakeNws();
    const nws: FetchLike = async (u, i) => (fail && ALERTS_PATH.test(u.pathname) ? json({}, 502) : normal(u, i));
    const { h, home, work } = await harness({ nws, clock: () => new Date(t) });
    await trip(h, `from=${home}&to=${work}`);
    // Six minutes on, only the alerts have to be asked again.
    t += ALERTS_CACHE_MS + 60_000;
    fail = true;
    const before = h.nwsCalls.length;
    await trip(h, `from=${home}&to=${work}`);
    expect(h.nwsCalls.slice(before)).toHaveLength(2);
    expect(h.nwsCalls.slice(before).every((u) => ALERTS_PATH.test(u.pathname))).toBe(true);
    expect((await h.req({ path: '/api/status' })).body.nws.last).toMatchObject({ result: 'unavailable', reason: 'HTTP 502' });
  });
});

describe('how often NWS is asked', () => {
  test('alerts are kept for 5 minutes, per point; a repeat inside that asks nothing, and gets the same alerts', async () => {
    let t = new Date('2026-12-08T19:00:00Z').getTime();
    const { h, home, work } = await harness({ clock: () => new Date(t), nws: atHome(alertProps()) });
    await trip(h, `from=${home}&to=${work}`);
    expect(alertCalls(h)).toHaveLength(2);
    t += ALERTS_CACHE_MS - 1000;
    const res = await trip(h, `from=${work}&to=${home}`);
    expect(alertCalls(h)).toHaveLength(2);
    expect(res.body.alerts.items).toMatchObject([{ event: 'Winter Storm Warning', places: ['Home'] }]);
    const third = await trip(h, `from=${home}&to=${work}`);
    expect(third.body.alerts.items).toMatchObject([{ event: 'Winter Storm Warning', places: ['Home'] }]);
    t += 1000;
    await trip(h, `from=${home}&to=${work}`);
    expect(alertCalls(h)).toHaveLength(4);
    expect(ALERTS_CACHE_MS).toBe(5 * 60_000);
  });

  test('two places that round to the same point share one call, and both are named', async () => {
    const h = await start({ fetch: fakeRoutes(), nws: everywhere(alertProps()) });
    open.push(h);
    const a = seedPlace(h.db, 'Corner', 47.1001, -122.5001);
    const b = seedPlace(h.db, 'Shop', 47.1002, -122.5002);
    const res = await trip(h, `from=${a}&to=${b}`);
    expect(alertCalls(h).map((u) => u.href)).toEqual(['https://api.weather.gov/alerts/active?point=47.1,-122.5']);
    expect(res.body.alerts.items).toMatchObject([{ places: ['Corner', 'Shop'] }]);
  });

  test("places on different points never share alerts, however close: each is asked for its own", async () => {
    // Same latitude, longitudes apart at the second decimal; then latitudes apart at the second decimal.
    for (const [b, point] of [
      [{ lat: 47.11, lon: -122.52 }, 'point=47.11,-122.52'],
      [{ lat: 47.12, lon: -122.51 }, 'point=47.12,-122.51'],
    ] as const) {
      const nws = fakeNws({ alerts: (url) => (url.search.includes(point) ? [alertProps()] : []) });
      const h = await start({ fetch: fakeRoutes(), nws });
      open.push(h);
      const a = seedPlace(h.db, 'Corner', 47.11, -122.51);
      const other = seedPlace(h.db, 'Shop', b.lat, b.lon);
      const res = await trip(h, `from=${a}&to=${other}`);
      expect(new Set(alertCalls(h).map((u) => u.href)).size).toBe(2);
      expect(res.body.alerts.items).toMatchObject([{ places: ['Shop'] }]);
    }
  });

  test('a failed answer is not kept: the next trip asks again', async () => {
    let fail = true;
    const normal = fakeNws();
    const nws: FetchLike = async (u, i) => (fail && ALERTS_PATH.test(u.pathname) ? json({}, 500) : normal(u, i));
    const { h, home, work } = await harness({ nws });
    await trip(h, `from=${home}&to=${work}`);
    fail = false;
    const res = await trip(h, `from=${home}&to=${work}`);
    expect(alertCalls(h)).toHaveLength(4);
    expect(res.body.alerts).toEqual({ items: [], more: 0 });
  });
});
