// The weather service client on its own, with a made-up fetch. The recorded
// answers in test/fixtures/recorded/ are real NWS answers for a sample city
// centre, with the User-Agent removed.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { PROJECT_ROOT } from './config.ts';
import { HOURLY_MAX_BYTES, hourAt, isHourlyUrl, nws, nwsCoord, NwsError, POINT_MAX_BYTES, type Hour } from './nws.ts';
import type { FetchLike } from './upstream.ts';

const UA = 'pretrip-tests (nobody@example.invalid)';
const HOURLY = 'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly';

const recorded = async (name: string) => JSON.parse(await readFile(path.join(PROJECT_ROOT, 'test', 'fixtures', 'recorded', name), 'utf8')) as Record<string, any>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/geo+json' } });
}

function recording(answer: (url: URL) => Response | Promise<Response>) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return answer(url);
  };
  return { calls, fetch };
}

async function nwsError(p: Promise<unknown>): Promise<NwsError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(NwsError);
  return err as NwsError;
}

const pointBody = (props: Record<string, unknown>) => ({ properties: { forecastHourly: HOURLY, timeZone: 'America/Los_Angeles', ...props } });

// One made-up hour in the recorded shape.
function period(over: Record<string, unknown> = {}) {
  return {
    number: 1,
    name: '',
    startTime: '2026-12-08T10:00:00-08:00',
    endTime: '2026-12-08T11:00:00-08:00',
    isDaytime: true,
    temperature: 45,
    temperatureUnit: 'F',
    temperatureTrend: null,
    probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 20 },
    windSpeed: '8 mph',
    windDirection: 'SSW',
    icon: 'https://api.weather.gov/icons/land/day/bkn?size=small',
    shortForecast: 'Mostly Cloudy',
    detailedForecast: '',
    ...over,
  };
}
const hourlyBody = (...periods: unknown[]) => ({ properties: { units: 'us', periods } });

describe('nwsCoord', () => {
  test('two decimals at most (about 1 km), with no trailing zeros, which NWS would answer with a redirect', () => {
    expect(nwsCoord(47.6062)).toBe('47.61');
    expect(nwsCoord(47.6049)).toBe('47.6');
    expect(nwsCoord(47.61)).toBe('47.61');
    expect(nwsCoord(-122.3321)).toBe('-122.33');
    expect(nwsCoord(-122.3351)).toBe('-122.34');
    expect(nwsCoord(47.1)).toBe('47.1');
    expect(nwsCoord(47.004)).toBe('47');
    expect(nwsCoord(-0.004)).toBe('0');
  });
});

describe('isHourlyUrl', () => {
  test('takes only an NWS gridpoint hourly forecast, written the one standard way', () => {
    expect(isHourlyUrl(HOURLY)).toBe(true);
    expect(isHourlyUrl('https://api.weather.gov/gridpoints/AFC/0,9999/forecast/hourly')).toBe(true);
    for (const bad of [
      'https://evil.example/gridpoints/SEW/125,68/forecast/hourly',
      'https://api.weather.gov.evil.example/gridpoints/SEW/125,68/forecast/hourly',
      'http://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly',
      'https://api.weather.gov:443/gridpoints/SEW/125,68/forecast/hourly',
      'https://api.weather.gov:8443/gridpoints/SEW/125,68/forecast/hourly',
      'https://user@api.weather.gov/gridpoints/SEW/125,68/forecast/hourly',
      'https://user:pw@api.weather.gov/gridpoints/SEW/125,68/forecast/hourly',
      'https://:pw@api.weather.gov/gridpoints/SEW/125,68/forecast/hourly',
      'https://api.weather.gov/alerts/gridpoints/SEW/125,68/forecast/hourly',
      'https://API.weather.gov/gridpoints/SEW/125,68/forecast/hourly',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly?units=si',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly#x',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly/',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly/..',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly/../../../points/1,1',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast',
      'https://api.weather.gov/gridpoints/sew/125,68/forecast/hourly',
      'https://api.weather.gov/gridpoints/SEWX/125,68/forecast/hourly',
      'https://api.weather.gov/gridpoints/SEW/12345,68/forecast/hourly',
      'https://api.weather.gov/gridpoints/SEW/125,12345/forecast/hourly',
      'https://api.weather.gov/gridpoints/SEW/-1,68/forecast/hourly',
      'https://api.weather.gov/gridpoints/SEW/125%2C68/forecast/hourly',
      'https://api.weather.gov/points/47.1,-122.5',
      '/gridpoints/SEW/125,68/forecast/hourly',
      ' https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly',
      'not a url',
      '',
    ]) {
      expect(isHourlyUrl(bad), bad).toBe(false);
    }
  });
});

describe('nws().point', () => {
  test('reads the recorded answer: the hourly forecast address and the time zone', async () => {
    const body = await recorded('nws-points.json');
    const { calls, fetch } = recording(() => json(body));
    await expect(nws({ userAgent: UA, fetch }).point(47.6062, -122.3321)).resolves.toEqual({ hourlyUrl: HOURLY, timeZone: 'America/Los_Angeles' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.href).toBe('https://api.weather.gov/points/47.61,-122.33');
    expect(calls[0]!.init.headers).toEqual({ 'User-Agent': UA, Accept: 'application/geo+json' });
    expect(calls[0]!.init.redirect).toBe('error');
  });

  test('asks with two decimals at most, so NWS learns only the neighbourhood', async () => {
    const { calls, fetch } = recording(() => json(pointBody({})));
    await nws({ userAgent: UA, fetch }).point(47.123456, -122.987654);
    expect(calls[0]!.url.pathname).toBe('/points/47.12,-122.99');
  });

  test('a forecast address that points anywhere but an NWS hourly forecast is refused', async () => {
    for (const forecastHourly of [
      'https://evil.example/gridpoints/SEW/125,68/forecast/hourly',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly?units=si',
      'https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly/../../../points/1,1',
      'https://user@api.weather.gov/gridpoints/SEW/125,68/forecast/hourly',
      'https://api.weather.gov/alerts/active',
      42,
      null,
    ]) {
      const { fetch } = recording(() => json(pointBody({ forecastHourly })));
      const err = await nwsError(nws({ userAgent: UA, fetch }).point(47.1, -122.5));
      expect(err.reason, String(forecastHourly)).toBe('failed');
      expect(err.message).toBe('unexpected response');
    }
  });

  test('a time zone that is not a real zone name is refused', async () => {
    for (const timeZone of ['Not/AZone', '', 'UTC', 'America/Los_Angeles\n', ' America/Denver', 'America/' + 'A'.repeat(60), '../../etc', 'America/Denver/../../x', 'Europe/London', 'Asia/Tokyo', 'Etc/GMT+8', 'Australia/Sydney', 7, null, undefined]) {
      const { fetch } = recording(() => json(pointBody({ timeZone })));
      const err = await nwsError(nws({ userAgent: UA, fetch }).point(47.1, -122.5));
      expect(err.message, String(timeZone)).toBe('unexpected response');
    }
  });

  test('takes the zones NWS gives across the US and its territories', async () => {
    for (const timeZone of ['America/Denver', 'America/Indiana/Indianapolis', 'America/Anchorage', 'Pacific/Honolulu', 'America/Puerto_Rico', 'America/St_Thomas', 'Pacific/Guam', 'Pacific/Pago_Pago']) {
      const { fetch } = recording(() => json(pointBody({ timeZone })));
      await expect(nws({ userAgent: UA, fetch }).point(47.1, -122.5)).resolves.toEqual({ hourlyUrl: HOURLY, timeZone });
    }
  });

  test('a point NWS does not cover (HTTP 404) says so', async () => {
    const { fetch } = recording(() => json({ title: 'Data Unavailable For Requested Point' }, 404));
    const err = await nwsError(nws({ userAgent: UA, fetch }).point(47.1, -122.5));
    expect(err.reason).toBe('outside-coverage');
    expect(err.message).toBe('outside the area NWS covers');
  });

  test('without a User-Agent nothing is sent', async () => {
    const { calls, fetch } = recording(() => json(pointBody({})));
    const err = await nwsError(nws({ userAgent: undefined, fetch }).point(47.1, -122.5));
    expect(err.reason).toBe('no-user-agent');
    expect(err.message).toBe('NWS_USER_AGENT is not set');
    expect(calls).toHaveLength(0);
  });

  test('a point answer over its size cap is refused', async () => {
    expect(POINT_MAX_BYTES).toBe(64 * 1024);
    const big = JSON.stringify(pointBody({ pad: 'x'.repeat(POINT_MAX_BYTES) }));
    const { fetch } = recording(() => new Response(big, { status: 200 }));
    expect((await nwsError(nws({ userAgent: UA, fetch }).point(47.1, -122.5))).message).toBe('response too large');
  });
});

describe('nws().hourly', () => {
  test('reads the recorded answer: every hour, in degrees F, with rain chance, wind and the summary', async () => {
    const body = await recorded('nws-forecast-hourly.json');
    const { calls, fetch } = recording(() => json(body));
    const hours = await nws({ userAgent: UA, fetch }).hourly(HOURLY);
    expect(hours).toHaveLength(156);
    expect(hours[0]).toEqual({
      start: new Date('2026-12-08T18:00:00Z'),
      end: new Date('2026-12-08T19:00:00Z'),
      temperatureF: 52,
      rainChance: 84,
      windMph: 18,
      summary: 'Showers And Thunderstorms',
    });
    expect(hours.at(-1)).toMatchObject({ start: new Date('2026-12-15T05:00:00Z'), temperatureF: 48, rainChance: 56, windMph: 15, summary: 'Light Rain Likely' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.href).toBe(HOURLY);
    expect(calls[0]!.init.headers).toEqual({ 'User-Agent': UA, Accept: 'application/geo+json' });
  });

  test('refuses to fetch any address that is not an NWS hourly forecast', async () => {
    const { calls, fetch } = recording(() => json(hourlyBody(period())));
    for (const bad of ['https://evil.example/gridpoints/SEW/125,68/forecast/hourly', 'https://api.weather.gov/points/47.1,-122.5', 'nonsense']) {
      const err = await nwsError(nws({ userAgent: UA, fetch }).hourly(bad));
      expect(err.message).toBe('unexpected response');
    }
    expect(calls).toHaveLength(0);
  });

  test('a wind range counts as its top speed', async () => {
    const { fetch } = recording(() => json(hourlyBody(period({ windSpeed: '15 to 30 mph' }), period({ windSpeed: '0 mph' }))));
    const hours = await nws({ userAgent: UA, fetch }).hourly(HOURLY);
    expect(hours.map((h) => h.windMph)).toEqual([30, 0]);
  });

  test('the size limits themselves are taken: 400 hours, a 200-character summary, a 999 mph wind', async () => {
    const hours = Array.from({ length: 400 }, (_, i) => period({ shortForecast: i === 0 ? 'x'.repeat(200) : 'Fog', windSpeed: i === 1 ? '999 mph' : '8 mph' }));
    const { fetch } = recording(() => json(hourlyBody(...hours)));
    const got = await nws({ userAgent: UA, fetch }).hourly(HOURLY);
    expect(got).toHaveLength(400);
    expect(got[0]!.summary).toHaveLength(200);
    expect(got[1]!.windMph).toBe(999);
  });

  test('the limits themselves are taken: -100 to 150 F, and a rain chance of 0 to 100', async () => {
    const { fetch } = recording(() =>
      json(hourlyBody(period({ temperature: -100 }), period({ temperature: 150, probabilityOfPrecipitation: { value: 100 } }), period({ probabilityOfPrecipitation: { value: 0 } }))),
    );
    const hours = await nws({ userAgent: UA, fetch }).hourly(HOURLY);
    expect(hours.map((h) => [h.temperatureF, h.rainChance])).toEqual([
      [-100, 20],
      [150, 100],
      [45, 0],
    ]);
  });

  test('degrees C are turned into F, rounded', async () => {
    const { fetch } = recording(() => json(hourlyBody(period({ temperature: 10, temperatureUnit: 'C' }), period({ temperature: -1.2, temperatureUnit: 'C' }))));
    const hours = await nws({ userAgent: UA, fetch }).hourly(HOURLY);
    expect(hours.map((h) => h.temperatureF)).toEqual([50, 30]);
  });

  test('a rain chance NWS leaves out is unknown, not zero', async () => {
    const { fetch } = recording(() =>
      json(hourlyBody(period({ probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: null } }), period({ probabilityOfPrecipitation: null }), period({ probabilityOfPrecipitation: undefined }), period({ probabilityOfPrecipitation: { value: 0 } }))),
    );
    const hours = await nws({ userAgent: UA, fetch }).hourly(HOURLY);
    expect(hours.map((h) => h.rainChance)).toEqual([null, null, null, 0]);
  });

  test('the summary is plain text: control and direction characters gone, spaces squeezed, the User-Agent removed', async () => {
    const { fetch } = recording(() =>
      json(
        hourlyBody(
          period({ shortForecast: '  Rain\n\tLikely\u202e  ' }),
          period({ shortForecast: `Fog. Contact ${UA}` }),
          period({ shortForecast: 'Ask nobody@example.invalid' }),
          period({ shortForecast: '<b>Snow</b>' }),
        ),
      ),
    );
    const hours = await nws({ userAgent: UA, fetch }).hourly(HOURLY);
    expect(hours.map((h) => h.summary)).toEqual(['Rain Likely', 'Fog. Contact [redacted]', 'Ask [redacted]', '<b>Snow</b>']);
  });

  test('anything unexpected in the answer refuses the whole forecast', async () => {
    const cases: [string, unknown][] = [
      ['no periods', hourlyBody()],
      ['periods missing', { properties: {} }],
      ['an hour that ends before it starts', hourlyBody(period({ endTime: '2026-12-08T09:00:00-08:00' }))],
      ['an hour that ends as it starts', hourlyBody(period({ endTime: '2026-12-08T10:00:00-08:00' }))],
      ['a time with no zone', hourlyBody(period({ startTime: '2026-12-08T10:00:00' }))],
      ['a time that is not a date', hourlyBody(period({ startTime: '2026-13-45T10:00:00-08:00' }))],
      ['a temperature as text', hourlyBody(period({ temperature: '45' }))],
      ['a temperature far out of range', hourlyBody(period({ temperature: 400 }))],
      ['a temperature just over 150 F', hourlyBody(period({ temperature: 151 }))],
      ['a temperature just under -100 F', hourlyBody(period({ temperature: -101 }))],
      ['70 C, which is 158 F', hourlyBody(period({ temperature: 70, temperatureUnit: 'C' }))],
      ['a four-digit wind', hourlyBody(period({ windSpeed: '1000 mph' }))],
      ['a four-digit top of a wind range', hourlyBody(period({ windSpeed: '10 to 1000 mph' }))],
      ['a rain chance under 0', hourlyBody(period({ probabilityOfPrecipitation: { value: -1 } }))],
      ['a unit that is neither F nor C', hourlyBody(period({ temperatureUnit: 'K' }))],
      ['a rain chance over 100', hourlyBody(period({ probabilityOfPrecipitation: { value: 101 } }))],
      ['a wind that is not in mph', hourlyBody(period({ windSpeed: '8 km/h' }))],
      ['a wind with no number', hourlyBody(period({ windSpeed: 'Calm' }))],
      ['a summary over 200 characters', hourlyBody(period({ shortForecast: 'x'.repeat(201) }))],
      ['a summary that is not text', hourlyBody(period({ shortForecast: 5 }))],
      ['more than 400 hours', hourlyBody(...Array.from({ length: 401 }, () => period()))],
    ];
    for (const [what, body] of cases) {
      const { fetch } = recording(() => json(body));
      const err = await nwsError(nws({ userAgent: UA, fetch }).hourly(HOURLY));
      expect(err.message, what).toBe('unexpected response');
    }
  });

  test('a forecast over its size cap is refused', async () => {
    expect(HOURLY_MAX_BYTES).toBe(2 * 1024 * 1024);
    const big = JSON.stringify(hourlyBody(period({ detailedForecast: 'x'.repeat(HOURLY_MAX_BYTES) })));
    const { fetch } = recording(() => new Response(big, { status: 200 }));
    expect((await nwsError(nws({ userAgent: UA, fetch }).hourly(HOURLY))).message).toBe('response too large');
    // The recorded forecast is far under it.
    expect(JSON.stringify(await recorded('nws-forecast-hourly.json')).length).toBeLessThan(HOURLY_MAX_BYTES / 8);
  });

  test("a failure carries only a short fixed reason, never NWS's text, the address or the User-Agent", async () => {
    const { fetch } = recording((url) => json({ detail: `Unexpected problem at ${url.href} for ${UA}` }, 500));
    const err = await nwsError(nws({ userAgent: UA, fetch }).hourly(HOURLY));
    expect(err.reason).toBe('failed');
    expect(err.message).toBe('HTTP 500');

    const notJson = recording(() => new Response(`<html>${UA}</html>`, { status: 200 }));
    expect((await nwsError(nws({ userAgent: UA, fetch: notJson.fetch }).hourly(HOURLY))).message).toBe('response was not JSON');
    // A 404 on a forecast is a failure like any other, not "outside the area".
    const gone = recording(() => json({}, 404));
    const e404 = await nwsError(nws({ userAgent: UA, fetch: gone.fetch }).hourly(HOURLY));
    expect([e404.reason, e404.message]).toEqual(['failed', 'HTTP 404']);
  });

  test('gives up after the timeout', async () => {
    const fetch: FetchLike = (_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    const started = Date.now();
    const err = await nwsError(nws({ userAgent: UA, fetch, timeoutMs: 100 }).hourly(HOURLY));
    expect(err.message).toBe('timed out');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('hourAt', () => {
  const hour = (startIso: string, endIso: string): Hour => ({ start: new Date(startIso), end: new Date(endIso), temperatureF: 40, rainChance: 0, windMph: 0, summary: startIso });
  const hours = [hour('2026-12-08T18:00:00Z', '2026-12-08T19:00:00Z'), hour('2026-12-08T19:00:00Z', '2026-12-08T20:00:00Z')];

  test('the hour that holds the moment: from its start, up to but not including its end', () => {
    expect(hourAt(hours, new Date('2026-12-08T18:00:00Z'))?.summary).toBe('2026-12-08T18:00:00Z');
    expect(hourAt(hours, new Date('2026-12-08T18:59:59.999Z'))?.summary).toBe('2026-12-08T18:00:00Z');
    expect(hourAt(hours, new Date('2026-12-08T19:00:00Z'))?.summary).toBe('2026-12-08T19:00:00Z');
  });

  test('nothing for a moment before or after the forecast', () => {
    expect(hourAt(hours, new Date('2026-12-08T17:59:59.999Z'))).toBeUndefined();
    expect(hourAt(hours, new Date('2026-12-08T20:00:00Z'))).toBeUndefined();
    expect(hourAt([], new Date('2026-12-08T18:00:00Z'))).toBeUndefined();
  });
});
