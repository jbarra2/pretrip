// src/server.ts itself, run the way npm start runs it, as its own Node
// process (with the test setup's network block loaded first). It uses a temp
// data folder and a free port, never data/ or pretrip's own port.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { openDb } from '../src/db.ts';
import { placeStore } from '../src/places.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const SETUP = pathToFileURL(path.join(ROOT, 'test', 'setup.ts')).href;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pretrip-entry-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

async function occupy(): Promise<{ port: number; server: Server }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, server };
}

async function freePort(): Promise<number> {
  const { port, server } = await occupy();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

interface Run {
  ready: Promise<void>;
  exit: Promise<number>;
  output: () => string;
  // Resolves once the output holds the text. The start-up lines can arrive
  // in separate chunks, so a check for a later line waits for that line.
  saw: (text: string) => Promise<void>;
}

function runServer(env: Record<string, string>): Run {
  const child = spawn(process.execPath, ['--import', SETUP, path.join('src', 'server.ts')], {
    cwd: ROOT,
    env: { ...process.env, TOMTOM_API_KEY: '', NWS_USER_AGENT: '', PORT: '', PRETRIP_DATA_DIR: '', PRETRIP_BUFFER_MINUTES: '', ...env },
  });
  let out = '';
  child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
  child.stderr.on('data', (c: Buffer) => (out += c.toString('utf8')));
  const exit = new Promise<number>((resolve) => child.on('exit', (code) => resolve(code ?? -1)));
  const saw = (text: string) => {
    const seen = new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (out.includes(text)) {
          clearInterval(timer);
          resolve();
        }
      }, 20);
      void exit.then((code) => {
        clearInterval(timer);
        if (out.includes(text)) resolve();
        else reject(new Error(`server exited with ${code} before printing "${text}": ${out}`));
      });
    });
    seen.catch(() => {});
    return seen;
  };
  const ready = saw('Running at');
  cleanups.push(async () => {
    if (child.exitCode === null) {
      child.kill();
      await exit;
    }
  });
  return { ready, exit, output: () => out, saw };
}

describe('npm start (src/server.ts)', () => {
  test('serves the places saved in the data folder, with the settings from the environment', { timeout: 30000 }, async () => {
    const dir = await tempDir();
    const seeded = openDb(path.join(dir, 'pretrip.db'));
    placeStore(seeded).add({ name: 'Seeded', address: '1 Example St', matchedAddress: '1 Example St (test)', lat: 47, lon: -122 }, new Date('2026-12-08T00:00:00Z'));
    seeded.close();

    const port = await freePort();
    const run = runServer({ PORT: String(port), PRETRIP_DATA_DIR: dir, TOMTOM_API_KEY: 'ENTRY-TEST-KEY' });
    await run.ready;
    expect(run.output()).toContain(`Running at http://127.0.0.1:${port}/`);

    const places = (await (await fetch(`http://127.0.0.1:${port}/api/places`)).json()) as { places: { name: string }[] };
    expect(places.places.map((p: { name: string }) => p.name)).toEqual(['Seeded']);
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    expect(status).toMatchObject({ tomtom: { keySet: true, requestsToday: 0, dailyLimit: 2000, last: null }, nws: { userAgentSet: false, last: null } });
    // The NWS line is the last start-up line, so once it is out, a TomTom
    // line would be too.
    await run.saw('NWS_USER_AGENT is not set: weather is unavailable.');
    expect(run.output()).not.toContain('TOMTOM_API_KEY is not set');
    expect(run.output()).not.toContain('ENTRY-TEST-KEY');
  });

  test('the leave-by buffer comes from PRETRIP_BUFFER_MINUTES', { timeout: 30000 }, async () => {
    const dir = await tempDir();
    const seeded = openDb(path.join(dir, 'pretrip.db'));
    const ids = ['Start', 'End'].map((name, i) => {
      const saved = placeStore(seeded).add({ name, address: `${i + 1} Example St`, matchedAddress: `${i + 1} Example St (test)`, lat: 47 + i / 10, lon: -122 }, new Date('2026-12-08T00:00:00Z'));
      if (saved === 'full') throw new Error('places full');
      return saved.id;
    });
    seeded.close();

    const port = await freePort();
    const run = runServer({ PORT: String(port), PRETRIP_DATA_DIR: dir, PRETRIP_BUFFER_MINUTES: '25' });
    await run.ready;
    // With no TomTom key no route is asked for, and the answer still names the buffer.
    const res = await fetch(`http://127.0.0.1:${port}/api/trip?from=${ids[0]}&to=${ids[1]}&arriveBy=17:30`, { headers: { 'X-Pretrip': '1' } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { bufferMinutes: number }).bufferMinutes).toBe(25);
  });

  test('with no keys it still starts, and says which are missing', { timeout: 30000 }, async () => {
    const dir = await tempDir();
    const run = runServer({ PORT: String(await freePort()), PRETRIP_DATA_DIR: dir });
    await run.ready;
    await run.saw('TOMTOM_API_KEY is not set: addresses and routes are unavailable.');
    await run.saw('NWS_USER_AGENT is not set: weather is unavailable.');
  });

  test('a bad PORT stops it with a message that names PORT, not its value', { timeout: 30000 }, async () => {
    const dir = await tempDir();
    const run = runServer({ PORT: '99999', PRETRIP_DATA_DIR: dir });
    expect(await run.exit).toBe(1);
    expect(run.output()).toContain('PORT must be a whole number from 1024 to 65535');
    expect(run.output()).not.toContain('99999');
  });

  test('a port already in use stops it with a plain message', { timeout: 30000 }, async () => {
    const dir = await tempDir();
    const taken = await occupy();
    cleanups.push(() => new Promise((resolve) => taken.server.close(() => resolve())));
    const run = runServer({ PORT: String(taken.port), PRETRIP_DATA_DIR: dir });
    expect(await run.exit).toBe(1);
    expect(run.output()).toContain(`port ${taken.port} is in use`);
  });
});
