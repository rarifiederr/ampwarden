import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createApiApp } from '../amplify/functions/api/app';
import { handler as apiHandler } from '../amplify/functions/api/handler';
import {
  BITWARDEN_SERVER_VERSION,
  buildServerConfig,
  gitHashFrom,
  publicOrigin,
  type ServerConfigResponse,
} from '../src/metadata/server-config';
import { VAULTWARDEN_CONFIG } from './contract/vaultwarden-config';
import { makeEvent } from './fixtures';

let info: MockInstance<typeof console.info>;

beforeEach(() => {
  info = vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  info.mockRestore();
  vi.unstubAllEnvs();
});

const silent = { log: () => {} };

async function getConfig(
  app = createApiApp(silent),
  url = 'https://vault.example.test/api/config',
) {
  const res = await app.request(url);
  expect(res.status).toBe(200);
  return (await res.json()) as ServerConfigResponse;
}

/** The JSON shape of a value: object keys and nesting, with each leaf replaced by its type. */
function shapeOf(value: unknown): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.map(shapeOf);
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, shapeOf(child)]),
    );
  }
  return typeof value;
}

describe('GET /api/config contract', () => {
  it("matches Vaultwarden's shape", async () => {
    const config = await getConfig(createApiApp({ ...silent, gitHash: () => 'abcdef0' }));
    // featureStates is a map of flag names, so only its type is compared.
    const { featureStates, ...rest } = config;
    const { featureStates: vaultwardenFlags, ...vaultwardenRest } = VAULTWARDEN_CONFIG;
    expect(shapeOf(rest)).toEqual(shapeOf(vaultwardenRest));
    expect(featureStates).toBeTypeOf('object');
    expect(Array.isArray(featureStates)).toBe(false);
    // Vaultwarden's flags are booleans; any Ampwarden adds must be too.
    expect(Object.values(vaultwardenFlags).every((flag) => typeof flag === 'boolean')).toBe(true);
    expect(Object.values(featureStates).every((flag) => typeof flag === 'boolean')).toBe(true);
  });

  it('reports a null gitHash, as Vaultwarden does when built without one', async () => {
    const config = await getConfig(createApiApp({ ...silent, gitHash: () => undefined }));
    expect(config.gitHash).toBeNull();
  });

  it('reports a null gitHash when GIT_HASH is not a commit hash', async () => {
    vi.stubEnv('GIT_HASH', 'not-a-hash');
    expect((await getConfig()).gitHash).toBeNull();
    const app = createApiApp({ ...silent, gitHash: () => 'ABCDEF0' });
    expect((await getConfig(app)).gitHash).toBeNull();
  });

  it('answers on the deployed handler, unauthenticated, as uncacheable JSON', async () => {
    const res = await apiHandler(makeEvent('GET', '/api/config'));
    expect(res.statusCode).toBe(200);
    expect(res.headers?.['content-type']).toBe('application/json; charset=utf-8');
    expect(res.headers?.['cache-control']).toBe('no-store');
    const config = JSON.parse(res.body) as ServerConfigResponse;
    expect(config.object).toBe('config');
    expect(config.version).toBe(BITWARDEN_SERVER_VERSION);
  });
});

describe('GET /api/config values', () => {
  it('names Ampwarden as the server and reports the compatible Bitwarden version', async () => {
    const config = await getConfig();
    expect(config.server).toEqual({
      name: 'Ampwarden',
      url: 'https://github.com/rarifiederr/ampwarden',
    });
    expect(config.version).toBe(BITWARDEN_SERVER_VERSION);
    expect(config.push).toEqual({ pushTechnology: 0, vapidPublicKey: null });
    expect(config.featureStates).toEqual({});
    expect(config.object).toBe('config');
  });

  it('puts every service on the configured vault origin', async () => {
    const app = createApiApp({ ...silent, vaultOrigin: () => 'https://vault.rarifiederr.com/' });
    // The request arrives on the API Gateway hostname, as it does behind CloudFront.
    const config = await getConfig(
      app,
      'https://abc123.execute-api.us-west-2.amazonaws.com/api/config',
    );
    expect(config.environment).toEqual({
      vault: 'https://vault.rarifiederr.com',
      api: 'https://vault.rarifiederr.com/api',
      identity: 'https://vault.rarifiederr.com/identity',
      notifications: 'https://vault.rarifiederr.com/notifications',
      sso: '',
      cloudRegion: null,
    });
  });

  it('falls back to the request origin without a configured vault origin', async () => {
    const app = createApiApp({ ...silent, vaultOrigin: () => undefined });
    const config = await getConfig(
      app,
      'https://abc123.execute-api.us-west-2.amazonaws.com/api/config',
    );
    expect(config.environment.vault).toBe('https://abc123.execute-api.us-west-2.amazonaws.com');
    expect(config.environment.api).toBe('https://abc123.execute-api.us-west-2.amazonaws.com/api');
  });

  it('reads VAULT_ORIGIN and GIT_HASH from the environment by default', async () => {
    vi.stubEnv('VAULT_ORIGIN', 'https://vault-dev.rarifiederr.com');
    vi.stubEnv('GIT_HASH', '0123456789abcdef0123456789abcdef01234567');
    const config = await getConfig();
    expect(config.environment.identity).toBe('https://vault-dev.rarifiederr.com/identity');
    expect(config.gitHash).toBe('0123456789abcdef0123456789abcdef01234567');
  });

  it('keeps registration closed until it is turned on', async () => {
    expect((await getConfig()).settings).toEqual({ disableUserRegistration: true });
    const open = createApiApp({ ...silent, registrationEnabled: () => true });
    expect((await getConfig(open)).settings).toEqual({ disableUserRegistration: false });
  });
});

describe('BITWARDEN_SERVER_VERSION', () => {
  it('is strict MAJOR.MINOR.PATCH without leading zeros, which client semver parsing needs', () => {
    expect(BITWARDEN_SERVER_VERSION).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  });
});

describe('buildServerConfig', () => {
  it('uses the given origin verbatim', () => {
    const config = buildServerConfig({
      origin: 'http://localhost:8080',
      gitHash: null,
      registrationEnabled: false,
    });
    expect(config.environment.notifications).toBe('http://localhost:8080/notifications');
  });
});

describe('publicOrigin', () => {
  it('reduces a configured URL to its origin', () => {
    expect(publicOrigin('https://vault.example.test/#/login', 'https://x.test/api/config')).toBe(
      'https://vault.example.test',
    );
  });

  it('accepts plain http only on a loopback host', () => {
    const request = 'https://x.test/api/config';
    expect(publicOrigin('http://localhost:8080', request)).toBe('http://localhost:8080');
    expect(publicOrigin('http://127.0.0.1:8787', request)).toBe('http://127.0.0.1:8787');
    expect(publicOrigin('http://[::1]:8787', request)).toBe('http://[::1]:8787');
    expect(publicOrigin('http://vault.example.test', request)).toBe('https://x.test');
    expect(publicOrigin('http://localhost.example.test', request)).toBe('https://x.test');
  });

  it('ignores a configured value that is not an http(s) URL', () => {
    expect(publicOrigin('not a url', 'https://x.test/api/config')).toBe('https://x.test');
    expect(publicOrigin('ftp://vault.example.test', 'https://x.test/api/config')).toBe(
      'https://x.test',
    );
    expect(publicOrigin('', 'https://x.test:8443/api/config')).toBe('https://x.test:8443');
  });
});

describe('gitHashFrom', () => {
  it('accepts full and abbreviated lowercase hashes', () => {
    expect(gitHashFrom('abcdef0')).toBe('abcdef0');
    expect(gitHashFrom('0123456789abcdef0123456789abcdef01234567')).toBe(
      '0123456789abcdef0123456789abcdef01234567',
    );
  });

  it('rejects anything else', () => {
    for (const value of [
      undefined,
      '',
      'abc',
      'abcdef',
      'ABCDEF0',
      'abcdefg',
      'a'.repeat(41),
      'abcdef0\n',
    ]) {
      expect(gitHashFrom(value)).toBeNull();
    }
  });
});

describe('GET /api/now and /api/version', () => {
  it('answers /now with the current time, like /alive', async () => {
    const before = Date.now();
    const res = await apiHandler(makeEvent('GET', '/api/now'));
    expect(res.statusCode).toBe(200);
    const value = JSON.parse(res.body) as string;
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(Date.parse(value)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('answers /version with the Bitwarden version as a JSON string', async () => {
    const res = await apiHandler(makeEvent('GET', '/api/version'));
    expect(res.statusCode).toBe(200);
    expect(res.headers?.['content-type']).toBe('application/json; charset=utf-8');
    expect(JSON.parse(res.body)).toBe(BITWARDEN_SERVER_VERSION);
  });
});
