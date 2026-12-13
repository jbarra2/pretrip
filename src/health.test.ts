import { describe, expect, test } from 'vitest';
import { sourceHealth } from './health.ts';
import { NwsError } from './nws.ts';
import { TomTomError } from './tomtom.ts';
import { UpstreamError, type FailureKind } from './upstream.ts';

describe("each source's last result", () => {
  const at = (iso: string) => () => new Date(iso);

  test('nothing is known before the first call', () => {
    const health = sourceHealth(at('2026-12-08T19:00:00Z'));
    expect(health.last('tomtom')).toBeNull();
    expect(health.last('nws')).toBeNull();
  });

  test('a call that answers is ok, with when; the value and arguments pass through', async () => {
    const health = sourceHealth(at('2026-12-08T19:00:00Z'));
    const add = health.watch('tomtom', async (a: number, b: number) => a + b);
    expect(await add(2, 3)).toBe(5);
    expect(health.last('tomtom')).toEqual({ result: 'ok', at: '2026-12-08T19:00:00.000Z' });
    expect(health.last('nws')).toBeNull();
  });

  test("a call that fails is unavailable, with pretrip's own short reason, and the error still reaches the caller", async () => {
    const health = sourceHealth(at('2026-12-08T19:05:00Z'));
    const route = health.watch('tomtom', async () => {
      throw new TomTomError('failed', 'HTTP 500');
    });
    await expect(route()).rejects.toThrow(TomTomError);
    expect(health.last('tomtom')).toEqual({ result: 'unavailable', reason: 'HTTP 500', at: '2026-12-08T19:05:00.000Z' });

    const forecast = health.watch('nws', async () => {
      throw new NwsError('failed', 'timed out');
    });
    await expect(forecast()).rejects.toThrow(NwsError);
    expect(health.last('nws')).toEqual({ result: 'unavailable', reason: 'timed out', at: '2026-12-08T19:05:00.000Z' });
  });

  test("the fixed reasons for a missing setting and the daily limit", async () => {
    const health = sourceHealth(at('2026-12-08T19:00:00Z'));
    const fails = (err: Error) => health.watch('tomtom', async () => Promise.reject(err));
    await fails(new TomTomError('daily-limit'))().catch(() => {});
    expect(health.last('tomtom')).toMatchObject({ result: 'unavailable', reason: 'daily limit reached' });
    await fails(new TomTomError('no-key'))().catch(() => {});
    expect(health.last('tomtom')).toMatchObject({ result: 'unavailable', reason: 'TOMTOM_API_KEY is not set' });
  });

  test("any other error keeps none of its text: it might hold a URL, a key or an answer's words", async () => {
    const health = sourceHealth(at('2026-12-08T19:00:00Z'));
    const leaky = health.watch('tomtom', async () => {
      throw new Error('GET https://api.tomtom.com/x?key=SECRET failed: <html>');
    });
    await expect(leaky()).rejects.toThrow('SECRET');
    expect(health.last('tomtom')).toEqual({ result: 'unavailable', reason: 'unexpected error', at: '2026-12-08T19:00:00.000Z' });
    // A TomTom error kept for NWS, or the reverse, is not one of that source's own.
    const crossed = health.watch('nws', async () => {
      throw new TomTomError('failed', 'HTTP 500');
    });
    await crossed().catch(() => {});
    expect(health.last('nws')).toMatchObject({ reason: 'unexpected error' });
  });

  test("every fixed wording pretrip's errors use is kept as it is", async () => {
    const health = sourceHealth(at('2026-12-08T19:00:00Z'));
    const reasonFor = async (source: 'tomtom' | 'nws', err: Error) => {
      await health.watch(source, async () => Promise.reject(err))().catch(() => {});
      return (health.last(source) as { reason: string }).reason;
    };
    // Every kind but 'http' (below), checked by the type checker: a new kind
    // added to FailureKind fails here until it's listed.
    const kinds = { refused: true, timeout: true, network: true, 'too-large': true, 'not-json': true, invalid: true } satisfies Record<Exclude<FailureKind, 'http'>, true>;
    for (const kind of Object.keys(kinds) as Exclude<FailureKind, 'http'>[]) {
      const message = UpstreamError.describe(kind);
      expect(await reasonFor('tomtom', new TomTomError('failed', message))).toBe(message);
      expect(await reasonFor('nws', new NwsError('failed', message))).toBe(message);
    }
    expect(await reasonFor('tomtom', new TomTomError('failed', UpstreamError.describe('http', 503)))).toBe('HTTP 503');
    expect(await reasonFor('nws', new NwsError('failed', UpstreamError.describe('http')))).toBe('HTTP error');
    expect(await reasonFor('nws', new NwsError('no-user-agent'))).toBe('NWS_USER_AGENT is not set');
    expect(await reasonFor('nws', new NwsError('outside-coverage'))).toBe('outside the area NWS covers');
  });

  test("a fixed wording on any error but the source's own is still not kept, either way round", async () => {
    const health = sourceHealth(at('2026-12-08T19:00:00Z'));
    const failWith = async (source: 'tomtom' | 'nws', err: Error) => {
      await health.watch(source, async () => Promise.reject(err))().catch(() => {});
      return (health.last(source) as { reason: string }).reason;
    };
    expect(await failWith('tomtom', new NwsError('failed', 'timed out'))).toBe('unexpected error');
    expect(await failWith('tomtom', new Error('timed out'))).toBe('unexpected error');
    expect(await failWith('nws', new TomTomError('failed', 'timed out'))).toBe('unexpected error');
    expect(await failWith('nws', new Error('timed out'))).toBe('unexpected error');
  });

  test("pretrip's own error with any other wording keeps none of it", async () => {
    const health = sourceHealth(at('2026-12-08T19:00:00Z'));
    for (const detail of ['bad key SECRET', 'HTTP 5000', 'timed out after https://api.tomtom.com/?key=x', ' timed out', 'HTTP 503\n<b>']) {
      await health.watch('tomtom', async () => Promise.reject(new TomTomError('failed', detail)))().catch(() => {});
      expect(health.last('tomtom')).toMatchObject({ reason: 'unexpected error' });
      await health.watch('nws', async () => Promise.reject(new NwsError('failed', detail)))().catch(() => {});
      expect(health.last('nws')).toMatchObject({ reason: 'unexpected error' });
    }
  });

  test('the newest result wins, and the time is when it finished', async () => {
    let now = new Date('2026-12-08T19:00:00Z');
    const health = sourceHealth(() => now);
    let fail = true;
    const call = health.watch('nws', async () => {
      now = new Date(now.getTime() + 60_000);
      if (fail) throw new NwsError('failed', 'HTTP 503');
      return 'ok';
    });
    await call().catch(() => {});
    expect(health.last('nws')).toEqual({ result: 'unavailable', reason: 'HTTP 503', at: '2026-12-08T19:01:00.000Z' });
    fail = false;
    await call();
    expect(health.last('nws')).toEqual({ result: 'ok', at: '2026-12-08T19:02:00.000Z' });
  });

  test('what it hands out is a copy, so a caller cannot change it', async () => {
    const health = sourceHealth(at('2026-12-08T19:00:00Z'));
    await health.watch('tomtom', async () => 1)();
    const got = health.last('tomtom') as { result: string };
    got.result = 'unavailable';
    expect(health.last('tomtom')).toEqual({ result: 'ok', at: '2026-12-08T19:00:00.000Z' });
  });
});
