// The guarantees the setup file gives every other test. If these fail, the
// time-zone and offline tests elsewhere could pass for the wrong reason.
// This file must not import test/setup.ts: importing it would run it, and the
// tests would pass even if vitest stopped loading it for every file.

import { createServer, get as httpGet, request as httpRequest } from 'node:http';
import { get as httpsGet, request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { isMainThread } from 'node:worker_threads';
import { describe, expect, test } from 'vitest';

describe('test setup', () => {
  test('each test file runs in its own process, not a worker thread', () => {
    // A worker thread shares its process's time zone with every other test
    // file running at the same time.
    expect(isMainThread).toBe(true);
  });

  test('tests run in a machine time zone far from Los Angeles', () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('Pacific/Auckland');
    // Mid-December is summer in Auckland: UTC+13, so 13 hours ahead.
    expect(new Date('2026-12-08T00:00:00Z').getTimezoneOffset()).toBe(-13 * 60);
  });

  // .invalid names never resolve, so even with the tripwire broken these
  // requests could not reach anything: they would fail with a different error.
  test('fetch is refused, given a string, a URL or a Request', async () => {
    await expect(fetch('https://tripwire.invalid/')).rejects.toThrow('tests must stay offline (tried https://tripwire.invalid)');
    await expect(fetch(new URL('https://tripwire.invalid/points/47.6,-122.3'))).rejects.toThrow('tests must stay offline');
    await expect(fetch(new Request('https://tripwire.invalid/r'))).rejects.toThrow('tests must stay offline');
    await expect(fetch('https://tripwire.invalid/?via=127.0.0.1')).rejects.toThrow('tests must stay offline');
  });

  test('only the host 127.0.0.1 is let through, and nothing is sent before a refusal', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(fetch(`http://localhost:${port}/`)).rejects.toThrow('tests must stay offline (tried http://localhost:');
      expect(hits).toBe(0);
      const ok = await fetch(`http://127.0.0.1:${port}/`);
      expect(ok.status).toBe(200);
      expect(hits).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('the tripwire does not quote the path or query, where a key could be', async () => {
    const err = await fetch('https://tripwire.invalid/x?key=SECRET-KEY').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain('SECRET-KEY');
  });

  test('node:http is refused except to 127.0.0.1, and node:https always', () => {
    expect(() => httpGet('http://tripwire.invalid/x?key=SECRET-KEY')).toThrow('tests must stay offline (tried http://tripwire.invalid)');
    expect(() => httpRequest({ host: 'tripwire.invalid', path: '/' })).toThrow('tests must stay offline');
    expect(() => httpRequest({ hostname: 'localhost', path: '/' })).toThrow('tests must stay offline');
    expect(() => httpsGet('https://tripwire.invalid/')).toThrow('tests must stay offline (tried https://tripwire.invalid)');
    expect(() => httpsRequest({ host: '127.0.0.1', path: '/' })).toThrow('tests must stay offline');
  });
});
