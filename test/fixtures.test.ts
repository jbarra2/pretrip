// Every file under test/fixtures/, scanned for what must never be committed:
// an email address (the NWS contact), the User-Agent, a TomTom key or any key
// in a URL. A second guard behind the API check's own redaction, for the
// recordings and for hand-written fixtures alike.

import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { PROJECT_ROOT } from '../src/config.ts';

const FIXTURES = path.join(PROJECT_ROOT, 'test', 'fixtures');

const PATTERNS: Record<string, RegExp> = {
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/,
  'user agent': /pretrip\s*\(/i,
  // A TomTom key: 32 letters and digits, with at least one of each (so a long
  // field name such as historicTrafficTravelTimeInSeconds isn't one).
  'key-shaped': /(?<![A-Za-z0-9])(?=[A-Za-z0-9]{0,31}\d)(?=[A-Za-z0-9]{0,31}[A-Za-z])[A-Za-z0-9]{32}(?![A-Za-z0-9])/,
  'key in a URL': /[?&](?:key|api_?key|access_?code|token)=(?!\[redacted\])/i,
};

function findings(text: string): string[] {
  return Object.entries(PATTERNS)
    .filter(([, pattern]) => pattern.test(text))
    .map(([name]) => name);
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries: Dirent[] = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)])));
  return nested.flat();
}

describe('the fixture scan', () => {
  test('finds each thing it looks for', () => {
    expect(findings('contact pretrip (someone@example.invalid)')).toEqual(['email', 'user agent']);
    // Built here, so no key-shaped text sits in the source for a secret scanner.
    const madeUpKey = 'aB3d'.repeat(8);
    expect(findings(`{"value": "${madeUpKey}"}`)).toEqual(['key-shaped']);
    expect(findings(`x${madeUpKey}`)).toEqual([]);
    expect(findings('https://api.tomtom.com/x.json?countrySet=US&key=abc')).toEqual(['key in a URL']);
    expect(findings('https://example.invalid/x?apikey=abc')).toEqual(['key in a URL']);
    expect(findings('https://example.invalid/x?access_code=abc')).toEqual(['key in a URL']);
  });

  test('leaves alone what fixtures do hold', () => {
    expect(findings('"@context": ["https://geojson.org/geojson-ld/geojson-context.jsonld", {"@version": "1.1"}]')).toEqual([]);
    expect(findings('"historicTrafficTravelTimeInSeconds": 4292, "liveTrafficIncidentsTravelTimeInSeconds": 1')).toEqual([]);
    expect(findings('https://api.tomtom.com/x.json?key=[redacted]')).toEqual([]);
    expect(findings('"forecastHourly": "https://api.weather.gov/gridpoints/SEW/125,68/forecast/hourly"')).toEqual([]);
  });
});

describe('the fixtures', () => {
  test('hold no email, User-Agent or key', async () => {
    const files = await filesUnder(FIXTURES);
    const names = files.map((f) => path.relative(FIXTURES, f).replaceAll('\\', '/'));
    // The scan has something to scan, including the committed NWS recordings.
    expect(names).toEqual(expect.arrayContaining(['tomtom-geocode.json', 'tomtom-route-leave-now.json', 'recorded/nws-points.json', 'recorded/nws-forecast-hourly.json']));
    for (const file of files) {
      expect(findings(await readFile(file, 'utf8')), path.relative(FIXTURES, file)).toEqual([]);
    }
  });
});
