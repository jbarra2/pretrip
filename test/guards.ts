// The rules behind test/setup.ts's tripwires, as plain functions so they can
// be tested without touching the network or the disk.

import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');

// Tests may only reach a test server on this host.
export const ALLOWED_HOST = '127.0.0.1';

// pretrip's own port (the default, and PORT if set), where the real server
// with real places and keys may be running. Compared as numbers, so "04310"
// is the same port.
export function reservedPorts(env: Readonly<Record<string, string | undefined>>): Set<number> {
  return new Set([4310, Number(env.PORT)].filter((p) => Number.isInteger(p) && p > 0));
}

export function networkAllowed(host: string, port: unknown, reserved: ReadonlySet<number>): boolean {
  return host === ALLOWED_HOST && !reserved.has(Number(port));
}

// Folders that hold the owner's real data: the database with saved places,
// and the recordings from a real-key run. No test may write, create or delete
// anything in them.
export const PROTECTED_DIRS = [path.join(ROOT, 'data'), path.join(ROOT, 'test', 'fixtures', 'recorded')];

function same(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function isProtectedPath(target: unknown): boolean {
  let p: string;
  if (typeof target === 'string') p = target;
  else if (target instanceof URL) p = target.protocol === 'file:' ? decodeURIComponent(target.pathname.replace(/^\/([A-Za-z]:)/, '$1')) : '';
  else if (Buffer.isBuffer(target)) p = target.toString('utf8');
  else return false;
  if (!p) return false;
  const resolved = path.resolve(p);
  return PROTECTED_DIRS.some((dir) => same(resolved, dir) || same(resolved.slice(0, dir.length + 1), dir + path.sep));
}
