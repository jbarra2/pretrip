import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConfigError, DEFAULT_PORT, loadConfig, PROJECT_ROOT } from './config.ts';

function failure(env: Record<string, string>): ConfigError {
  try {
    loadConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('expected loadConfig to refuse');
}

describe('loadConfig', () => {
  test('with nothing set: the default port, data/ in the project, and no keys', () => {
    expect(loadConfig({})).toEqual({ port: DEFAULT_PORT, dataDir: path.join(PROJECT_ROOT, 'data'), tomtomKey: undefined, nwsUserAgent: undefined });
  });

  test('empty values mean not set, as in a fresh copy of .env.example', () => {
    expect(loadConfig({ TOMTOM_API_KEY: '', NWS_USER_AGENT: '  ', PORT: '', PRETRIP_DATA_DIR: '' })).toEqual(loadConfig({}));
  });

  test('reads every setting, trimmed', () => {
    const c = loadConfig({ TOMTOM_API_KEY: ' abc123 ', NWS_USER_AGENT: 'pretrip (someone@example.invalid)', PORT: '5123', PRETRIP_DATA_DIR: 'tmp/pt' });
    expect(c).toEqual({ port: 5123, dataDir: path.join(PROJECT_ROOT, 'tmp', 'pt'), tomtomKey: 'abc123', nwsUserAgent: 'pretrip (someone@example.invalid)' });
  });

  test('PORT 1024 and 65535, the ends of the range, are accepted', () => {
    expect(loadConfig({ PORT: '1024' }).port).toBe(1024);
    expect(loadConfig({ PORT: '65535' }).port).toBe(65535);
  });

  test('a data folder path of 500 characters is accepted, and 501 refused', () => {
    expect(loadConfig({ PRETRIP_DATA_DIR: path.join(path.parse(PROJECT_ROOT).root, 'd'.repeat(490)) }).dataDir).toContain('d'.repeat(490));
    expect(failure({ PRETRIP_DATA_DIR: 'd'.repeat(501) }).message).toBe('PRETRIP_DATA_DIR must be a folder path of at most 500 characters');
  });

  test('a key or User-Agent of 200 characters is accepted, and 201 refused', () => {
    expect(loadConfig({ TOMTOM_API_KEY: 'k'.repeat(200), NWS_USER_AGENT: 'u'.repeat(200) }).tomtomKey).toHaveLength(200);
    expect(failure({ TOMTOM_API_KEY: 'k'.repeat(201) }).message).toMatch(/^TOMTOM_API_KEY must be/);
    expect(failure({ NWS_USER_AGENT: 'u'.repeat(201) }).message).toMatch(/^NWS_USER_AGENT must be/);
  });

  for (const port of ['80', '1023', '65536', '99999', 'abc', '4310.5', '-4310', '0x10e6', '4310 4311']) {
    test(`PORT "${port}" is refused, naming the variable`, () => {
      const err = failure({ PORT: port });
      expect(err.message).toBe('PORT must be a whole number from 1024 to 65535');
    });
  }

  test('a bad key is refused without repeating it', () => {
    const err = failure({ TOMTOM_API_KEY: 'SECRET VALUE WITH SPACES' });
    expect(err.message).toMatch(/^TOMTOM_API_KEY must be/);
    expect(err.message).not.toContain('SECRET');
  });

  test('a key or User-Agent with a non-printable character is refused without repeating it', () => {
    const key = failure({ TOMTOM_API_KEY: `SECRET${String.fromCharCode(0)}` });
    expect(key.message).not.toContain('SECRET');
    const ua = failure({ NWS_USER_AGENT: `pretrip (someone@example.invalid)${String.fromCodePoint(0xe9)}` });
    expect(ua.message).toMatch(/^NWS_USER_AGENT must be/);
    expect(ua.message).not.toContain('someone');
  });

  test('every bad setting is named at once', () => {
    const err = failure({ PORT: '1', TOMTOM_API_KEY: 'a b' });
    expect(err.message.split('\n').sort()).toEqual([
      'PORT must be a whole number from 1024 to 65535',
      'TOMTOM_API_KEY must be the key alone: printable characters, no spaces, at most 200',
    ]);
  });
});
