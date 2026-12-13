// Tests for the outside-API check. They never touch the outside network: the
// checks get a fake fetch that answers with made-up responses, and the real
// fetch may only reach a test server on 127.0.0.1.
// Run: npm test

import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import type { Deps } from './check-apis.ts';

// Tripwire: anything that reaches for the real network is recorded and fails.
// Only a test server on 127.0.0.1 is let through. It is installed before the
// script is loaded (below), so the script can't hold on to the real fetch. The
// error quotes the whole URL, key included, so the tests also see whether a
// real network error would be redacted.
const nodeFetch = globalThis.fetch;
const offline: { url: URL; init?: RequestInit }[] = [];
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== '127.0.0.1') {
    offline.push({ url, init });
    throw new Error(`tests must stay offline (tried ${url.href})`);
  }
  return nodeFetch(input, init);
};

// A machine time zone far from Los Angeles, so any time shown in the machine's
// zone instead of the place's zone fails the assertions below. The test setup
// file sets it too; it is repeated here so this file doesn't depend on it.
// vitest runs each file in its own process, so this does not leak.
process.env.TZ = 'Pacific/Auckland';

const { RECORDING_NOTE, USAGE, arriveByTomorrow, defaultRecordDir, main, nwsCoord, parseArgs, realFetch, runChecks } = await import('./check-apis.ts');
// Loading the script must not run it (it runs only as the command itself).
const exitCodeAfterImport = process.exitCode;

// The key has characters that URL encoding changes, like a real key could.
const KEY = 'FAKE+TOMTOM/KEY-FOR-TESTS';
const EMAIL = 'nobody@example.invalid';
const UA = `pretrip-tests (${EMAIL})`;
const SECRETS = [KEY, UA, EMAIL, encodeURIComponent(KEY), encodeURIComponent(UA), encodeURIComponent(EMAIL)];
const ENV = { TOMTOM_API_KEY: KEY, NWS_USER_AGENT: UA };

// Monday Dec 7 2026, 3:00 PM in Los Angeles. The arrive-by time is the next
// morning at 8:30.
const NOW = new Date('2026-12-07T23:00:00Z');
const ARRIVE_AT = '2026-12-08T08:30:00-08:00';
const HOURLY_URL = 'https://api.weather.gov/gridpoints/SEW/124,67/forecast/hourly';

type Route = 'arriveBy' | 'leaveNow' | 'geocode' | 'points' | 'hourly';
type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
type Call = { url: URL; init: RequestInit };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function routeBody(summary: Record<string, unknown> = {}) {
  return {
    formatVersion: '0.0.12',
    routes: [
      {
        summary: {
          lengthInMeters: 97100,
          travelTimeInSeconds: 3540,
          trafficDelayInSeconds: 240,
          trafficLengthInMeters: 1200,
          departureTime: '2026-12-08T07:31:00-08:00',
          arrivalTime: '2026-12-08T08:30:00-08:00',
          ...summary,
        },
        legs: [
          {
            summary: {},
            points: [
              { latitude: 47.0379, longitude: -122.9007 },
              { latitude: 47.3, longitude: -122.6 },
              { latitude: 47.6062, longitude: -122.3321 },
            ],
          },
        ],
      },
    ],
  };
}

function leaveNowBody() {
  return routeBody({
    travelTimeInSeconds: 3120,
    trafficDelayInSeconds: 180,
    departureTime: '2026-12-07T15:00:00-08:00',
    arrivalTime: '2026-12-07T15:52:00-08:00',
    noTrafficTravelTimeInSeconds: 2940,
    historicTrafficTravelTimeInSeconds: 3300,
    liveTrafficIncidentsTravelTimeInSeconds: 3120,
  });
}

function geocodeBody() {
  return {
    summary: { query: 'olympia wa', numResults: 1, totalResults: 1 },
    results: [
      {
        type: 'Geography',
        matchConfidence: { score: 1 },
        address: { freeformAddress: 'Olympia, WA' },
        position: { lat: 47.03787, lon: -122.9007 },
      },
    ],
  };
}

function pointsBody(forecastHourly = HOURLY_URL) {
  return {
    properties: {
      gridId: 'SEW',
      gridX: 124,
      gridY: 67,
      forecastHourly,
      timeZone: 'America/Los_Angeles',
    },
  };
}

function period(start: string, end: string, over: Record<string, unknown> = {}) {
  return {
    startTime: start,
    endTime: end,
    temperature: 45,
    temperatureUnit: 'F',
    probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 20 },
    windSpeed: '5 mph',
    windDirection: 'S',
    shortForecast: 'Mostly Cloudy',
    ...over,
  };
}

function hourlyBody(periods?: unknown[]) {
  return {
    properties: {
      updateTime: '2026-12-07T20:00:00+00:00',
      periods: periods ?? [
        period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00'),
        period('2026-12-08T07:00:00-08:00', '2026-12-08T08:00:00-08:00', {
          temperature: 36,
          probabilityOfPrecipitation: { value: 40 },
          shortForecast: 'Chance Light Rain',
        }),
        period('2026-12-08T08:00:00-08:00', '2026-12-08T09:00:00-08:00', {
          temperature: 38,
          probabilityOfPrecipitation: { value: 60 },
          windSpeed: '10 mph',
          windDirection: 'SW',
          shortForecast: 'Light Rain',
        }),
      ],
    },
  };
}

const DEFAULTS: Record<Route, Handler> = {
  arriveBy: () => json(routeBody()),
  leaveNow: () => json(leaveNowBody()),
  geocode: () => json(geocodeBody()),
  points: () => json(pointsBody()),
  hourly: () => json(hourlyBody()),
};

function classify(url: URL): Route | undefined {
  if (url.origin === 'https://api.tomtom.com') {
    if (url.pathname.startsWith('/routing/1/calculateRoute/')) {
      return url.searchParams.has('arriveAt') ? 'arriveBy' : 'leaveNow';
    }
    if (url.pathname.startsWith('/search/2/geocode/')) return 'geocode';
  }
  if (url.origin === 'https://api.weather.gov') {
    if (url.pathname.startsWith('/points/')) return 'points';
    if (url.href === HOURLY_URL) return 'hourly';
  }
  return undefined;
}

function fakeApi(over: Partial<Record<Route, Handler>> = {}) {
  const calls: Call[] = [];
  const fetch = async (url: URL, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const route = classify(url);
    if (!route) throw new Error(`test fake: unexpected request to ${url.origin}${url.pathname}`);
    return (over[route] ?? DEFAULTS[route])(url, init);
  };
  return { fetch, calls };
}

async function run(
  opts: {
    env?: Record<string, string | undefined>;
    over?: Partial<Record<Route, Handler>>;
    save?: Deps['save'];
    timeoutMs?: number;
  } = {},
) {
  const api = fakeApi(opts.over);
  const lines: string[] = [];
  const summary = await runChecks({
    env: opts.env ?? ENV,
    fetch: api.fetch,
    now: () => NOW,
    print: (line) => lines.push(line),
    // 'timeoutMs' in opts with undefined leaves the script's own default.
    timeoutMs: 'timeoutMs' in opts ? opts.timeoutMs : 2000,
    save: opts.save,
  });
  return { summary, lines, output: lines.join('\n'), calls: api.calls };
}

function assertNoSecrets(text: string) {
  const lower = text.toLowerCase();
  for (const secret of SECRETS) {
    assert.ok(!lower.includes(secret.toLowerCase()), `a secret reached the text: ${secret}`);
  }
}

// The status line of one check, e.g. "OK      TomTom route, leave now (12 ms)".
function statusOf(output: string, name: string): string {
  const line = output.split('\n').find((l) => /^(OK|FAILED) /.test(l) && l.includes(name));
  assert.ok(line, `no status line for ${name}`);
  return line;
}

function headerOf(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

// A request that never answers, but gives up when its signal fires, the way
// Node's fetch does.
const hang: Handler = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });

describe('arriveByTomorrow', () => {
  const cases: [string, string, string][] = [
    ['an ordinary afternoon', '2026-12-07T23:00:00Z', '2026-12-08T08:30:00-08:00'],
    ['the day before daylight saving time starts', '2026-03-07T20:00:00Z', '2026-03-08T08:30:00-07:00'],
    ['late evening before daylight saving time starts', '2026-03-08T07:30:00Z', '2026-03-08T08:30:00-07:00'],
    ['the day before daylight saving time ends', '2026-10-31T19:00:00Z', '2026-11-01T08:30:00-08:00'],
    ['late evening before daylight saving time ends', '2026-11-01T06:30:00Z', '2026-11-01T08:30:00-08:00'],
    ['the last day of the year', '2026-12-31T20:00:00Z', '2027-01-01T08:30:00-08:00'],
    ['just after midnight', '2026-12-08T08:05:00Z', '2026-12-09T08:30:00-08:00'],
    ['just after midnight in summer time', '2026-07-15T07:30:00Z', '2026-07-16T08:30:00-07:00'],
    ['just after midnight on the day daylight saving time ends', '2026-11-01T07:30:00Z', '2026-11-02T08:30:00-08:00'],
  ];
  for (const [name, now, expected] of cases) {
    test(name, () => {
      assert.equal(arriveByTomorrow(new Date(now)), expected);
    });
  }

  test('gives the same answer whatever time zone the machine is in', () => {
    const saved = process.env.TZ;
    const answers = new Set<string>();
    const offsets = new Set<number>();
    try {
      for (const tz of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles', 'Pacific/Auckland']) {
        process.env.TZ = tz;
        offsets.add(new Date('2026-03-08T07:30:00Z').getTimezoneOffset());
        answers.add(arriveByTomorrow(new Date('2026-03-08T07:30:00Z')));
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
    assert.ok(offsets.size > 1, 'changing TZ had no effect, so this test proves nothing');
    assert.deepEqual([...answers], ['2026-03-08T08:30:00-07:00']);
  });
});

describe('a run where both APIs answer', () => {
  test('passes all five checks and prints the fields the app will use', async () => {
    const { summary, output } = await run();
    assert.deepEqual(summary, { passed: 5, total: 5 });
    for (const expected of [
      'pretrip API check, Mon, Dec 7, 3:00 PM PST',
      'departs  Tue, Dec 8, 7:31 AM PST (departureTime 2026-12-08T07:31:00-08:00)',
      'arrives  Tue, Dec 8, 8:30 AM PST (arrivalTime 2026-12-08T08:30:00-08:00)',
      'travel 59 min, traffic delay 4 min, 97.1 km, 3 route points',
      'travel 52 min, traffic delay 3 min',
      'no traffic 49 min, historic 55 min, live incidents 52 min',
      'Olympia, WA (Geography), 47.038, -122.901, confidence 1',
      'grid SEW 124,67, time zone America/Los_Angeles',
      '45 F, rain 20%, wind 5 mph S, Mostly Cloudy',
      '38 F, rain 60%, wind 10 mph SW, Light Rain',
      '5 of 5 checks passed.',
    ]) {
      assert.ok(output.includes(expected), `missing from output: ${expected}\n---\n${output}`);
    }
  });

  test('asks TomTom for the arrive-by time with nothing that conflicts with it', async () => {
    const { calls } = await run();
    const arriveBy = calls.find((c) => c.url.searchParams.has('arriveAt'));
    assert.ok(arriveBy);
    assert.equal(arriveBy.url.searchParams.get('arriveAt'), ARRIVE_AT);
    assert.equal(arriveBy.url.searchParams.get('traffic'), 'true');
    assert.equal(arriveBy.url.searchParams.has('departAt'), false);
    assert.equal(arriveBy.url.searchParams.has('computeTravelTimeFor'), false);
    assert.ok(arriveBy.url.pathname.includes('/47.0379,-122.9007:47.6062,-122.3321/'));

    const leaveNow = calls.filter((c) => c.url.pathname.startsWith('/routing/1/calculateRoute/') && !c.url.searchParams.has('arriveAt'));
    assert.equal(leaveNow.length, 1);
    const [only] = leaveNow;
    assert.ok(only);
    assert.equal(only.url.searchParams.has('departAt'), false);
    assert.equal(only.url.searchParams.get('computeTravelTimeFor'), 'all');
  });

  test('a refused TomTom arrival is not used to pick the forecast hour', async () => {
    // 7:30 is an hour before the requested 8:30, so the route check fails. The
    // forecast must then use the requested 8:30 (38 F), not 7:30 (36 F).
    const { output } = await run({
      over: {
        arriveBy: () =>
          json(routeBody({ departureTime: '2026-12-08T06:31:00-08:00', arrivalTime: '2026-12-08T07:30:00-08:00' })),
      },
    });
    assert.ok(statusOf(output, 'TomTom route, arrive by').startsWith('FAILED'), output);
    assert.ok(output.includes('arrival  Tue, Dec 8, 8:00 AM PST: 38 F'), output);
    assert.ok(output.includes('(the hour of the requested time)'), output);
  });

  test("uses TomTom's arrival, not the requested time, when they fall in different hours", async () => {
    // TomTom arrives at 8:27 (3 minutes early, accepted). That is in the 7:28
    // period (31 F); the requested 8:30 would be in the 8:28 period (33 F).
    const { output } = await run({
      over: {
        arriveBy: () =>
          json(routeBody({ departureTime: '2026-12-08T07:28:00-08:00', arrivalTime: '2026-12-08T08:27:00-08:00' })),
        hourly: () =>
          json(
            hourlyBody([
              period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00'),
              period('2026-12-08T07:28:00-08:00', '2026-12-08T08:28:00-08:00', { temperature: 31 }),
              period('2026-12-08T08:28:00-08:00', '2026-12-08T09:28:00-08:00', { temperature: 33 }),
            ]),
          ),
      },
    });
    assert.ok(statusOf(output, 'TomTom route, arrive by').startsWith('OK'), output);
    assert.ok(output.includes("arrival  Tue, Dec 8, 7:28 AM PST: 31 F"), output);
    assert.ok(output.includes("(the hour of TomTom's arrival)"), output);
  });

  test('picks the later period when the arrival is exactly on an hour boundary', async () => {
    const { output } = await run({
      over: {
        arriveBy: () =>
          json(routeBody({ departureTime: '2026-12-08T07:28:00-08:00', arrivalTime: '2026-12-08T08:26:00-08:00' })),
        hourly: () =>
          json(
            hourlyBody([
              period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00'),
              period('2026-12-08T07:26:00-08:00', '2026-12-08T08:26:00-08:00', { temperature: 31 }),
              period('2026-12-08T08:26:00-08:00', '2026-12-08T09:26:00-08:00', { temperature: 33 }),
            ]),
          ),
      },
    });
    assert.ok(statusOf(output, 'NWS hourly forecast').startsWith('OK'), output);
    assert.ok(output.includes('arrival  Tue, Dec 8, 8:26 AM PST: 33 F'), output);
  });

  test('sends the User-Agent only to NWS and the key only to TomTom', async () => {
    const { calls } = await run();
    assert.equal(calls.length, 5);
    // Everything a request sends, decoded and encoded: the URL, each query
    // value and each header value.
    const sent = ({ url, init }: Call) =>
      [url.href, decodeURIComponent(url.pathname), ...url.searchParams.values(), ...new Headers(init.headers).values()].join('\n').toLowerCase();
    const keyForms = [KEY, encodeURIComponent(KEY)].map((s) => s.toLowerCase());
    const uaForms = [UA, EMAIL, encodeURIComponent(UA), encodeURIComponent(EMAIL)].map((s) => s.toLowerCase());
    for (const call of calls) {
      const text = sent(call);
      if (call.url.origin === 'https://api.weather.gov') {
        assert.equal(headerOf(call.init, 'user-agent'), UA);
        for (const form of keyForms) assert.ok(!text.includes(form), `the key went to NWS: ${call.url.pathname}`);
      } else {
        assert.equal(call.url.origin, 'https://api.tomtom.com');
        assert.equal(call.url.searchParams.get('key'), KEY);
        for (const form of uaForms) assert.ok(!text.includes(form), `the User-Agent went to TomTom: ${call.url.pathname}`);
      }
    }
    const hourly = calls.find((c) => c.url.pathname.includes('/forecast/hourly'));
    assert.equal(hourly?.url.href, HOURLY_URL);
    // NWS redirects a point with more than 4 decimals, and redirects are refused.
    const points = calls.find((c) => c.url.pathname.startsWith('/points/'));
    assert.equal(points?.url.pathname, '/points/47.6062,-122.3321');
  });

  test('refuses redirects and sets a timeout on every request', async () => {
    const { calls } = await run();
    assert.equal(calls.length, 5);
    for (const { init } of calls) {
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  test('records each response when asked to', async () => {
    const saved = new Map<string, string>();
    const { summary } = await run({ save: async (name, text) => void saved.set(name, text) });
    assert.equal(summary.passed, 5);
    assert.deepEqual([...saved.keys()].sort(), [
      'nws-forecast-hourly.json',
      'nws-points.json',
      'tomtom-geocode.json',
      'tomtom-route-arrive-by.json',
      'tomtom-route-leave-now.json',
    ]);
    assert.deepEqual(JSON.parse(saved.get('nws-points.json') ?? ''), pointsBody());
  });
});

describe('secrets never reach the output or a recording', () => {
  test('on a run where everything passes', async () => {
    const { output } = await run();
    assertNoSecrets(output);
  });

  test('when TomTom echoes the key in an error', async () => {
    const { output } = await run({
      over: {
        arriveBy: () =>
          json({ errorText: `Key ${KEY} is not valid`, detailedError: { code: 'Forbidden', message: `Key ${KEY} is not valid` } }, 403),
      },
    });
    assert.ok(statusOf(output, 'TomTom route, arrive by').includes('HTTP 403: Key [redacted] is not valid'), output);
    assertNoSecrets(output);
  });

  test('when NWS echoes the User-Agent or the email in an error', async () => {
    const { output } = await run({
      over: {
        points: () => json({ title: 'Bad request', detail: `Rejected ${UA} for ${EMAIL}`, status: 400 }, 400),
      },
    });
    assert.ok(statusOf(output, 'NWS point lookup').includes('HTTP 400: Rejected [redacted] for [redacted]'), output);
    assertNoSecrets(output);
  });

  // Secrets with regex metacharacters: a plus-addressed email, a phone number in
  // the User-Agent, and a key with . + * and (.
  for (const [name, env] of [
    ['a plus-addressed email', { TOMTOM_API_KEY: KEY, NWS_USER_AGENT: 'pretrip (ops+pretrip@example.invalid)' }],
    ['a phone number in the User-Agent', { TOMTOM_API_KEY: KEY, NWS_USER_AGENT: 'pretrip-tests (+1 555 0100)' }],
    ['a key with regex characters', { TOMTOM_API_KEY: 'key.with+regex*chars(', NWS_USER_AGENT: UA }],
  ] as const) {
    test(`when the secret is ${name}`, async () => {
      const secrets = [env.TOMTOM_API_KEY, env.NWS_USER_AGENT];
      const { output } = await run({
        env,
        over: {
          arriveBy: () => json({ errorText: `bad key ${env.TOMTOM_API_KEY}` }, 403),
          points: () => json({ detail: `bad agent ${env.NWS_USER_AGENT} ${env.NWS_USER_AGENT.match(/\S+@\S+/)?.[0] ?? ''}` }, 400),
        },
      });
      assert.ok(statusOf(output, 'TomTom route, arrive by').includes('HTTP 403: bad key [redacted]'), output);
      assert.ok(statusOf(output, 'NWS point lookup').includes('HTTP 400: bad agent [redacted]'), output);
      for (const secret of secrets) assert.ok(!output.includes(secret), `a secret reached the output: ${secret}`);
      assert.ok(!output.includes('ops+pretrip@'), output);
    });
  }

  test('when an echo changes the letter case or URL-encodes it', async () => {
    const { output } = await run({
      over: {
        geocode: () => json({ errorText: `bad key ${KEY.toLowerCase()}` }, 403),
        points: () => new Response(`<html>${encodeURIComponent(UA)} ${encodeURIComponent(EMAIL).toUpperCase()}</html>`, { status: 500 }),
      },
    });
    assert.ok(statusOf(output, 'TomTom geocode').includes('HTTP 403: bad key [redacted]'), output);
    assert.ok(statusOf(output, 'NWS point lookup').includes('HTTP 500: <html>[redacted] [redacted]</html>'), output);
    assertNoSecrets(output);
  });

  test('when an echo crosses the point where a long message is cut', async () => {
    // The detail is cut at 160 characters. A secret that starts just before the
    // cut must not reach the output in part either.
    const assertNoPieces = (text: string, secret: string) => {
      for (let i = 0; i + 8 <= secret.length; i += 1) {
        const piece = secret.slice(i, i + 8).toLowerCase();
        assert.ok(!text.toLowerCase().includes(piece), `part of a secret reached the output: ${piece}`);
      }
    };
    for (let at = 140; at < 160; at += 1) {
      const around = (secret: string) => `${'x'.repeat(at)}${secret}${'y'.repeat(500 - at - secret.length)}`;
      const { output } = await run({
        over: {
          arriveBy: () => json({ errorText: around(KEY) }, 403),
          points: () => json({ title: 'Bad request', detail: around(EMAIL) }, 400),
        },
      });
      assert.ok(statusOf(output, 'TomTom route, arrive by').includes('HTTP 403: xxx'), output);
      assert.ok(statusOf(output, 'NWS point lookup').includes('HTTP 400: xxx'), output);
      assertNoPieces(output, KEY);
      assertNoPieces(output, EMAIL);
    }
  });

  test('when a network error message carries the request URL', async () => {
    const { output } = await run({
      over: {
        leaveNow: (url) => {
          const cause = Object.assign(new Error(`connect ECONNREFUSED ${url.href}`), { code: 'ECONNREFUSED' });
          throw new TypeError(`fetch failed for ${url.href}`, { cause });
        },
      },
    });
    const status = statusOf(output, 'TomTom route, leave now');
    assert.ok(status.startsWith('FAILED') && status.includes('ECONNREFUSED'), output);
    assert.ok(status.includes('network error: fetch failed for https://api.tomtom.com/') && status.includes('key=[redacted]'), status);
    assertNoSecrets(output);
  });

  test('when the key shows up in a URL in query-string form', async () => {
    // A space becomes + and ! ( ) become %21 %28 %29 in a query string, which
    // encodeURIComponent writes differently.
    const oddKey = 'FAKE KEY(1)!';
    const { output } = await run({
      env: { TOMTOM_API_KEY: oddKey, NWS_USER_AGENT: UA },
      over: {
        leaveNow: (url) => {
          throw new TypeError(`fetch failed for ${url.href}`);
        },
      },
    });
    const status = statusOf(output, 'TomTom route, leave now');
    assert.ok(status.includes('key=[redacted]'), status);
    assert.ok(!output.toLowerCase().includes('fake+key'), output);
  });

  test('when a contact written as mailto: is echoed as a bare address', async () => {
    const { output } = await run({
      env: { TOMTOM_API_KEY: KEY, NWS_USER_AGENT: 'pretrip mailto:me@example.invalid.' },
      over: { points: () => json({ detail: 'contact me@example.invalid please' }, 400) },
    });
    assert.ok(statusOf(output, 'NWS point lookup').includes('HTTP 400: contact [redacted] please'), output);
  });

  // Contacts of other shapes, each echoed on its own by NWS.
  for (const [name, ua, echoed] of [
    ['a short email', 'pretrip (a@b.io)', 'a@b.io'],
    ['an email with dots before the @ and a longer domain', 'pretrip (first.last@mail.example.org)', 'first.last@mail.example.org'],
    ['a User-Agent with two spaces in a row, echoed word for word', 'pretrip-tests  (+1 555 0100)', 'pretrip-tests  (+1 555 0100)'],
  ] as const) {
    test(`when the contact is ${name}`, async () => {
      const { output } = await run({
        env: { TOMTOM_API_KEY: KEY, NWS_USER_AGENT: ua },
        over: { points: () => json({ detail: `contact ${echoed} please` }, 400) },
      });
      assert.ok(statusOf(output, 'NWS point lookup').includes('HTTP 400: contact [redacted] please'), output);
    });
  }

  test('in a recording, when the User-Agent has a non-ASCII name', async () => {
    // Redaction must run before the recording is escaped to ASCII, or the
    // escaped name no longer matches. Built from code points to keep this file ASCII.
    const ua = `pretrip (Zo${String.fromCodePoint(0xeb)} Example, zoe@example.invalid)`;
    const saved = new Map<string, string>();
    await run({
      env: { TOMTOM_API_KEY: KEY, NWS_USER_AGENT: ua },
      save: async (name, text) => void saved.set(name, text),
      over: { points: () => json({ ...pointsBody(), echo: ua }) },
    });
    const text = saved.get('nws-points.json') ?? '';
    assert.ok(text.includes('"echo": "[redacted]"'), text);
    assert.ok(!text.includes('Example') && !text.toLowerCase().includes('00eb'), text);
  });

  test('in a recording, when JSON escaping changes the User-Agent', async () => {
    const quotedUa = 'pretrip "t" (+1 555 0100)';
    const saved = new Map<string, string>();
    await run({
      env: { TOMTOM_API_KEY: KEY, NWS_USER_AGENT: quotedUa },
      save: async (name, text) => void saved.set(name, text),
      over: { points: () => json({ ...pointsBody(), echo: quotedUa }) },
    });
    const text = saved.get('nws-points.json') ?? '';
    assert.ok(text.includes('"echo": "[redacted]"'), text);
    assert.ok(!text.includes('555 0100'), text);
  });

  test('in recorded responses', async () => {
    const saved = new Map<string, string>();
    await run({
      save: async (name, text) => void saved.set(name, text),
      over: {
        geocode: () => json({ ...geocodeBody(), summary: { query: `echo ${KEY}` } }),
        points: () => json({ ...pointsBody(), echo: UA }),
      },
    });
    assert.equal(saved.size, 5);
    for (const text of saved.values()) {
      assertNoSecrets(text);
      JSON.parse(text);
    }
    assert.ok(saved.get('tomtom-geocode.json')?.includes('echo [redacted]'));
  });
});

describe('recordings', () => {
  test('are plain ASCII, with every other character escaped, and parse back to the same data', async () => {
    const c = (...points: number[]) => String.fromCodePoint(...points);
    const odd = `del${c(0x7f)} c1${c(0x9b)} rlo${c(0x202e)} iso${c(0x2067)} deg${c(0xb0)} emoji${c(0x1f327)}`;
    const body = { ...pointsBody(), note: odd };
    const saved = new Map<string, string>();
    await run({ save: async (name, text) => void saved.set(name, text), over: { points: () => json(body) } });
    const text = saved.get('nws-points.json') ?? '';
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0;
      assert.ok(ch === '\n' || (cp >= 0x20 && cp <= 0x7e), `U+${cp.toString(16)} is in a recording`);
    }
    assert.deepEqual(JSON.parse(text), body);
  });
});

describe('a missing setting', () => {
  for (const value of [undefined, '']) {
    test(`TOMTOM_API_KEY ${value === undefined ? 'absent' : 'empty'}: no TomTom request, NWS still checked`, async () => {
      const { summary, output, calls } = await run({ env: { NWS_USER_AGENT: UA, TOMTOM_API_KEY: value } });
      assert.equal(calls.filter((c) => c.url.origin === 'https://api.tomtom.com').length, 0);
      for (const name of ['TomTom route, arrive by', 'TomTom route, leave now', 'TomTom geocode']) {
        assert.ok(statusOf(output, name).includes('TOMTOM_API_KEY is not set'), output);
      }
      assert.deepEqual(summary, { passed: 2, total: 5 });
    });

    test(`NWS_USER_AGENT ${value === undefined ? 'absent' : 'empty'}: no NWS request, TomTom still checked`, async () => {
      const { summary, output, calls } = await run({ env: { TOMTOM_API_KEY: KEY, NWS_USER_AGENT: value } });
      assert.equal(calls.filter((c) => c.url.origin === 'https://api.weather.gov').length, 0);
      assert.ok(statusOf(output, 'NWS point lookup').includes('NWS_USER_AGENT is not set'), output);
      assert.ok(statusOf(output, 'NWS hourly forecast').startsWith('FAILED'), output);
      assert.deepEqual(summary, { passed: 3, total: 5 });
    });
  }
});

describe('one source failing does not stop the others', () => {
  test('a request that never answers times out, and its signal fires', { timeout: 5000 }, async () => {
    const { summary, output, calls } = await run({ timeoutMs: 250, over: { arriveBy: hang } });
    assert.ok(statusOf(output, 'TomTom route, arrive by').includes('timed out after 0.25 s'), output);
    // The signal handed to fetch must fire, or a real socket would stay open.
    const arriveBy = calls.find((c) => c.url.searchParams.has('arriveAt'));
    assert.equal(arriveBy?.init.signal?.aborted, true);
    assert.deepEqual(summary, { passed: 4, total: 5 });
    // With no TomTom arrival, the forecast is read for the requested time.
    assert.ok(output.includes('arrival  Tue, Dec 8, 8:00 AM PST: 38 F'), output);
    assert.ok(output.includes('(the hour of the requested time)'), output);
  });

  test('a fetch that ignores its signal still times out', { timeout: 5000 }, async () => {
    const { summary, output } = await run({ timeoutMs: 250, over: { leaveNow: () => new Promise<Response>(() => {}) } });
    assert.ok(statusOf(output, 'TomTom route, leave now').includes('timed out after 0.25 s'), output);
    assert.deepEqual(summary, { passed: 4, total: 5 });
  });

  test('without a timeout given, a request gives up after the 5 second default', { timeout: 10000 }, async () => {
    const { output } = await run({ timeoutMs: undefined, over: { geocode: hang } });
    assert.ok(statusOf(output, 'TomTom geocode').includes('timed out after 5 s'), output);
  });

  test('a response body that never finishes times out', { timeout: 5000 }, async () => {
    const { summary, output } = await run({
      timeoutMs: 250,
      over: {
        leaveNow: () =>
          new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"routes":')) }), {
            status: 200,
          }),
      },
    });
    assert.ok(statusOf(output, 'TomTom route, leave now').includes('timed out'), output);
    assert.deepEqual(summary, { passed: 4, total: 5 });
  });

  test('the hourly forecast is skipped when the point lookup fails', async () => {
    const { summary, output, calls } = await run({ over: { points: () => json({ title: 'Down' }, 503) } });
    assert.ok(statusOf(output, 'NWS hourly forecast').includes('needs the NWS point lookup'), output);
    assert.equal(calls.filter((c) => c.url.pathname.includes('/forecast/hourly')).length, 0);
    assert.deepEqual(summary, { passed: 3, total: 5 });
  });
});

describe('unexpected responses are refused', () => {
  const routeCases: [string, Record<string, unknown>, string][] = [
    ['a travel time that is not a number', { travelTimeInSeconds: '3540' }, 'routes[0].summary.travelTimeInSeconds is not a number'],
    ['a departure time with no offset', { departureTime: '2026-12-08T07:31:00' }, 'routes[0].summary.departureTime is not a date-time with an offset'],
    ['an arrival time that is not a date', { arrivalTime: 'soon' }, 'routes[0].summary.arrivalTime is not a date-time with an offset'],
    ['an arrival more than 5 minutes from the requested time', { arrivalTime: '2026-12-08T08:36:00-08:00' }, 'is 6 min from the requested'],
    ['an arrival 5 minutes 30 seconds from the requested time', { arrivalTime: '2026-12-08T08:35:30-08:00' }, 'is 6 min from the requested'],
    ['an arrival time that only looks like a date', { arrivalTime: '2026-13-45T25:61:00-08:00' }, 'routes[0].summary.arrivalTime is not a date-time with an offset'],
  ];
  for (const [name, summary, message] of routeCases) {
    test(`TomTom route: ${name}`, async () => {
      const { output } = await run({ over: { arriveBy: () => json(routeBody(summary)) } });
      const status = statusOf(output, 'TomTom route, arrive by');
      assert.ok(status.startsWith('FAILED') && status.includes(message), output);
    });
  }

  test('TomTom route: an arrival exactly 5 minutes off is accepted', async () => {
    const { output } = await run({ over: { arriveBy: () => json(routeBody({ arrivalTime: '2026-12-08T08:25:00-08:00' })) } });
    assert.ok(statusOf(output, 'TomTom route, arrive by').startsWith('OK'), output);
  });

  test('TomTom route: no routes', async () => {
    const { output } = await run({ over: { leaveNow: () => json({ routes: [] }) } });
    assert.ok(statusOf(output, 'TomTom route, leave now').includes('routes is not a non-empty list'), output);
  });

  test('TomTom geocode: no results', async () => {
    const { output } = await run({ over: { geocode: () => json({ summary: {}, results: [] }) } });
    assert.ok(statusOf(output, 'TomTom geocode').includes('results is not a non-empty list'), output);
  });

  test('a 200 response that is not JSON', async () => {
    const { output } = await run({ over: { geocode: () => new Response('<html>hello</html>', { status: 200 }) } });
    assert.ok(statusOf(output, 'TomTom geocode').includes('was not JSON'), output);
  });

  test('NWS hourly: a period with no temperature', async () => {
    const { output } = await run({
      over: { hourly: () => json(hourlyBody([period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00', { temperature: null })])) },
    });
    assert.ok(statusOf(output, 'NWS hourly forecast').includes('temperature is not a number'), output);
  });

  test('NWS hourly: no period covers the arrival', async () => {
    const { output } = await run({
      over: { hourly: () => json(hourlyBody([period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00')])) },
    });
    assert.ok(statusOf(output, 'NWS hourly forecast').includes('no hourly period covers the arrival'), output);
  });

  test('NWS hourly: no period covers the current time', async () => {
    const { output } = await run({
      over: { hourly: () => json(hourlyBody([period('2026-12-08T08:00:00-08:00', '2026-12-08T09:00:00-08:00')])) },
    });
    assert.ok(statusOf(output, 'NWS hourly forecast').includes('no hourly period covers the current time'), output);
  });

  test('NWS hourly: a rain chance that is not a number', async () => {
    const { output } = await run({
      over: {
        hourly: () =>
          json(hourlyBody([period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00', { probabilityOfPrecipitation: { value: '20' } })])),
      },
    });
    assert.ok(statusOf(output, 'NWS hourly forecast').includes('probabilityOfPrecipitation.value is not a number'), output);
  });

  test('NWS hourly: a rain chance that is null or missing is shown as n/a', async () => {
    const { output } = await run({
      over: {
        hourly: () =>
          json(
            hourlyBody([
              period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00', { probabilityOfPrecipitation: { value: null } }),
              period('2026-12-08T08:00:00-08:00', '2026-12-08T09:00:00-08:00', { probabilityOfPrecipitation: undefined }),
            ]),
          ),
      },
    });
    assert.ok(statusOf(output, 'NWS hourly forecast').startsWith('OK'), output);
    assert.ok(output.includes('now      Mon, Dec 7, 3:00 PM PST: 45 F, rain n/a,'), output);
    assert.ok(output.includes('arrival  Tue, Dec 8, 8:00 AM PST: 45 F, rain n/a,'), output);
  });

  test('NWS hourly: a period end time with no offset', async () => {
    const { output } = await run({
      over: { hourly: () => json(hourlyBody([period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00')])) },
    });
    assert.ok(statusOf(output, 'NWS hourly forecast').includes('properties.periods[0].endTime is not a date-time with an offset'), output);
  });

  test('NWS hourly: a temperature unit that is not a string', async () => {
    const { output } = await run({
      over: { hourly: () => json(hourlyBody([period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00', { temperatureUnit: 7 })])) },
    });
    assert.ok(statusOf(output, 'NWS hourly forecast').includes('temperatureUnit is not a string'), output);
  });

  test('NWS hourly: a temperature too large to be a finite number', async () => {
    // JSON.parse reads 1e999 as Infinity.
    const body = JSON.stringify(hourlyBody([period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00', { temperature: 12345 })])).replace(
      '12345',
      '1e999',
    );
    const { output } = await run({ over: { hourly: () => new Response(body, { status: 200 }) } });
    assert.ok(statusOf(output, 'NWS hourly forecast').includes('temperature is not a number'), output);
  });

  test('TomTom route: a summary that is null', async () => {
    const { output } = await run({ over: { leaveNow: () => json({ routes: [{ summary: null, legs: [] }] }) } });
    assert.ok(statusOf(output, 'TomTom route, leave now').includes('routes[0].summary is not an object'), output);
  });

  test('NWS points: a forecast URL that is not a URL', async () => {
    const { output } = await run({ over: { points: () => json(pointsBody('not a url')) } });
    assert.ok(statusOf(output, 'NWS point lookup').includes('properties.forecastHourly is not a URL'), output);
  });

  test('TomTom route: a summary that is a list', async () => {
    const { output } = await run({ over: { leaveNow: () => json({ routes: [{ summary: [], legs: [] }] }) } });
    assert.ok(statusOf(output, 'TomTom route, leave now').includes('routes[0].summary is not an object'), output);
  });

  for (const elsewhere of [
    'https://example.invalid/gridpoints/SEW/124,67/forecast/hourly',
    'http://api.weather.gov/gridpoints/SEW/124,67/forecast/hourly',
    'https://api.weather.gov.example.invalid/gridpoints/SEW/124,67/forecast/hourly',
    'https://api.weather.gov:8443/gridpoints/SEW/124,67/forecast/hourly',
    'https://api.tomtom.com/gridpoints/SEW/124,67/forecast/hourly',
  ]) {
    test(`NWS: a forecast URL off api.weather.gov is not called (${new URL(elsewhere).origin})`, async () => {
      const { output, calls } = await run({ over: { points: () => json(pointsBody(elsewhere)) } });
      assert.ok(statusOf(output, 'NWS hourly forecast').includes('refused to call'), output);
      assert.equal(calls.filter((c) => c.url.pathname.includes('/forecast/hourly')).length, 0);
    });
  }
});

describe('printed text', () => {
  test('control characters and direction marks from an API are removed', async () => {
    // Every code point of every range, built from numbers so the source file
    // itself stays plain ASCII: C0 controls (escape, backspace, carriage return,
    // line feed...), DEL and C1 controls, the LRM and RLM marks, the embedding
    // and override marks, and the isolate marks.
    // Unicode Cc, then all 12 Bidi_Control code points (taken from the Unicode
    // property list, not from the code under test).
    const ranges: [number, number][] = [
      [0x00, 0x1f],
      [0x7f, 0x9f],
      [0x061c, 0x061c],
      [0x200e, 0x200f],
      [0x202a, 0x202e],
      [0x2066, 0x2069],
    ];
    const all: number[] = ranges.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i));
    const hostile = `Rain${String.fromCodePoint(...all)}FAKE OK`;
    const banned = (cp: number) => ranges.some(([from, to]) => cp >= from && cp <= to);
    const { output } = await run({
      over: {
        hourly: () =>
          json(
            hourlyBody([
              period('2026-12-07T15:00:00-08:00', '2026-12-07T16:00:00-08:00', { shortForecast: hostile }),
              period('2026-12-08T08:00:00-08:00', '2026-12-08T09:00:00-08:00'),
            ]),
          ),
      },
    });
    for (const ch of output.replaceAll('\n', '')) {
      assert.ok(!banned(ch.codePointAt(0) ?? 0), `U+${ch.codePointAt(0)?.toString(16)} reached the output`);
    }
    assert.ok(!output.split('\n').some((l) => l.startsWith('FAKE OK')), output);
    // Each removed character becomes one space, so nothing else was lost.
    assert.ok(output.includes(`Rain${' '.repeat(all.length)}FAKE OK`), output);
  });

  test('an HTTP error shows the API message, shortened', async () => {
    const long = 'x'.repeat(500);
    const { output } = await run({
      over: {
        arriveBy: () => json({ detailedError: { code: 'BAD_INPUT', message: 'Invalid arriveAt' } }, 400),
        geocode: () => json({ errorText: long }, 400),
      },
    });
    assert.ok(statusOf(output, 'TomTom route, arrive by').includes('HTTP 400: Invalid arriveAt'), output);
    const geocode = statusOf(output, 'TomTom geocode');
    assert.ok(geocode.endsWith(`HTTP 400: ${'x'.repeat(160)}...`), geocode);
  });
});

describe('the command line', () => {
  // Always records into a throwaway temp folder (unless a test gives its own),
  // so even a broken build can never write into the repo.
  async function cli(argv: string[], env: Record<string, string | undefined> = {}, opts: Parameters<typeof main>[3] = {}) {
    const log: string[] = [];
    const error: string[] = [];
    const parent = await mkdtemp(path.join(tmpdir(), 'pretrip-cli-'));
    try {
      const code = await main(argv, env, { log: (l) => log.push(l), error: (l) => error.push(l) }, { recordDir: path.join(parent, 'recorded'), ...opts });
      return { code, log, error };
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  }

  // A fresh folder in the system temp folder for each recording test.
  async function withRecordDir(fn: (dir: string) => Promise<void>) {
    const parent = await mkdtemp(path.join(tmpdir(), 'pretrip-check-'));
    try {
      await fn(path.join(parent, 'recorded'));
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  }

  test('exits 0 when every check passes, and records nothing unless asked', async () => {
    await withRecordDir(async (dir) => {
      const { code, log, error } = await cli([], ENV, { fetch: fakeApi().fetch, now: () => NOW, recordDir: dir });
      assert.equal(code, 0);
      assert.ok(log.includes('5 of 5 checks passed.'), log.join('\n'));
      assert.ok(!log.includes(RECORDING_NOTE));
      assert.deepEqual(error, []);
      await assert.rejects(readdir(dir), { code: 'ENOENT' });
    });
  });

  test('--save records every response and says so', async () => {
    await withRecordDir(async (dir) => {
      const { code, log } = await cli(['--save'], ENV, { fetch: fakeApi().fetch, now: () => NOW, recordDir: dir });
      assert.equal(code, 0);
      assert.equal(log[0], RECORDING_NOTE);
      assert.deepEqual((await readdir(dir)).sort(), [
        'nws-forecast-hourly.json',
        'nws-points.json',
        'tomtom-geocode.json',
        'tomtom-route-arrive-by.json',
        'tomtom-route-leave-now.json',
      ]);
    });
  });

  test('exits 1 when only some checks pass', async () => {
    const { code, log } = await cli([], { TOMTOM_API_KEY: KEY }, { fetch: fakeApi().fetch, now: () => NOW });
    assert.equal(code, 1);
    assert.ok(log.includes('3 of 5 checks passed.'), log.join('\n'));
  });

  test("uses Node's fetch with redirects refused and a timeout", async () => {
    // No fetch given, so main uses the real one, which the tripwire records
    // and stops before anything leaves the machine.
    offline.length = 0;
    const { code, log } = await cli([], ENV);
    assert.equal(code, 1);
    assert.ok(log.includes('0 of 5 checks passed.'), log.join('\n'));
    assert.deepEqual(
      offline.map((c) => c.url.origin),
      ['https://api.tomtom.com', 'https://api.tomtom.com', 'https://api.tomtom.com', 'https://api.weather.gov'],
    );
    for (const { init } of offline) {
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal instanceof AbortSignal);
    }
    // The tripwire's error quotes the URL with the key, as a real network error could.
    assert.ok(log.some((l) => l.includes('key=[redacted]')), log.join('\n'));
    assertNoSecrets(log.join('\n'));
  });

  test('a bad argument prints the usage and exits 2 without checking', async () => {
    offline.length = 0;
    const { code, log, error } = await cli(['--bogus'], ENV);
    assert.equal(code, 2);
    assert.deepEqual(error, [USAGE]);
    assert.deepEqual(log, []);
    assert.equal(offline.length, 0);
  });
});

describe('nwsCoord', () => {
  test('rounds to 4 decimals and drops trailing zeros, as NWS expects', () => {
    assert.equal(nwsCoord(47.60624), '47.6062');
    assert.equal(nwsCoord(47.606), '47.606');
    assert.equal(nwsCoord(-122.33216), '-122.3322');
    assert.equal(nwsCoord(47.60629), '47.6063');
    assert.equal(nwsCoord(47.1), '47.1');
  });
});

describe("the real fetch, against a test server on 127.0.0.1", () => {
  async function withServer(fn: (base: string) => Promise<void>) {
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/ok' }).end();
      } else if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      } else if (req.url === '/slow') {
        // Answers after 1.5 s, unless the client has given up by then.
        const timer = setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'), 1500);
        res.on('close', () => clearTimeout(timer));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  test('answers a plain request (so the refusals below are real)', async () => {
    await withServer(async (base) => {
      const res = await realFetch(new URL(`${base}/ok`), { redirect: 'error', signal: AbortSignal.timeout(2000) });
      assert.equal(res.status, 200);
    });
  });

  test('refuses a redirect when asked to', async () => {
    await withServer(async (base) => {
      // Refused because of the redirect, not some other network error.
      await assert.rejects(
        realFetch(new URL(`${base}/redirect`), { redirect: 'error', signal: AbortSignal.timeout(2000) }),
        (err: Error & { cause?: { message?: string } }) => err instanceof TypeError && err.cause?.message === 'unexpected redirect',
      );
      // The same request without the refusal gets the 302.
      const manual = await realFetch(new URL(`${base}/redirect`), { redirect: 'manual', signal: AbortSignal.timeout(2000) });
      assert.equal(manual.status, 302);
    });
  });

  test('gives up when its signal fires', { timeout: 5000 }, async () => {
    await withServer(async (base) => {
      await assert.rejects(realFetch(new URL(`${base}/slow`), { signal: AbortSignal.timeout(200) }), (err: Error) =>
        ['TimeoutError', 'AbortError'].includes(err.name),
      );
    });
  });
});

describe('the script as a command, in its own Node process', () => {
  // Node runs the script directly here, not through vitest. The keys are set
  // empty, so no check makes a request; the setup file's tripwires load first
  // all the same.
  function runScript(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const setup = pathToFileURL(path.join(import.meta.dirname, '..', 'test', 'setup.ts')).href;
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        ['--import', setup, path.join(import.meta.dirname, 'check-apis.ts'), ...args],
        { env: { ...process.env, TOMTOM_API_KEY: '', NWS_USER_AGENT: '' }, timeout: 30000 },
        (err, stdout, stderr) => resolve({ code: err ? Number((err as { code?: unknown }).code) : 0, stdout, stderr }),
      );
    });
  }

  test('importing the script does not run it', () => {
    assert.equal(exitCodeAfterImport, undefined);
  });

  test('runs the checks and exits 1 when they fail', { timeout: 30000 }, async () => {
    const { code, stdout } = await runScript([]);
    assert.equal(code, 1);
    assert.ok(stdout.includes('0 of 5 checks passed.'), stdout);
    assert.ok(stdout.includes('TOMTOM_API_KEY is not set'), stdout);
  });

  test('reads its own arguments: a bad one prints the usage and exits 2', { timeout: 30000 }, async () => {
    const { code, stdout, stderr } = await runScript(['--bogus']);
    assert.equal(code, 2);
    assert.equal(stderr.trim(), USAGE);
    assert.equal(stdout, '');
  });

  test('records into test/fixtures/recorded/ by default', () => {
    assert.equal(defaultRecordDir(), path.resolve('test', 'fixtures', 'recorded'));
  });
});

describe('parseArgs', () => {
  test('no arguments', () => assert.deepEqual(parseArgs([]), { save: false }));
  test('--save', () => assert.deepEqual(parseArgs(['--save']), { save: true }));
  test('anything else prints the usage', () => {
    for (const args of [['--bogus'], ['--save', 'extra'], ['save']]) {
      const parsed = parseArgs(args);
      assert.ok('usage' in parsed, JSON.stringify(args));
    }
  });
});
