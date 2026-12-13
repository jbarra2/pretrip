// The server's own protections: who may call it, what it sends back, and what
// it writes to the log. These are the abuse cases from the threat model.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { PUBLIC_DIR } from '../src/app.ts';
import type { FetchLike } from '../src/upstream.ts';
import { json, KEY_SPELLINGS, postPlace, rowCount, start, type Harness, type Res } from './helpers.ts';

const open: Harness[] = [];
async function harness(...args: Parameters<typeof start>) {
  const h = await start(...args);
  open.push(h);
  return h;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

const ADDRESS = '742 Example Terrace, Olympia, WA';

function headerText(res: Res): string {
  return JSON.stringify(res.headers);
}

describe('only this machine, by this name', () => {
  test('listens on 127.0.0.1 only', async () => {
    const h = await harness();
    expect(h.server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
  });

  test('a request with no Host header is refused', async () => {
    const h = await harness();
    await postPlace(h, 'Home', ADDRESS);
    // node:http always adds a Host, so this one is written by hand.
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(h.port, '127.0.0.1', () => socket.end('GET /api/places HTTP/1.0\r\n\r\n'));
      let data = '';
      socket.on('data', (c) => (data += c.toString('utf8')));
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    expect(raw).toMatch(/^HTTP\/1\.[01] (400|421) /);
    expect(raw).not.toContain('Home');
  });

  for (const host of ['evil.example', 'evil.example:PORT', '127.0.0.1.nip.io:PORT', '127.0.0.1:1', '0.0.0.0:PORT', '[::1]:PORT', 'LOCALHOST.:PORT', '127.0.0.1:PORT0', 'localhost:PORT.evil.example']) {
    test(`a Host of "${host}" is refused, for the API and the page (DNS rebinding)`, async () => {
      const h = await harness();
      await postPlace(h, 'Home', ADDRESS);
      const hostHeader = host.replace('PORT', String(h.port));
      for (const p of ['/api/places', '/', '/app.js']) {
        const res = await h.req({ path: p, headers: { host: hostHeader } });
        expect(res.status).toBe(421);
        expect(res.text).not.toContain('Home');
        expect(res.text).not.toContain('Example Terrace');
        expect(res.headers['content-security-policy']).toContain("default-src 'none'");
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      }
      // A clean refusal: nothing went wrong on the server's side.
      expect(h.logs).toEqual(['[pretrip] Saved place "Home"']);
    });
  }

  test('localhost and 127.0.0.1 with the right port are both answered', async () => {
    const h = await harness();
    expect((await h.req({ path: '/api/places', headers: { host: `localhost:${h.port}` } })).status).toBe(200);
    expect((await h.req({ path: '/api/places', headers: { host: `127.0.0.1:${h.port}` } })).status).toBe(200);
  });
});

describe('requests from other sites', () => {
  for (const site of ['cross-site', 'same-site', 'bogus', 'CROSS-SITE']) {
    test(`Sec-Fetch-Site: ${site} can't read the places`, async () => {
      const h = await harness();
      await postPlace(h, 'Home', ADDRESS);
      const res = await h.req({ path: '/api/places', headers: { 'sec-fetch-site': site } });
      expect(res.status).toBe(403);
      expect(res.text).not.toContain('Home');
    });

    test(`Sec-Fetch-Site: ${site} can't save or delete`, async () => {
      const h = await harness();
      const id = (await postPlace(h, 'Home', ADDRESS)).body.place.id;
      expect((await postPlace(h, 'Work', '1 Main St', { 'sec-fetch-site': site })).status).toBe(403);
      expect((await h.req({ method: 'DELETE', path: `/api/places/${id}`, headers: { 'sec-fetch-site': site } })).status).toBe(403);
      expect(rowCount(h.db)).toBe(1);
      expect(h.calls).toHaveLength(1);
    });
  }

  test('same-origin and none (typed in the address bar) are answered', async () => {
    const h = await harness();
    expect((await h.req({ path: '/api/places', headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
    expect((await h.req({ path: '/api/places', headers: { 'sec-fetch-site': 'none' } })).status).toBe(200);
  });

  for (const origin of ['https://evil.example', 'null', 'http://localhost:1', 'http://127.0.0.1']) {
    test(`Origin: ${origin} can't save, delete or read`, async () => {
      const h = await harness();
      const id = (await postPlace(h, 'Home', ADDRESS)).body.place.id;
      expect((await postPlace(h, 'Work', '1 Main St', { origin })).status).toBe(403);
      expect((await h.req({ method: 'DELETE', path: `/api/places/${id}`, headers: { origin } })).status).toBe(403);
      const read = await h.req({ path: '/api/places', headers: { origin } });
      expect(read.status).toBe(403);
      expect(read.text).not.toContain('Home');
      expect(rowCount(h.db)).toBe(1);
      expect(h.calls).toHaveLength(1);
    });
  }

  test("the page's own origin may save", async () => {
    const h = await harness();
    const res = await postPlace(h, 'Home', ADDRESS, { origin: `http://127.0.0.1:${h.port}`, 'sec-fetch-site': 'same-origin' });
    expect(res.status).toBe(201);
  });

  test('a page opened at localhost may save and delete, as a browser sends it', async () => {
    const h = await harness();
    const browser = { host: `localhost:${h.port}`, origin: `http://localhost:${h.port}`, 'sec-fetch-site': 'same-origin' };
    const saved = await postPlace(h, 'Home', ADDRESS, browser);
    expect(saved.status).toBe(201);
    expect((await h.req({ method: 'DELETE', path: `/api/places/${saved.body.place.id}`, headers: browser })).status).toBe(204);
  });

  // Each pairs a Host the server accepts with an Origin close to it: the
  // Origin must match exactly, not just start the same.
  for (const [host, origin] of [
    ['127.0.0.1:PORT', 'https://127.0.0.1:PORT'],
    ['127.0.0.1:PORT', 'http://evil.example:PORT'],
    ['127.0.0.1:PORT', 'http://127.0.0.1:PORT0'],
    ['localhost:PORT', 'http://localhost:PORT0'],
    ['localhost:PORT', 'http://localhost:PORT.evil.example'],
    ['localhost:PORT', 'http://127.0.0.1:PORT'],
  ] as const) {
    test(`Host ${host} with Origin ${origin} can't save`, async () => {
      const h = await harness();
      const p = String(h.port);
      const res = await postPlace(h, 'Home', ADDRESS, { host: host.replace('PORT', p), origin: origin.replace('PORT', p) });
      expect(res.status).toBe(403);
      expect(rowCount(h.db)).toBe(0);
      expect(h.calls).toHaveLength(0);
    });
  }

  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', 'text/json']) {
    test(`a save sent as ${type} is refused (an HTML form can send these)`, async () => {
      const h = await harness();
      const res = await h.req({ method: 'POST', path: '/api/places', body: JSON.stringify({ name: 'Home', address: ADDRESS }), headers: { 'content-type': type } });
      expect(res.status).toBe(415);
      expect(rowCount(h.db)).toBe(0);
      expect(h.calls).toHaveLength(0);
    });
  }

  test('a save with no body and no type is refused', async () => {
    const h = await harness();
    expect((await h.req({ method: 'POST', path: '/api/places' })).status).toBe(415);
  });

  test('no response allows cross-origin reads, preflight included', async () => {
    const h = await harness();
    const origin = 'https://evil.example';
    const responses = [
      await h.req({ method: 'OPTIONS', path: '/api/places', headers: { origin, 'access-control-request-method': 'POST' } }),
      await h.req({ path: '/api/places' }),
      await postPlace(h, 'Home', ADDRESS),
      await h.req({ path: '/' }),
    ];
    for (const res of responses) {
      expect(Object.keys(res.headers).filter((k) => k.startsWith('access-control-'))).toEqual([]);
    }
  });
});

describe('what the server sends back', () => {
  test('security headers on the page and the API', async () => {
    const h = await harness();
    // Written out here rather than imported, so a change to the policy in the
    // app has to be made here too.
    const policy =
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
    for (const p of ['/', '/api/places', '/api/nope', '/nope']) {
      const res = await h.req({ path: p });
      expect(res.headers['content-security-policy']).toBe(policy);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
      expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(res.headers['permissions-policy']).toBe('geolocation=(), camera=(), microphone=()');
      expect(res.headers['x-powered-by']).toBeUndefined();
    }
  });

  test('API answers are never cached; the page may be', async () => {
    const h = await harness();
    expect((await h.req({ path: '/api/places' })).headers['cache-control']).toBe('no-store');
    expect((await h.req({ path: '/api/status' })).headers['cache-control']).toBe('no-store');
    expect((await h.req({ path: '/api/nope' })).headers['cache-control']).toBe('no-store');
  });

  test('the page, its script and its style are served', async () => {
    const h = await harness();
    const page = await h.req({ path: '/' });
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.text).toContain('<title>Pretrip</title>');
    expect((await h.req({ path: '/app.js' })).headers['content-type']).toMatch(/javascript/);
    expect((await h.req({ path: '/style.css' })).headers['content-type']).toMatch(/^text\/css/);
  });

  // Against the real project, only files that are harmless if served: so even
  // a broken page folder can't hand the real .env or database to a test.
  for (const p of ['/.env.example', '/package.json', '/src/config.ts', '/public/app.js', '/..%2fpackage.json', '/%2e%2e%2fpackage.json']) {
    test(`only public/ is served: ${p} is not found`, async () => {
      const h = await harness();
      const res = await h.req({ path: p });
      expect(res.status).toBe(404);
      expect(res.text).not.toMatch(/TOMTOM|pretrip@|"dependencies"|import /);
    });
  }

  // Secrets are tried against a temp page folder with decoys next to it.
  test('nothing outside the page folder is served: decoy .env and database files', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'pretrip-root-'));
    try {
      await mkdir(path.join(root, 'public'));
      await mkdir(path.join(root, 'data'));
      await writeFile(path.join(root, 'public', 'index.html'), '<!DOCTYPE html><title>t</title>');
      await writeFile(path.join(root, '.env'), 'TOMTOM_API_KEY=DECOY-KEY');
      await writeFile(path.join(root, 'data', 'pretrip.db'), 'DECOY-PLACES');
      const h = await harness({ publicDir: path.join(root, 'public') });
      expect((await h.req({ path: '/' })).status).toBe(200);
      for (const p of ['/.env', '/../.env', '/..%2f.env', '/%2e%2e/.env', '/%2e%2e%2f.env', '/%5c..%5c.env', '/..%5c.env', '/data/pretrip.db', '/../data/pretrip.db', '/%2e%2e%2fdata%2fpretrip.db']) {
        const res = await h.req({ path: p });
        expect(res.status, p).toBe(404);
        expect(res.text, p).not.toContain('DECOY');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('an unlisted API path or method is a 404 and touches nothing', async () => {
    const h = await harness();
    for (const [method, p] of [
      ['GET', '/api/nope'],
      ['GET', '/api/places/1'],
      ['PUT', '/api/places'],
      ['PATCH', '/api/places/1'],
      ['POST', '/api/places/1'],
      ['DELETE', '/api/places'],
      ['POST', '/api/status'],
    ] as const) {
      const res = await h.req({ method, path: p, json: method === 'GET' ? undefined : { name: 'Home', address: ADDRESS } });
      expect(res.status, `${method} ${p}`).toBe(404);
      expect(res.body).toEqual({ error: 'Not found.' });
    }
    expect(h.calls).toHaveLength(0);
    expect(rowCount(h.db)).toBe(0);
  });

  test('a body over 4 KB is refused before it is read', async () => {
    const h = await harness();
    const res = await h.req({ method: 'POST', path: '/api/places', json: { name: 'Home', address: 'x'.repeat(5000) } });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'The request is too large.' });
    expect(h.calls).toHaveLength(0);
  });

  test('the body limit is exactly 4,096 bytes', async () => {
    const h = await harness();
    const json = JSON.stringify({ name: 'Home', address: '1 Main St' });
    const send = (bytes: number) =>
      h.req({ method: 'POST', path: '/api/places', body: json.padEnd(bytes, ' '), headers: { 'content-type': 'application/json' } });
    expect((await send(4096)).status).toBe(201);
    expect((await send(4097)).status).toBe(413);
  });

  for (const body of ['null', '"Home"', '7']) {
    test(`a JSON body that isn't an object or list (${body}) is refused as not valid JSON`, async () => {
      const h = await harness();
      const res = await h.req({ method: 'POST', path: '/api/places', body, headers: { 'content-type': 'application/json' } });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'The request body is not valid JSON.' });
    });
  }

  test('a dotfile inside the page folder is not served', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pretrip-public-'));
    try {
      await writeFile(path.join(dir, 'index.html'), '<!DOCTYPE html><title>t</title>');
      await writeFile(path.join(dir, '.secret'), 'TOMTOM_API_KEY=x');
      const h = await harness({ publicDir: dir });
      expect((await h.req({ path: '/' })).status).toBe(200);
      const res = await h.req({ path: '/.secret' });
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('TOMTOM');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('other unreadable requests get a fixed answer that echoes nothing', async () => {
    const h = await harness();
    // A broken percent-encoding in the path: the router's own error quotes it.
    const badPath = await h.req({ method: 'DELETE', path: '/api/places/%E0%A4%A' });
    expect(badPath.status).toBe(400);
    expect(badPath.body).toEqual({ error: 'The request could not be read.' });
    // A charset the JSON reader won't decode: its error quotes the charset.
    const badCharset = await h.req({ method: 'POST', path: '/api/places', body: '{"name":"Home","address":"1 Main St"}', headers: { 'content-type': 'application/json; charset=latin1' } });
    expect(badCharset.status).toBe(415);
    expect(badCharset.body).toEqual({ error: 'The request could not be read.' });
    expect(badPath.text + badCharset.text).not.toMatch(/%E0|latin1/i);
    // Routing ignores case, so /API/ errors are answered as the API too.
    const upper = await h.req({ method: 'DELETE', path: '/API/places/%E0%A4%A' });
    expect(upper.status).toBe(400);
    expect(upper.body).toEqual({ error: 'The request could not be read.' });
    expect(upper.headers['cache-control']).toBe('no-store');
    expect(h.logs).toEqual([]);
    expect(rowCount(h.db)).toBe(0);
  });

  test('a body that is not JSON gets a plain 400', async () => {
    const h = await harness();
    const res = await h.req({ method: 'POST', path: '/api/places', body: '{"name":', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'The request body is not valid JSON.' });
  });

  test('an unexpected error gets a fixed answer, and the log gets only its class', async () => {
    const h = await harness({
      geocode: async () => {
        throw new RangeError(`boom at ${ADDRESS}`);
      },
    });
    const res = await postPlace(h, 'Home', ADDRESS);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong on the server.' });
    expect(h.logs).toEqual(['[pretrip] Unexpected error (RangeError) on a POST API request']);
  });
});

describe('the key never leaves the server', () => {
  const leaky: [string, FetchLike][] = [
    ['an error body that quotes the URL', async (u) => json({ detailedError: { message: `Invalid key in ${u.href}` } }, 401)],
    ['a network error that quotes the URL', async (u) => Promise.reject(new TypeError(`fetch failed: ${u.href}`))],
    ['a matched address that quotes the URL', async (u) => json({ results: [{ position: { lat: 1, lon: 1 }, address: { freeformAddress: u.href.slice(0, 290) } }] })],
  ];
  for (const [what, fetchFn] of leaky) {
    test(`not in a response, a header or a log line, with ${what}`, async () => {
      const h = await harness({ fetch: fetchFn });
      const responses = [await postPlace(h, 'Home', ADDRESS), await h.req({ path: '/api/places' }), await h.req({ path: '/api/status' })];
      expect(h.calls.length).toBeGreaterThan(0);
      for (const res of responses) {
        for (const spelling of KEY_SPELLINGS) {
          expect(res.text).not.toContain(spelling);
          expect(headerText(res)).not.toContain(spelling);
        }
      }
      for (const spelling of KEY_SPELLINGS) expect(h.logs.join('\n')).not.toContain(spelling);
    });
  }
});

describe('the log names places, never their addresses', () => {
  test('save, duplicate, failure, no match and delete', async () => {
    let mode: 'ok' | 'fail' | 'none' = 'ok';
    const h = await harness({
      fetch: async (u) => {
        if (mode === 'fail') return json({}, 500);
        if (mode === 'none') return json({ results: [] });
        return json({ results: [{ position: { lat: 47.01234, lon: -122.91234 }, address: { freeformAddress: 'Matched Example Terrace' } }] });
      },
    });
    const id = (await postPlace(h, 'Home', ADDRESS)).body.place.id;
    await postPlace(h, 'home', ADDRESS);
    mode = 'fail';
    await postPlace(h, 'Work', ADDRESS);
    mode = 'none';
    await postPlace(h, 'Gym', ADDRESS);
    await h.req({ method: 'DELETE', path: `/api/places/${id}` });
    expect(h.logs).toEqual([
      '[pretrip] Saved place "Home"',
      '[pretrip] Could not save place "Work": TomTom HTTP 500',
      '[pretrip] Could not save place "Gym": no match for its address',
      '[pretrip] Deleted place "Home"',
    ]);
    const all = h.logs.join('\n');
    for (const leak of ['Example Terrace', 'Olympia', '47.01', '122.91']) expect(all).not.toContain(leak);
  });
});

describe('the page renders outside text safely', () => {
  test('the script never builds HTML from strings or runs strings as code', async () => {
    const files = (await readdir(PUBLIC_DIR)).filter((f) => f.endsWith('.js'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const src = await readFile(path.join(PUBLIC_DIR, f), 'utf8');
      expect(src, f).not.toMatch(
        /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|setAttribute\(\s*['"]on|srcdoc|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe|DOMParser|parseFromString|\.createRange\(/,
      );
    }
  });

  test("the page keeps its side of the API: the form posts, and saves are sent as JSON", async () => {
    const html = await readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    // If the script never loads, a native submit must not put the address in
    // the URL (and so in the browser's history).
    expect(html).toMatch(/<form id="add-place"[^>]*\smethod="post"/);
    const script = await readFile(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    expect(script).toContain("headers: { 'Content-Type': 'application/json' }");
    expect(script).toContain("method: 'POST'");
    expect(script).toContain("method: 'DELETE'");
  });

  test('the page has no inline script, inline style or event-handler attributes', async () => {
    const html = await readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  test('nothing asks the browser where you are', async () => {
    // Every page and server file, in every folder. The only mention allowed
    // is the header that tells the browser the page never asks.
    const allowed = "'Permissions-Policy': 'geolocation=(), camera=(), microphone=()'";
    let checked = 0;
    for (const root of [PUBLIC_DIR, path.join(PUBLIC_DIR, '..', 'src')]) {
      for (const f of await readdir(root, { recursive: true })) {
        if (!/\.(js|mjs|ts|html)$/.test(f) || f.endsWith('.test.ts')) continue;
        const src = (await readFile(path.join(root, f), 'utf8')).replace(allowed, '');
        // A boolean, so a failure names the file without printing it.
        expect(/geolocation|getCurrentPosition|watchPosition/i.test(src), f).toBe(false);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(8);
  });
});

describe('the wiring the real server uses (appDeps)', () => {
  test("by default TomTom is called with Node's fetch, redirects refused and a timeout signal", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const tripwire = globalThis.fetch;
    // Stands in for Node's fetch for this one test: answers like TomTom.
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://api.tomtom.com/')) return tripwire(input, init);
      seen.push({ url, init });
      return json({ results: [{ position: { lat: 47.01, lon: -122.91 }, address: { freeformAddress: 'Matched' } }] });
    };
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    let timeoutCalls: unknown[][] = [];
    try {
      const h = await harness({ fetch: 'real' });
      expect((await postPlace(h, 'Home', ADDRESS)).status).toBe(201);
      timeoutCalls = [...timeouts.mock.calls];
    } finally {
      globalThis.fetch = tripwire;
      timeouts.mockRestore();
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]?.init?.redirect).toBe('error');
    expect(seen[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    // The real server gives TomTom 5 seconds (no layer sets its own default).
    expect(timeoutCalls).toEqual([[5000]]);
  });

  test('by default the clock is the real one: saves are dated now, and the count starts again each UTC day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-08T23:58:00Z'));
      const h = await harness({ now: 'real' });
      expect((await postPlace(h, 'Home', ADDRESS)).status).toBe(201);
      expect(h.db.prepare('SELECT created_at FROM places').pluck().get()).toBe('2026-12-08T23:58:00.000Z');
      expect((await h.req({ path: '/api/status' })).body.tomtom.requestsToday).toBe(1);
      vi.setSystemTime(new Date('2026-12-09T00:01:00Z'));
      expect((await h.req({ path: '/api/status' })).body.tomtom.requestsToday).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('by default the daily TomTom limit is 2,000', async () => {
    const h = await harness();
    expect((await h.req({ path: '/api/status' })).body.tomtom.dailyLimit).toBe(2000);
    expect(h.usage.limit).toBe(2000);
  });

  test("status reports which settings are missing, from the server's settings", async () => {
    const none = await harness({ key: undefined, userAgent: undefined });
    expect((await none.req({ path: '/api/status' })).body).toMatchObject({ tomtom: { keySet: false, requestsToday: 0, dailyLimit: 2000, last: null }, nws: { userAgentSet: false, last: null } });
    const both = await harness({ userAgent: 'pretrip (x@example.invalid)' });
    const body = (await both.req({ path: '/api/status' })).body;
    expect(body.tomtom.keySet).toBe(true);
    expect(body.nws.userAgentSet).toBe(true);
  });
});
