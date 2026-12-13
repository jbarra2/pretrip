// The guarantees the setup file gives every other test. If these fail, the
// time-zone and offline tests elsewhere could pass for the wrong reason.
// This file must not import test/setup.ts: importing it would run it, and the
// tests would pass even if vitest stopped loading it for every file.

import { execFile } from 'node:child_process';
import fs, { mkdirSync } from 'node:fs';
import fsp, { mkdir, writeFile } from 'node:fs/promises';
import { createServer, get as httpGet, request as httpRequest } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { get as httpsGet, request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { isMainThread } from 'node:worker_threads';
import { describe, expect, test } from 'vitest';
import { ROOT } from './guards.ts';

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

  // The real server may be running on pretrip's port, so this never dials it.
  // A child process is told a decoy port of ours is PORT, and must refuse it,
  // by fetch and by node:http, before anything reaches the decoy.
  test("the server's own PORT is refused, by fetch and node:http, before anything is sent", { timeout: 30000 }, async () => {
    let hits = 0;
    const decoy = createServer((_req, res) => {
      hits += 1;
      res.end('{}');
    });
    await new Promise<void>((resolve) => decoy.listen(0, '127.0.0.1', resolve));
    const { port } = decoy.address() as AddressInfo;
    try {
      const script = [
        "import http from 'node:http';",
        'const out = [];',
        "await fetch(`http://127.0.0.1:${process.env.PORT}/`).then(() => out.push('fetch reached'), (e) => out.push(e.message));",
        "try { http.request({ host: '127.0.0.1', port: process.env.PORT, path: '/' }).end(); out.push('http reached'); } catch (e) { out.push(e.message); }",
        "try { http.request({ host: '127.0.0.1', port: '0' + process.env.PORT, path: '/' }).end(); out.push('http reached'); } catch (e) { out.push(e.message); }",
        'console.log(JSON.stringify(out));',
      ].join('\n');
      const setup = pathToFileURL(path.join(import.meta.dirname, 'setup.ts')).href;
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(process.execPath, ['--import', setup, '--input-type=module', '-e', script], { env: { ...process.env, PORT: String(port) }, timeout: 20000 }, (err, out) =>
          err ? reject(err) : resolve(out),
        );
      });
      const results = JSON.parse(stdout.trim().split('\n').at(-1) ?? '[]') as string[];
      expect(results).toEqual([
        `tests must stay offline (tried http://127.0.0.1:${port})`,
        `tests must stay offline (tried http://127.0.0.1:${port})`,
        `tests must stay offline (tried http://127.0.0.1:0${port})`,
      ]);
      expect(hits).toBe(0);
    } finally {
      decoy.closeAllConnections();
      await new Promise((resolve) => decoy.close(resolve));
    }
  });

  // These paths hold a NUL byte, which Node itself refuses before it touches
  // the disk. With the guard working, the guard's own error comes first; with
  // it broken, Node's error does. Either way nothing is written.
  test('nothing may be written, created or deleted in data/ or test/fixtures/recorded/', async () => {
    const inData = path.join(ROOT, 'data', 'guard\0test');
    const inRecorded = path.join(ROOT, 'test', 'fixtures', 'recorded', 'guard\0test.json');
    const message = 'tests must not change data/ or test/fixtures/recorded/';
    expect(() => mkdirSync(inData, { recursive: true })).toThrow(message);
    expect(() => fs.writeFileSync(inData, 'x')).toThrow(message);
    expect(() => fs.rmSync(inData)).toThrow(message);
    expect(() => fs.renameSync(path.join(ROOT, 'no-such-file\0'), inData)).toThrow(message);
    await expect(mkdir(inRecorded, { recursive: true })).rejects.toThrow(message);
    await expect(writeFile(inRecorded, 'x')).rejects.toThrow(message);
    await expect(fsp.rm(inRecorded)).rejects.toThrow(message);
    await expect(fsp.unlink(inData)).rejects.toThrow(message);
  });

  test('TLS connections are refused', () => {
    expect(() => tlsConnect({ host: 'tripwire.invalid', port: 443 })).toThrow('tests must stay offline (tried a TLS connection)');
  });

  test('node:http options that override the URL are checked too', () => {
    expect(() => httpRequest('http://127.0.0.1/', { host: 'tripwire.invalid' })).toThrow('tests must stay offline (tried http://tripwire.invalid)');
    expect(() => httpGet('http://127.0.0.1/', { hostname: 'tripwire.invalid' })).toThrow('tests must stay offline');
  });

  test('node:http is refused except to 127.0.0.1, and node:https always', () => {
    expect(() => httpGet('http://tripwire.invalid/x?key=SECRET-KEY')).toThrow('tests must stay offline (tried http://tripwire.invalid)');
    expect(() => httpRequest({ host: 'tripwire.invalid', path: '/' })).toThrow('tests must stay offline');
    expect(() => httpRequest({ hostname: 'localhost', path: '/' })).toThrow('tests must stay offline');
    expect(() => httpsGet('https://tripwire.invalid/')).toThrow('tests must stay offline (tried https://tripwire.invalid)');
    expect(() => httpsRequest({ host: '127.0.0.1', path: '/' })).toThrow('tests must stay offline');
  });
});
