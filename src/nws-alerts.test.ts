// NWS active alerts through the client on its own, with a made-up fetch. The
// recorded answer in test/fixtures/recorded/nws-alerts-active.json is a real
// NWS answer (three alerts), with NWS's sender address removed.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { PROJECT_ROOT } from './config.ts';
import { ALERTS_MAX_BYTES, nws, NwsError } from './nws.ts';
import type { FetchLike } from './upstream.ts';

const UA = 'pretrip-tests (nobody@example.invalid)';

const recorded = async () => JSON.parse(await readFile(path.join(PROJECT_ROOT, 'test', 'fixtures', 'recorded', 'nws-alerts-active.json'), 'utf8')) as Record<string, any>;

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

// One made-up alert in the recorded shape.
function alert(over: Record<string, unknown> = {}) {
  return {
    id: 'https://api.weather.gov/alerts/urn:test:1',
    type: 'Feature',
    geometry: null,
    properties: {
      id: 'urn:test:1',
      areaDesc: 'Example County',
      sent: '2026-12-08T09:00:00-08:00',
      effective: '2026-12-08T09:00:00-08:00',
      onset: '2026-12-08T10:00:00-08:00',
      expires: '2026-12-08T18:00:00-08:00',
      ends: '2026-12-09T06:00:00-08:00',
      status: 'Actual',
      messageType: 'Alert',
      category: 'Met',
      severity: 'Severe',
      certainty: 'Likely',
      urgency: 'Expected',
      event: 'Winter Storm Warning',
      headline: 'Winter Storm Warning issued...',
      description: 'Heavy snow.',
      instruction: null,
      response: 'Prepare',
      ...over,
    },
  };
}
const answer = (...features: unknown[]) => json({ type: 'FeatureCollection', features });

describe('active alerts for a point', () => {
  test('the recorded answer: each alert with its event, severity, start and end, and nothing else', async () => {
    const body = await recorded();
    const { fetch } = recording(() => json(body));
    const alerts = await nws({ userAgent: UA, fetch }).alerts(47.62, -122.35);
    expect(alerts).toEqual([
      { id: 'urn:oid:2.49.0.1.840.0.547b52855b691be5dac7f04ac1589a4db54a89cd.001.1', event: 'Flood Watch', severity: 'Severe', onset: new Date('2026-12-13T22:00:00-08:00'), until: new Date('2026-12-16T04:00:00-08:00') },
      { id: 'urn:oid:2.49.0.1.840.0.4c26798843c2484438912eb512c514c403cb1bf5.001.1', event: 'Winter Weather Advisory', severity: 'Moderate', onset: new Date('2026-12-12T22:00:00-08:00'), until: new Date('2026-12-13T19:00:00-08:00') },
      { id: 'urn:oid:2.49.0.1.840.0.4c26798843c2484438912eb512c514c403cb1bf5.002.1', event: 'Winter Weather Advisory', severity: 'Moderate', onset: new Date('2026-12-12T22:00:00-08:00'), until: new Date('2026-12-13T22:00:00-08:00') },
    ]);
  });

  test('asks NWS once, for the point to 2 decimals, with the User-Agent, and no redirects', async () => {
    const { calls, fetch } = recording(() => answer());
    expect(await nws({ userAgent: UA, fetch }).alerts(47.6205, -122.3493)).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.href).toBe('https://api.weather.gov/alerts/active?point=47.62,-122.35');
    expect(calls[0]!.init).toMatchObject({ redirect: 'error', headers: { 'User-Agent': UA, Accept: 'application/geo+json' } });
  });

  test('with no User-Agent set, NWS is not called', async () => {
    const { calls, fetch } = recording(() => answer());
    const err = await nwsError(nws({ userAgent: undefined, fetch }).alerts(47.6, -122.3));
    expect(err.reason).toBe('no-user-agent');
    expect(calls).toHaveLength(0);
  });

  test('only actual alerts and updates count: tests, exercises, drafts and cancels are left out', async () => {
    const { fetch } = recording(() =>
      answer(
        alert({ id: 'a', status: 'Test' }),
        alert({ id: 'b', status: 'Exercise' }),
        alert({ id: 'c', status: 'Draft' }),
        alert({ id: 'd', messageType: 'Cancel' }),
        alert({ id: 'e', messageType: 'Ack' }),
        alert({ id: 'f', messageType: 'Update', event: 'Wind Advisory' }),
        alert({ id: 'g', event: 'Flood Warning' }),
      ),
    );
    const alerts = await nws({ userAgent: UA, fetch }).alerts(47.6, -122.3);
    expect(alerts.map((a) => a.event)).toEqual(['Wind Advisory', 'Flood Warning']);
  });

  test("the end is the event's end, or the message's expiry when no end is given; either may be missing", async () => {
    const { fetch } = recording(() =>
      answer(alert({ id: 'a', ends: null }), alert({ id: 'b', ends: undefined }), alert({ id: 'c', ends: null, expires: null, onset: null })),
    );
    const alerts = await nws({ userAgent: UA, fetch }).alerts(47.6, -122.3);
    expect(alerts.map((a) => [a.until?.toISOString() ?? null, a.onset?.toISOString() ?? null])).toEqual([
      ['2026-12-09T02:00:00.000Z', '2026-12-08T18:00:00.000Z'],
      ['2026-12-09T02:00:00.000Z', '2026-12-08T18:00:00.000Z'],
      [null, null],
    ]);
  });

  test('an unknown severity is Unknown', async () => {
    const { fetch } = recording(() => answer(alert({ severity: 'Catastrophic' }), alert({ severity: 'Minor' })));
    expect((await nws({ userAgent: UA, fetch }).alerts(47.6, -122.3)).map((a) => a.severity)).toEqual(['Unknown', 'Minor']);
  });

  test("the event name is cleaned like any outside text: control and direction characters go, and the contact is removed", async () => {
    const { fetch } = recording(() =>
      answer(alert({ id: 'a', event: 'Winter\tStorm\u202e Warning\u0007' }), alert({ id: 'b', event: `Storm for ${UA}` }), alert({ id: 'c', event: '<img src=x onerror=alert(1)>' })),
    );
    const alerts = await nws({ userAgent: UA, fetch }).alerts(47.6, -122.3);
    expect(alerts.map((a) => a.event)).toEqual(['Winter Storm Warning', 'Storm for [redacted]', '<img src=x onerror=alert(1)>']);
    expect(JSON.stringify(alerts)).not.toContain('nobody@example.invalid');
  });

  test('an event that is empty once cleaned is left out', async () => {
    const { fetch } = recording(() => answer(alert({ id: 'a', event: '\u200b\u0007' }), alert({ id: 'b' })));
    expect((await nws({ userAgent: UA, fetch }).alerts(47.6, -122.3)).map((a) => a.id)).toEqual(['b']);
  });

  const bad: [string, unknown][] = [
    ['no features', { type: 'FeatureCollection' }],
    ['features not a list', { features: {} }],
    ['an alert with no properties', { features: [{ type: 'Feature' }] }],
    ['an alert with no event', { features: [alert({ event: undefined })] }],
    ['an event that is too long', { features: [alert({ event: 'x'.repeat(201) })] }],
    ['an end that is not a date', { features: [alert({ ends: 'Sunday' })] }],
    ['a date with no zone', { features: [alert({ ends: '2026-12-09T06:00:00' })] }],
    ['an id that is not text', { features: [alert({ id: 7 })] }],
    ['a start that is not a date', { features: [alert({ onset: 'Sunday' })] }],
    ['a start with no zone', { features: [alert({ onset: '2026-12-08T10:00:00' })] }],
    ['an expiry that is not a date', { features: [alert({ ends: null, expires: 'Sunday' })] }],
    ['an expiry with no zone', { features: [alert({ ends: null, expires: '2026-12-08T18:00:00' })] }],
    ['an empty id', { features: [alert({ id: '' })] }],
    ['an id that is too long', { features: [alert({ id: 'x'.repeat(301) })] }],
    ['an empty event', { features: [alert({ event: '' })] }],
    ['a severity that is too long', { features: [alert({ severity: 'S'.repeat(41) })] }],
    ['a status that is too long', { features: [alert({ status: 'A'.repeat(41) })] }],
    ['a message type that is too long', { features: [alert({ messageType: 'A'.repeat(41) })] }],
    ['more than 500 alerts', { features: Array.from({ length: 501 }, (_, i) => alert({ id: `x${i}` })) }],
  ];
  for (const [what, body] of bad) {
    test(`an answer with ${what} is refused as unexpected`, async () => {
      const { fetch } = recording(() => json(body));
      const err = await nwsError(nws({ userAgent: UA, fetch }).alerts(47.6, -122.3));
      expect(err.message).toBe('unexpected response');
    });
  }

  test('an answer just under the size cap is read', async () => {
    // Real alerts are a few KB each; padding in fields pretrip doesn't read
    // brings this answer close to 1 MiB.
    const pad = 'x'.repeat(4000);
    const features = Array.from({ length: 220 }, (_, i) => alert({ id: `x${i}`, event: `Event ${i}`, description: pad }));
    const body = JSON.stringify({ type: 'FeatureCollection', features });
    expect(body.length).toBeGreaterThan(ALERTS_MAX_BYTES * 0.9);
    expect(body.length).toBeLessThan(ALERTS_MAX_BYTES);
    const { fetch } = recording(() => new Response(body, { headers: { 'content-type': 'application/geo+json' } }));
    expect(await nws({ userAgent: UA, fetch }).alerts(47.6, -122.3)).toHaveLength(220);
  });

  test('500 alerts (the count cap) are all read', async () => {
    const { fetch } = recording(() => answer(...Array.from({ length: 500 }, (_, i) => alert({ id: `x${i}`, event: `Event ${i}` }))));
    expect(await nws({ userAgent: UA, fetch }).alerts(47.6, -122.3)).toHaveLength(500);
  });

  test('an HTTP error, a 404 included, is a plain failure', async () => {
    for (const status of [404, 500, 503]) {
      const { fetch } = recording(() => json({ title: 'nope' }, status));
      const err = await nwsError(nws({ userAgent: UA, fetch }).alerts(47.6, -122.3));
      expect(err).toMatchObject({ reason: 'failed', message: `HTTP ${status}` });
    }
  });

  test('an answer bigger than the cap is refused before it is read', async () => {
    const { fetch } = recording(() => new Response('{}', { headers: { 'content-length': String(ALERTS_MAX_BYTES + 1) } }));
    const err = await nwsError(nws({ userAgent: UA, fetch }).alerts(47.6, -122.3));
    expect(err.message).toBe('response too large');
    expect(ALERTS_MAX_BYTES).toBe(1024 * 1024);
  });
});
