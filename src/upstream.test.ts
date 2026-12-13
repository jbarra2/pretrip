import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { describe, expect, test, vi } from 'vitest';
import { DEFAULT_MAX_BYTES, DEFAULT_TIMEOUT_MS, getJson, realFetch, UpstreamError, type FetchLike } from './upstream.ts';

const ORIGIN = 'https://api.tomtom.com';
const KEY = 'FAKE+KEY/abc';

function url(path = '/search/2/geocode/x.json'): URL {
  const u = new URL(path, ORIGIN);
  u.searchParams.set('key', KEY);
  return u;
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
}

async function failure(p: Promise<unknown>): Promise<UpstreamError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(UpstreamError);
  return err as UpstreamError;
}

describe('getJson', () => {
  test('returns the parsed body, calling fetch with redirects refused and a signal', async () => {
    const calls: { url: URL; init: RequestInit }[] = [];
    const fetchFn: FetchLike = async (u, init) => {
      calls.push({ url: u, init });
      return json({ ok: 1 });
    };
    await expect(getJson(fetchFn, url(), { origin: ORIGIN, headers: { Accept: 'application/json' } })).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.redirect).toBe('error');
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.init.headers).toEqual({ Accept: 'application/json' });
  });

  test('refuses a URL on any other origin without calling fetch', async () => {
    let called = false;
    const fetchFn: FetchLike = async () => {
      called = true;
      return json({});
    };
    for (const other of ['https://api.tomtom.com.evil.example/x', 'http://api.tomtom.com/x', 'https://api.tomtom.com:8443/x']) {
      const err = await failure(getJson(fetchFn, new URL(other), { origin: ORIGIN, headers: {} }));
      expect(err.kind, other).toBe('refused');
    }
    expect(called).toBe(false);
  });

  test('an HTTP error carries the status only, never the body or the URL', async () => {
    const fetchFn: FetchLike = async (u) => json({ detailedError: { message: `bad key in ${u.href}` } }, { status: 403 });
    const err = await failure(getJson(fetchFn, url(), { origin: ORIGIN, headers: {} }));
    expect(err.kind).toBe('http');
    expect(err.status).toBe(403);
    expect(err.message).toBe('HTTP 403');
  });

  test('a network error never carries its message, which can quote the URL', async () => {
    const fetchFn: FetchLike = async (u) => {
      throw new TypeError(`fetch failed for ${u.href}`);
    };
    const err = await failure(getJson(fetchFn, url(), { origin: ORIGIN, headers: {} }));
    expect(err.kind).toBe('network');
    expect(err.message).toBe('network error');
    // Nothing of the original error is attached, not even as its cause.
    expect(err.cause).toBeUndefined();
    expect(inspect(err, { depth: 5 })).not.toContain('FAKE');
  });

  test('a fetch that never answers times out, and its signal fires', async () => {
    let signal: AbortSignal | undefined;
    const fetchFn: FetchLike = (_u, init) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    };
    const err = await failure(getJson(fetchFn, url(), { origin: ORIGIN, headers: {}, timeoutMs: 100 }));
    expect(err.kind).toBe('timeout');
    expect(signal?.aborted).toBe(true);
  });

  test('a fetch that ignores its signal still times out', async () => {
    const fetchFn: FetchLike = () => new Promise<Response>(() => {});
    const err = await failure(getJson(fetchFn, url(), { origin: ORIGIN, headers: {}, timeoutMs: 100 }));
    expect(err.kind).toBe('timeout');
  });

  test('a body that never finishes times out', async () => {
    const fetchFn: FetchLike = async () =>
      new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"results":')) }), { status: 200 });
    const err = await failure(getJson(fetchFn, url(), { origin: ORIGIN, headers: {}, timeoutMs: 100 }));
    expect(err.kind).toBe('timeout');
  });

  test('with no timeout given, the request gets 5 seconds', async () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(5000);
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    try {
      await getJson(async () => json({}), url(), { origin: ORIGIN, headers: {} });
      expect(timeouts.mock.calls).toEqual([[5000]]);
    } finally {
      timeouts.mockRestore();
    }
  });

  test('a declared length over the cap is refused before the body is read', async () => {
    let pulled = false;
    const fetchFn: FetchLike = async () =>
      new Response(
        new ReadableStream(
          {
            pull(c) {
              pulled = true;
              c.enqueue(new TextEncoder().encode('{}'));
              c.close();
            },
          },
          // Pulls only when something reads, not ahead of time.
          { highWaterMark: 0 },
        ),
        { status: 200, headers: { 'content-length': '999999999' } },
      );
    expect((await failure(getJson(fetchFn, url(), { origin: ORIGIN, headers: {}, maxBytes: 1000 }))).kind).toBe('too-large');
    expect(pulled).toBe(false);
  });

  test('with no cap given, a body over 4 MB is refused and one under it is read', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(4 * 1024 * 1024 + 10) });
    const small = JSON.stringify({ pad: 'x'.repeat(3 * 1024 * 1024) });
    expect(DEFAULT_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect((await failure(getJson(async () => new Response(big), url(), { origin: ORIGIN, headers: {} }))).kind).toBe('too-large');
    await expect(getJson(async () => new Response(small), url(), { origin: ORIGIN, headers: {} })).resolves.toHaveProperty('pad');
  });

  test('a body over the cap is refused, whether or not its length is declared', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(2000) });
    const declared: FetchLike = async () => new Response(big, { status: 200, headers: { 'content-length': String(big.length) } });
    const streamed: FetchLike = async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(big));
            c.close();
          },
        }),
        { status: 200 },
      );
    expect((await failure(getJson(declared, url(), { origin: ORIGIN, headers: {}, maxBytes: 1000 }))).kind).toBe('too-large');
    expect((await failure(getJson(streamed, url(), { origin: ORIGIN, headers: {}, maxBytes: 1000 }))).kind).toBe('too-large');
    // The same body under a bigger cap is read.
    await expect(getJson(streamed, url(), { origin: ORIGIN, headers: {}, maxBytes: 5000 })).resolves.toEqual({ pad: 'x'.repeat(2000) });
  });

  test('a body that is not JSON is refused', async () => {
    const fetchFn: FetchLike = async () => new Response('<html>oops</html>', { status: 200 });
    expect((await failure(getJson(fetchFn, url(), { origin: ORIGIN, headers: {} }))).kind).toBe('not-json');
  });
});

describe("getJson with Node's real fetch, against a test server on 127.0.0.1", () => {
  test('a redirect is refused, not followed', async () => {
    let followed = false;
    const server = createServer((req, res) => {
      if (req.url === '/redirect') res.writeHead(302, { location: '/ok' }).end();
      else {
        followed = true;
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      // realFetch is what the server uses by default.
      const err = await failure(getJson(realFetch, new URL('/redirect', origin), { origin, headers: {} }));
      expect(err.kind).toBe('network');
      expect(followed).toBe(false);
      // The plain request works, so the refusal above is about the redirect.
      await expect(getJson(realFetch, new URL('/ok', origin), { origin, headers: {} })).resolves.toEqual({});
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
