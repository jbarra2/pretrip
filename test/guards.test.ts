// The tripwire rules themselves, with no network or disk access.

import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { isProtectedPath, networkAllowed, PROTECTED_DIRS, reservedPorts, ROOT } from './guards.ts';

describe('networkAllowed', () => {
  const reserved = reservedPorts({});

  test("pretrip's own port 4310 is reserved, however it is written", () => {
    expect(reserved.has(4310)).toBe(true);
    expect(networkAllowed('127.0.0.1', 4310, reserved)).toBe(false);
    expect(networkAllowed('127.0.0.1', '4310', reserved)).toBe(false);
    expect(networkAllowed('127.0.0.1', '04310', reserved)).toBe(false);
  });

  test('PORT from the environment is reserved too', () => {
    const withPort = reservedPorts({ PORT: '5123' });
    expect(networkAllowed('127.0.0.1', '5123', withPort)).toBe(false);
    expect(networkAllowed('127.0.0.1', '5123', reserved)).toBe(true);
  });

  test('a test server on 127.0.0.1 is allowed, and nothing else', () => {
    expect(networkAllowed('127.0.0.1', '50123', reserved)).toBe(true);
    expect(networkAllowed('127.0.0.1', '', reserved)).toBe(true);
    for (const host of ['localhost', 'api.tomtom.com', '127.0.0.2', '[::1]', '127.0.0.1.nip.io', '']) {
      expect(networkAllowed(host, '50123', reserved), host).toBe(false);
    }
  });
});

describe('isProtectedPath', () => {
  test('data/ and test/fixtures/recorded/, and anything inside them, are protected', () => {
    expect(PROTECTED_DIRS).toEqual([path.join(ROOT, 'data'), path.join(ROOT, 'test', 'fixtures', 'recorded')]);
    for (const p of [
      path.join(ROOT, 'data'),
      path.join(ROOT, 'data', 'pretrip.db'),
      path.join(ROOT, 'data', 'a', 'b'),
      path.join(ROOT, 'test', 'fixtures', 'recorded'),
      path.join(ROOT, 'test', 'fixtures', 'recorded', 'nws-points.json'),
      path.join(ROOT, 'src', '..', 'data', 'x'),
    ]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
    expect(isProtectedPath(Buffer.from(path.join(ROOT, 'data', 'x')))).toBe(true);
  });

  test('a relative path is read from the current folder', () => {
    const cwd = process.cwd();
    try {
      process.chdir(ROOT);
      expect(isProtectedPath('data/pretrip.db')).toBe(true);
      expect(isProtectedPath('test/fixtures/recorded/x.json')).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });

  test('other folders, including look-alike names, are not protected', () => {
    for (const p of [
      path.join(ROOT, 'database'),
      path.join(ROOT, 'data-old', 'x'),
      path.join(ROOT, 'test', 'fixtures', 'tomtom-geocode.json'),
      path.join(ROOT, 'test', 'fixtures', 'recorded-copy'),
      path.join(ROOT, 'src', 'db.ts'),
    ]) {
      expect(isProtectedPath(p), p).toBe(false);
    }
    expect(isProtectedPath(42)).toBe(false);
  });

  test.runIf(process.platform === 'win32')('on Windows, a different letter case is the same folder', () => {
    expect(isProtectedPath(path.join(ROOT, 'DATA', 'pretrip.db'))).toBe(true);
  });
});
