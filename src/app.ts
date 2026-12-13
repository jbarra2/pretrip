// The Express app: the page and the JSON API, for one person on this machine.
//
// The server listens on 127.0.0.1 only, but any web page open in the browser
// can still send requests to it. So every request must name this server in its
// Host header (which stops DNS rebinding), the API refuses requests that a
// browser marks as coming from another site, writes must be JSON (which an
// HTML form can't send), and no response allows cross-origin reads.

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { DEFAULT_BUFFER_MINUTES, PROJECT_ROOT, type Config } from './config.ts';
import type { Db } from './db.ts';
import { sourceHealth, type SourceHealth } from './health.ts';
import type { Log } from './log.ts';
import { nws, type Nws } from './nws.ts';
import { placeStore, placesRouter } from './places.ts';
import { tomtom, type TomTom } from './tomtom.ts';
import { tripRouter } from './trip.ts';
import { realFetch, type FetchLike } from './upstream.ts';
import { clock, dayLabel, DEFAULT_TIME_ZONE, sameDay } from './time.ts';
import { nextReset, TOMTOM_DAILY_LIMIT, tomtomUsage, type Usage } from './usage.ts';
import { weatherService } from './weather.ts';

export const BODY_LIMIT = '4kb';
export const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

export interface AppDeps {
  db: Db;
  tomtom: TomTom;
  nws: Nws;
  usage: Usage;
  log: Log;
  now: () => Date;
  health: SourceHealth;
  tomtomKeySet: boolean;
  nwsUserAgentSet: boolean;
  bufferMinutes: number;
  publicDir?: string;
}

// Builds everything the app needs from the settings. server.ts and the tests
// both use this, so the tests run the same wiring as the real server. Tests
// may replace fetch (a fake TomTom), nwsFetch (a fake NWS), the clock, the
// daily limit and the timeout; the real server passes none of them.
export function appDeps(opts: {
  config: Pick<Config, 'tomtomKey' | 'nwsUserAgent'> & { bufferMinutes?: number | undefined };
  db: Db;
  log: Log;
  now?: () => Date;
  fetch?: FetchLike;
  nwsFetch?: FetchLike;
  tomtomDailyLimit?: number;
  timeoutMs?: number;
  publicDir?: string;
}): AppDeps {
  const now = opts.now ?? (() => new Date());
  const usage = tomtomUsage(opts.db, opts.tomtomDailyLimit ?? TOMTOM_DAILY_LIMIT);
  // Every call to TomTom and NWS goes through these, so /api/status knows
  // each source's last result.
  const health = sourceHealth(now);
  const tt = tomtom({ key: opts.config.tomtomKey, fetch: opts.fetch ?? realFetch, usage, now, timeoutMs: opts.timeoutMs });
  const weather = nws({ userAgent: opts.config.nwsUserAgent, fetch: opts.nwsFetch ?? realFetch, timeoutMs: opts.timeoutMs });
  return {
    db: opts.db,
    usage,
    log: opts.log,
    now,
    health,
    tomtom: { geocode: health.watch('tomtom', tt.geocode), route: health.watch('tomtom', tt.route), incidents: health.watch('tomtom', tt.incidents) },
    nws: { point: health.watch('nws', weather.point), hourly: health.watch('nws', weather.hourly), alerts: health.watch('nws', weather.alerts) },
    tomtomKeySet: opts.config.tomtomKey !== undefined,
    nwsUserAgentSet: opts.config.nwsUserAgent !== undefined,
    bufferMinutes: opts.config.bufferMinutes ?? DEFAULT_BUFFER_MINUTES,
    publicDir: opts.publicDir,
  };
}

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.set({
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    // The page never asks where you are.
    'Permissions-Policy': 'geolocation=(), camera=(), microphone=()',
  });
  next();
}

// The Host header must name this server, as the browser's address bar would.
// A rebinding attack points another name at 127.0.0.1 and has that name in
// its Host header.
function onlyThisHost(req: Request, res: Response, next: NextFunction) {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
    res.status(421).type('text/plain').send('This server only answers to 127.0.0.1 and localhost.');
    return;
  }
  next();
}

// Browsers mark where a request comes from. Anything from another site is
// refused before it reaches a route. Requests without the marks (curl) pass.
function sameOriginApi(req: Request, res: Response, next: NextFunction) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    res.status(403).json({ error: 'Requests from other sites are refused.' });
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${req.headers.host}`) {
    res.status(403).json({ error: 'Requests from other sites are refused.' });
    return;
  }
  next();
}

function jsonWritesOnly(req: Request, res: Response, next: NextFunction) {
  if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') && !req.is('application/json')) {
    res.status(415).json({ error: 'Send JSON (Content-Type: application/json).' });
    return;
  }
  next();
}

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', 'simple');

  // Headers first, so even a refusal carries them.
  app.use(securityHeaders);
  app.use(onlyThisHost);

  const api = express.Router();
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(sameOriginApi);
  api.use(jsonWritesOnly);
  api.use(express.json({ limit: BODY_LIMIT, strict: true, type: 'application/json' }));

  const store = placeStore(deps.db);
  api.use('/places', placesRouter({ store, tomtom: deps.tomtom, log: deps.log, now: deps.now, dailyLimit: deps.usage.limit }));
  const weather = weatherService({ nws: deps.nws, store, now: deps.now });
  api.use('/trip', tripRouter({ store, tomtom: deps.tomtom, weather, log: deps.log, now: deps.now, bufferMinutes: deps.bufferMinutes, dailyLimit: deps.usage.limit }));
  // The day's TomTom count, when it starts again (in Pacific time, named, since
  // the status belongs to no place), and each source's last result. Calls
  // nothing outside.
  api.get('/status', (_req, res) => {
    const t = deps.now();
    const reset = nextReset(t);
    res.json({
      tomtom: {
        keySet: deps.tomtomKeySet,
        requestsToday: deps.usage.today(t),
        dailyLimit: deps.usage.limit,
        resetsAt: { at: reset.toISOString(), time: clock(reset, DEFAULT_TIME_ZONE, true), day: dayLabel(reset, DEFAULT_TIME_ZONE), today: sameDay(reset, t, DEFAULT_TIME_ZONE) },
        last: deps.health.last('tomtom'),
      },
      nws: { userAgentSet: deps.nwsUserAgentSet, last: deps.health.last('nws') },
    });
  });
  api.use((_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });
  app.use('/api', api);

  app.use(express.static(deps.publicDir ?? PUBLIC_DIR, { dotfiles: 'ignore', index: 'index.html', redirect: false }));
  app.use((_req, res) => {
    res.status(404).type('text/plain').send('Not found.');
  });

  // Errors: a short fixed answer. The log gets the error's class, never its
  // message, which could hold a request's content.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const e = err as { type?: unknown; status?: unknown; name?: unknown } | null;
    const status = typeof e?.status === 'number' && e.status >= 400 && e.status < 500 ? e.status : 500;
    // Routing ignores case, so /API/ is the API too.
    const api = req.originalUrl.toLowerCase().startsWith('/api');
    let message = 'Something went wrong on the server.';
    if (e?.type === 'entity.too.large') message = 'The request is too large.';
    else if (e?.type === 'entity.parse.failed') message = 'The request body is not valid JSON.';
    else if (status < 500) message = 'The request could not be read.';
    else deps.log(`Unexpected error (${typeof e?.name === 'string' ? e.name : 'unknown'}) on a ${req.method} ${api ? 'API' : 'page'} request`);
    if (res.headersSent) return;
    if (api) res.status(status).set('Cache-Control', 'no-store').json({ error: message });
    else res.status(status).type('text/plain').send(message);
  });

  return app;
}

// Listens on 127.0.0.1 only. Port 0 picks a free port (tests).
export function listen(app: express.Express, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1');
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

export function portOf(server: Server): number {
  return (server.address() as AddressInfo).port;
}
