// One GET of a JSON document from an outside API (TomTom or NWS).
//
// - Only the expected origin is called, so a key can't be sent anywhere else.
// - Redirects are refused.
// - It gives up after the timeout, including on a body that stalls.
// - The body is capped in size before it is parsed.
// - A failure carries only a short fixed reason (timed out, HTTP 401...). It
//   never carries the URL (TomTom's has the key in it) or the response text.

export type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

// Node's own fetch, passing every option through: the redirect refusal and
// the timeout signal both live in init.
export const realFetch: FetchLike = (url, init) => fetch(url, init);

export const DEFAULT_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

export type FailureKind = 'refused' | 'timeout' | 'network' | 'http' | 'too-large' | 'not-json' | 'invalid';

export class UpstreamError extends Error {
  readonly kind: FailureKind;
  readonly status: number | undefined;
  constructor(kind: FailureKind, status?: number) {
    super(UpstreamError.describe(kind, status));
    this.name = 'UpstreamError';
    this.kind = kind;
    this.status = status;
  }
  static describe(kind: FailureKind, status?: number): string {
    switch (kind) {
      case 'refused':
        return 'refused to call an unexpected address';
      case 'timeout':
        return 'timed out';
      case 'network':
        return 'network error';
      case 'http':
        return `HTTP ${status ?? 'error'}`;
      case 'too-large':
        return 'response too large';
      case 'not-json':
        return 'response was not JSON';
      case 'invalid':
        return 'unexpected response';
    }
  }
}

export interface GetJsonOptions {
  origin: string;
  headers: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
}

// Rejects when the signal fires, even if the promise never settles (a fetch
// that ignores its signal, or a body that never finishes).
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new UpstreamError('too-large');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new UpstreamError('too-large');
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
}

export async function getJson(fetchFn: FetchLike, url: URL, opts: GetJsonOptions): Promise<unknown> {
  if (url.origin !== opts.origin) throw new UpstreamError('refused');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let text: string;
  try {
    res = await raceAbort(fetchFn(url, { headers: opts.headers, redirect: 'error', signal }), signal);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new UpstreamError('http', res.status);
    }
    text = await raceAbort(readCapped(res, maxBytes), signal);
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    const name = (err as { name?: unknown } | null)?.name;
    throw new UpstreamError(name === 'TimeoutError' ? 'timeout' : 'network');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UpstreamError('not-json');
  }
}
