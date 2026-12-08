// Runs before every test file, and is loaded first (--import) into every Node
// process a test starts.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import tls from 'node:tls';
import { isProtectedPath, networkAllowed, reservedPorts } from './guards.ts';

// A machine time zone far from Los Angeles, with daylight saving on the other
// side of the year, so any time worked out in the machine's zone instead of
// the place's zone fails the assertions.
process.env.TZ = 'Pacific/Auckland';

// Network tripwires: tests never call the live APIs or the real pretrip
// server. The refusal happens before anything is sent, and quotes only the
// origin, never a path or query where a key could be.
const RESERVED = reservedPorts(process.env);

function refuse(origin: string): never {
  throw new Error(`tests must stay offline (tried ${origin})`);
}

const nodeFetch = globalThis.fetch;
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!networkAllowed(url.hostname, url.port, RESERVED)) refuse(url.origin);
  return nodeFetch(input, init);
};

// node:http and node:https, for anything that doesn't use fetch. Node reads
// the target from a URL or options object first, then from an options object
// second, which overrides it, so both are checked.
function targets(args: unknown[]): { host: string; port: string }[] {
  const found: { host: string; port: string }[] = [];
  const [first, second] = args;
  if (typeof first === 'string' || first instanceof URL) {
    const u = new URL(String(first));
    found.push({ host: u.hostname, port: u.port });
  }
  for (const o of [first, second]) {
    if (o && typeof o === 'object' && !(o instanceof URL) && typeof o !== 'function') {
      const opts = o as { hostname?: unknown; host?: unknown; port?: unknown };
      const host = opts.hostname ?? opts.host;
      if (host !== undefined || opts.port !== undefined) {
        found.push({ host: typeof host === 'string' ? host : 'localhost', port: opts.port === undefined ? '' : String(opts.port) });
      }
    }
  }
  if (found.length === 0) found.push({ host: 'localhost', port: '' });
  return found;
}

function guardHttp(args: unknown[]) {
  for (const t of targets(args)) {
    if (!networkAllowed(t.host, t.port, RESERVED)) refuse(`http://${t.host}${t.port ? `:${t.port}` : ''}`);
  }
}

const httpRequest = http.request;
const httpGet = http.get;
Object.assign(http, {
  request: (...args: Parameters<typeof http.request>) => {
    guardHttp(args);
    return httpRequest(...args);
  },
  get: (...args: Parameters<typeof http.get>) => {
    guardHttp(args);
    return httpGet(...args);
  },
});
// No test needs https or TLS at all.
Object.assign(https, {
  request: (...args: unknown[]) => refuse(`https://${targets(args)[0]?.host ?? 'localhost'}`),
  get: (...args: unknown[]) => refuse(`https://${targets(args)[0]?.host ?? 'localhost'}`),
});
Object.assign(tls, {
  connect: () => refuse('a TLS connection'),
});

// Disk tripwires: no test may write, create or delete anything in data/ (the
// real saved places) or test/fixtures/recorded/ (real-key recordings). The
// check runs before Node touches the path.
function guardPath(name: string, target: unknown) {
  if (isProtectedPath(target)) throw new Error(`tests must not change data/ or test/fixtures/recorded/ (tried ${name})`);
}

function wrapSync<T extends (...args: any[]) => any>(name: string, fn: T): T {
  return ((...args: any[]) => {
    guardPath(name, args[0]);
    if (name === 'copyFileSync' || name === 'renameSync') guardPath(name, args[1]);
    return fn(...args);
  }) as T;
}

function wrapAsync<T extends (...args: any[]) => Promise<any>>(name: string, fn: T): T {
  return (async (...args: any[]) => {
    guardPath(name, args[0]);
    if (name === 'copyFile' || name === 'rename') guardPath(name, args[1]);
    return fn(...args);
  }) as T;
}

const syncNames = ['mkdirSync', 'writeFileSync', 'appendFileSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'copyFileSync', 'renameSync'] as const;
const asyncNames = ['mkdir', 'writeFile', 'appendFile', 'rm', 'rmdir', 'unlink', 'copyFile', 'rename'] as const;
for (const name of syncNames) Object.assign(fs, { [name]: wrapSync(name, fs[name] as (...a: any[]) => any) });
for (const name of asyncNames) Object.assign(fsp, { [name]: wrapAsync(name, fsp[name] as (...a: any[]) => Promise<any>) });

// Named imports (import { request } from 'node:http', import { mkdir } from
// 'node:fs/promises') see the replacements.
syncBuiltinESMExports();
