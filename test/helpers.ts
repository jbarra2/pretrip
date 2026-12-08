// Shared test helpers: the real app on a real 127.0.0.1 port, with a real
// in-memory database and a fake TomTom. Places are made up.

import type { Server } from 'node:http';
import { request } from 'node:http';
import { appDeps, createApp, listen, portOf } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';
import { consoleLog } from '../src/log.ts';
import type { FetchLike } from '../src/upstream.ts';
import type { Usage } from '../src/usage.ts';

// A key with characters that URL encoding changes, like a real key could.
export const KEY = 'FAKE+TOMTOM/KEY-FOR-TESTS';
export const KEY_SPELLINGS = [KEY, encodeURIComponent(KEY), new URLSearchParams({ k: KEY }).toString().slice(2)];
export const NOW = new Date('2026-12-08T19:00:00Z');

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// A made-up geocoder: any address matches at a fixed point, except ones
// containing "Nowhere", which match nothing.
export function geocodeBody(address: string, over: Record<string, unknown> = {}) {
  if (address.includes('Nowhere')) return { summary: { numResults: 0 }, results: [] };
  return {
    summary: { numResults: 1 },
    results: [{ type: 'Point Address', address: { freeformAddress: `${address} (matched)` }, position: { lat: 47.01, lon: -122.91 }, ...over }],
  };
}

export function addressOf(url: URL): string {
  const m = /^\/search\/2\/geocode\/(.*)\.json$/.exec(url.pathname);
  if (!m?.[1]) throw new Error(`unexpected TomTom path ${url.pathname}`);
  return decodeURIComponent(m[1]);
}

export const fakeTomTom: FetchLike = async (url) => json(geocodeBody(addressOf(url)));

export interface Harness {
  db: Db;
  usage: Usage;
  logs: string[];
  calls: URL[];
  port: number;
  server: Server;
  req: (opts: ReqOpts) => Promise<Res>;
  close: () => Promise<void>;
}

export interface StartOptions {
  // A fake TomTom. 'real' uses the app's own default (Node's fetch), which
  // the test setup's tripwire stops before anything leaves the machine.
  fetch?: FetchLike | 'real';
  key?: string | undefined;
  userAgent?: string | undefined;
  limit?: number;
  timeoutMs?: number;
  publicDir?: string;
  // 'real' uses the app's own default clock (tests fake Date with vi instead).
  now?: 'real';
  geocode?: (address: string) => Promise<unknown>;
}

export async function start(opts: StartOptions = {}): Promise<Harness> {
  const db = openDb(':memory:');
  const logs: string[] = [];
  const calls: URL[] = [];
  const inner = opts.fetch === 'real' ? undefined : (opts.fetch ?? fakeTomTom);
  const recording: FetchLike | undefined = inner
    ? (url, init) => {
        calls.push(new URL(url));
        return inner(url, init);
      }
    : undefined;
  const deps = appDeps({
    config: { tomtomKey: 'key' in opts ? opts.key : KEY, nwsUserAgent: 'userAgent' in opts ? opts.userAgent : 'pretrip-tests (nobody@example.invalid)' },
    db,
    log: consoleLog((line) => logs.push(line)),
    now: opts.now === 'real' ? undefined : () => NOW,
    fetch: recording,
    tomtomDailyLimit: opts.limit,
    timeoutMs: opts.timeoutMs,
    publicDir: opts.publicDir,
  });
  if (opts.geocode) deps.tomtom.geocode = opts.geocode as typeof deps.tomtom.geocode;
  const app = createApp(deps);
  const server = await listen(app, 0);
  const port = portOf(server);
  const usage = deps.usage;
  return {
    db,
    usage,
    logs,
    calls,
    port,
    server,
    req: (o) => send(port, o),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

export interface ReqOpts {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  json?: unknown;
}

export interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  body: any;
}

// node:http rather than fetch, so tests can send any Host, Origin or
// Sec-Fetch-Site header and any raw path, as a hostile page or tool could.
export function send(port: number, o: ReqOpts): Promise<Res> {
  const headers: Record<string, string> = { host: `127.0.0.1:${port}`, ...o.headers };
  let body = o.body;
  if (o.json !== undefined) {
    body = JSON.stringify(o.json);
    headers['content-type'] ??= 'application/json';
  }
  if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body: parsed });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

export function postPlace(h: Harness, name: string, address: string, headers: Record<string, string> = {}) {
  return h.req({ method: 'POST', path: '/api/places', json: { name, address }, headers });
}

export function rowCount(db: Db): number {
  return (db.prepare('SELECT count(*) AS n FROM places').get() as { n: number }).n;
}
