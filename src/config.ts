// Settings from the environment (.env, loaded by npm start). Read once at
// startup. A missing key is allowed: the server starts, and that source says
// it isn't set up. A setting that is present but wrong stops the server, with
// a message that names the variable and never repeats its value.

import path from 'node:path';
import { z } from 'zod';

export const DEFAULT_PORT = 4310;
export const DEFAULT_BUFFER_MINUTES = 10;
export const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

export interface Config {
  port: number;
  dataDir: string;
  tomtomKey: string | undefined;
  nwsUserAgent: string | undefined;
  // Minutes to leave before TomTom's departure time for an arrive-by trip.
  bufferMinutes: number;
}

// Unset and empty both mean "not set".
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema.optional());

// Printable ASCII only: header values can't hold anything else, and a key
// never needs it.
const printable = z.string().trim().max(200).regex(/^[\x20-\x7e]+$/);

const EnvSchema = z.object({
  TOMTOM_API_KEY: optional(printable.regex(/^\S+$/)),
  NWS_USER_AGENT: optional(printable),
  PORT: optional(z.string().trim().regex(/^\d{4,5}$/).transform(Number).pipe(z.number().int().min(1024).max(65535))),
  PRETRIP_DATA_DIR: optional(z.string().trim().min(1).max(500)),
  PRETRIP_BUFFER_MINUTES: optional(z.string().trim().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(0).max(120))),
});

// Every setting the server reads; .env.example lists each one.
export const SETTING_NAMES = Object.keys(EnvSchema.shape);

const MESSAGES: Record<string, string> = {
  TOMTOM_API_KEY: 'TOMTOM_API_KEY must be the key alone: printable characters, no spaces, at most 200',
  NWS_USER_AGENT: 'NWS_USER_AGENT must be plain printable text of at most 200 characters, such as "pretrip (you@example.com)"',
  PORT: 'PORT must be a whole number from 1024 to 65535',
  PRETRIP_DATA_DIR: 'PRETRIP_DATA_DIR must be a folder path of at most 500 characters',
  PRETRIP_BUFFER_MINUTES: 'PRETRIP_BUFFER_MINUTES must be a whole number of minutes from 0 to 120',
};

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
    throw new ConfigError(names.map((n) => MESSAGES[n] ?? `${n} is not valid`).join('\n'));
  }
  const e = parsed.data;
  return {
    port: e.PORT ?? DEFAULT_PORT,
    dataDir: path.resolve(PROJECT_ROOT, e.PRETRIP_DATA_DIR ?? 'data'),
    tomtomKey: e.TOMTOM_API_KEY,
    nwsUserAgent: e.NWS_USER_AGENT,
    bufferMinutes: e.PRETRIP_BUFFER_MINUTES ?? DEFAULT_BUFFER_MINUTES,
  };
}
