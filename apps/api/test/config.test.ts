import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';
describe('deployment configuration', () => {
  const env = { DATABASE_URL: 'postgres://local/test', MEDIA_OWNER_TOKEN: 'a'.repeat(32) };
  it('requires explicit opt-in for metered providers even with keys present', () => {
    expect(loadConfig({ ...env, GEMINI_API_KEY: 'fixture' }).MEDIA_ALLOW_METERED_PROVIDERS).toBe(
      false,
    );
    expect(
      loadConfig({ ...env, MEDIA_ALLOW_METERED_PROVIDERS: 'true' }).MEDIA_ALLOW_METERED_PROVIDERS,
    ).toBe(true);
    expect(() => loadConfig({ ...env, MEDIA_ALLOW_METERED_PROVIDERS: 'yes' })).toThrow(
      'MEDIA_ALLOW_METERED_PROVIDERS',
    );
  });
  it('requires explicit database and owner authentication without reflecting secrets', () => {
    expect(() => loadConfig({})).toThrow('DATABASE_URL');
    expect(() => loadConfig({ ...env, MEDIA_OWNER_TOKEN: 'secret' })).toThrow('MEDIA_OWNER_TOKEN');
    expect(loadConfig(env).MEDIA_PORT).toBe(4000);
  });
  it('defaults idle polling and housekeeping to intervals a scale-to-zero database tolerates', () => {
    const config = loadConfig(env);
    expect(config.MEDIA_WORKER_IDLE_POLL_MS).toBe(30 * 60_000);
    expect(config.MEDIA_MAINTENANCE_INTERVAL_MS).toBe(60 * 60_000);
    expect(
      loadConfig({ ...env, MEDIA_WORKER_IDLE_POLL_MS: '5000' }).MEDIA_WORKER_IDLE_POLL_MS,
    ).toBe(5000);
    expect(() => loadConfig({ ...env, MEDIA_WORKER_IDLE_POLL_MS: '10' })).toThrow(
      'MEDIA_WORKER_IDLE_POLL_MS',
    );
    expect(() => loadConfig({ ...env, MEDIA_MAINTENANCE_INTERVAL_MS: '1000' })).toThrow(
      'MEDIA_MAINTENANCE_INTERVAL_MS',
    );
  });
  it('accepts HTTPS origin and rejects insecure or ambiguous deployment addresses', () => {
    expect(
      loadConfig({ ...env, MEDIA_PUBLIC_URL: 'https://media.example/' }).MEDIA_PUBLIC_URL,
    ).toBe('https://media.example');
    for (const url of [
      'http://example.com',
      'https://example.com/path',
      'https://user:password@example.com',
      'https://example.com?x=1',
    ])
      expect(() => loadConfig({ ...env, MEDIA_PUBLIC_URL: url })).toThrow();
  });
  it('validates source registry and per-site credential paths without reflecting values', () => {
    const auth = { instagram: { cookiesPath: '/cookies/instagram.txt' } };
    const sites = [{ id: 'example', hosts: ['video.example.com'], extractors: ['Example'] }];
    const config = loadConfig({
      ...env,
      YT_DLP_AUTH_JSON: JSON.stringify(auth),
      YT_DLP_SITES_JSON: JSON.stringify(sites),
    });
    expect(config.YT_DLP_AUTH_JSON).toEqual(auth);
    expect(config.YT_DLP_SITES_JSON).toEqual(sites);
    for (const value of ['private-invalid-json', '{"instagram":{"token":"private-token"}}']) {
      expect(() => loadConfig({ ...env, YT_DLP_AUTH_JSON: value })).toThrow(
        'Invalid server configuration: YT_DLP_AUTH_JSON',
      );
      expect(() => loadConfig({ ...env, YT_DLP_AUTH_JSON: value })).not.toThrow('private-');
    }
    expect(() =>
      loadConfig({ ...env, YT_DLP_SITES_JSON: '[{"id":"example","hosts":["example.com"]}]' }),
    ).toThrow('YT_DLP_SITES_JSON');
  });
  it('parses the Google service account as a JSON object without echoing a malformed key', () => {
    const key = { type: 'service_account', private_key: 'private-key-material' };
    expect(
      loadConfig({ ...env, GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(key) })
        .GOOGLE_SERVICE_ACCOUNT_JSON,
    ).toEqual(key);
    expect(loadConfig(env).GOOGLE_SERVICE_ACCOUNT_JSON).toBeUndefined();
    for (const value of [
      '{"private_key":"private-key-material"',
      '["private-key-material"]',
      '1',
    ]) {
      const load = () => loadConfig({ ...env, GOOGLE_SERVICE_ACCOUNT_JSON: value });
      expect(load).toThrow('Invalid server configuration: GOOGLE_SERVICE_ACCOUNT_JSON');
      expect(load).not.toThrow('private-key-material');
    }
  });
  it('bounds download budgets and deadlines and enables web extraction by default', () => {
    const config = loadConfig(env);
    expect(config).toMatchObject({
      MEDIA_DOWNLOAD_TIMEOUT_MS: 30 * 60_000,
      MEDIA_MAX_DOWNLOAD_BYTES: 4 * 1024 ** 3,
      MEDIA_PREFERRED_DOWNLOAD_BYTES: 1024 ** 3,
      MEDIA_ALLOW_WEB_EXTRACTION: true,
    });
    expect(config.MEDIA_PROVIDER_TIMEOUT_MS).toBe(10 * 60_000);
    const custom = loadConfig({
      ...env,
      MEDIA_MAX_DOWNLOAD_BYTES: '100',
      MEDIA_PREFERRED_DOWNLOAD_BYTES: '50',
      MEDIA_ALLOW_WEB_EXTRACTION: 'false',
      MEDIA_DOWNLOAD_TIMEOUT_MS: String(2 * 60 * 60_000),
      MEDIA_PROVIDER_TIMEOUT_MS: String(20 * 60_000),
    });
    expect(custom).toMatchObject({
      MEDIA_MAX_DOWNLOAD_BYTES: 100,
      MEDIA_PREFERRED_DOWNLOAD_BYTES: 50,
      MEDIA_ALLOW_WEB_EXTRACTION: false,
    });
    for (const name of [
      'MEDIA_MAX_DOWNLOAD_BYTES',
      'MEDIA_PREFERRED_DOWNLOAD_BYTES',
      'MEDIA_ALLOW_WEB_EXTRACTION',
    ])
      expect(() => loadConfig({ ...env, [name]: '0' })).toThrow(name);
    expect(custom.MEDIA_DOWNLOAD_TIMEOUT_MS).toBe(2 * 60 * 60_000);
    expect(custom.MEDIA_PROVIDER_TIMEOUT_MS).toBe(20 * 60_000);
    for (const name of ['MEDIA_DOWNLOAD_TIMEOUT_MS', 'MEDIA_PROVIDER_TIMEOUT_MS'])
      for (const value of ['0', '1000', 'soon'])
        expect(() => loadConfig({ ...env, [name]: value })).toThrow(name);
  });
  it('defaults local speech recognition to four threads, one decode and a 20-minute writer call', () => {
    const config = loadConfig(env);
    expect(config.MEDIA_ASR_MODEL_DIR).toBeUndefined();
    expect(config.MEDIA_ASR_THREADS).toBe(4);
    expect(config.MEDIA_ASR_CONCURRENCY).toBe(1);
    expect(config.MEDIA_ARTICLE_TIMEOUT_MS).toBe(20 * 60_000);
    expect(
      loadConfig({ ...env, MEDIA_ASR_MODEL_DIR: '/opt/asr', MEDIA_ASR_THREADS: '8' }),
    ).toMatchObject({ MEDIA_ASR_MODEL_DIR: '/opt/asr', MEDIA_ASR_THREADS: 8 });
    for (const [name, value] of [
      ['MEDIA_ASR_THREADS', '0'],
      ['MEDIA_ASR_CONCURRENCY', '9'],
      ['MEDIA_ARTICLE_TIMEOUT_MS', '1000'],
      ['MEDIA_ASR_MODEL_DIR', ''],
    ])
      expect(() => loadConfig({ ...env, [name!]: value })).toThrow(name!);
  });
});
