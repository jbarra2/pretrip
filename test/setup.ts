// Runs before every test file.

import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

// A machine time zone far from Los Angeles, with daylight saving on the other
// side of the year, so any time worked out in the machine's zone instead of
// the place's zone fails the assertions.
process.env.TZ = 'Pacific/Auckland';

// Tripwires: tests never call the live APIs. Only 127.0.0.1 (a test server)
// is let through. The refusal happens before anything is sent, and quotes
// only the origin, never a path or query where a key could be.
const ALLOWED_HOST = '127.0.0.1';

function refuse(origin: string): never {
  throw new Error(`tests must stay offline (tried ${origin})`);
}

const nodeFetch = globalThis.fetch;
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== ALLOWED_HOST) refuse(url.origin);
  return nodeFetch(input, init);
};

// node:http and node:https, for anything that doesn't use fetch.
function hostOf(first: unknown): string {
  if (typeof first === 'string' || first instanceof URL) return new URL(String(first)).hostname;
  const opts = (first ?? {}) as { hostname?: unknown; host?: unknown };
  const host = opts.hostname ?? opts.host;
  return typeof host === 'string' ? host : 'localhost';
}

const httpRequest = http.request;
const httpGet = http.get;
Object.assign(http, {
  request: (...args: Parameters<typeof http.request>) => {
    const host = hostOf(args[0]);
    if (host !== ALLOWED_HOST) refuse(`http://${host}`);
    return httpRequest(...args);
  },
  get: (...args: Parameters<typeof http.get>) => {
    const host = hostOf(args[0]);
    if (host !== ALLOWED_HOST) refuse(`http://${host}`);
    return httpGet(...args);
  },
});
// No test needs https at all.
Object.assign(https, {
  request: (...args: unknown[]) => refuse(`https://${hostOf(args[0])}`),
  get: (...args: unknown[]) => refuse(`https://${hostOf(args[0])}`),
});
// Named imports (import { request } from 'node:http') see the replacements.
syncBuiltinESMExports();
