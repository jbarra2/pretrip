// Starts pretrip: npm start (reads .env if there is one).

import type { Server } from 'node:http';
import path from 'node:path';
import { appDeps, createApp, listen, portOf } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { consoleLog } from './log.ts';

const log = consoleLog();

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`pretrip can't start. Fix this in .env:\n${err.message}`);
  process.exit(1);
}

const db = openDb(path.join(config.dataDir, 'pretrip.db'));
const app = createApp(appDeps({ config, db, log }));

let server: Server;
try {
  server = await listen(app, config.port);
} catch (err) {
  const code = (err as { code?: unknown } | null)?.code;
  console.error(code === 'EADDRINUSE' ? `pretrip can't start: port ${config.port} is in use. Set PORT in .env to another.` : "pretrip can't start: the server failed to listen.");
  db.close();
  process.exit(1);
}

log(`Running at http://127.0.0.1:${portOf(server)}/`);
if (!config.tomtomKey) log('TOMTOM_API_KEY is not set: addresses and routes are unavailable.');
if (!config.nwsUserAgent) log('NWS_USER_AGENT is not set: weather is unavailable.');

function stop() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
  server.closeAllConnections();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
