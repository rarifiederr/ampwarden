import { describe, expect, it } from 'vitest';
import { createRouter, isAllowedOrigin } from '../src/http';

const VAULT = 'https://vault.example.test';

describe('isAllowedOrigin', () => {
  it.each([
    [VAULT, true],
    ['chrome-extension://nngceckbapebfimnlniiiahkandclblb', true],
    ['moz-extension://1b6d9f4a-3c2e-4f1a-9b8c-0d7e6f5a4b3c', true],
    ['safari-web-extension://8e1f2a3b-4c5d-6e7f-8a9b-0c1d2e3f4a5b', true],
    ['file://', true],
    ['bw-desktop-file://bundle', true],
    ['bw-desktop-file://other', false],
    ['https://evil.example', false],
    ['https://vault.example.test.evil.example', false],
    ['http://vault.example.test', false],
    ['chrome-extension://abc/path', false],
    ['chrome-extension://', false],
    ['null', false],
    ['', false],
    [undefined, false],
  ])('%s → %s', (origin, expected) => {
    expect(isAllowedOrigin(origin, VAULT)).toBe(expected);
  });

  it('compares the vault origin without a trailing slash or path', () => {
    expect(isAllowedOrigin(VAULT, `${VAULT}/`)).toBe(true);
    expect(isAllowedOrigin(VAULT, `${VAULT}/#/vault`)).toBe(true);
    expect(isAllowedOrigin(VAULT, 'vault.example.test')).toBe(false);
    expect(isAllowedOrigin('javascript:', 'javascript:alert(1)')).toBe(false);
  });

  it('allows no vault origin when none is configured', () => {
    expect(isAllowedOrigin(VAULT, undefined)).toBe(false);
    expect(isAllowedOrigin('chrome-extension://abc', undefined)).toBe(true);
  });
});

function makeApp() {
  const app = createRouter({ basePath: '/api', log: () => {}, vaultOrigin: () => VAULT });
  app.get('/thing', (c) => c.json({ ok: true }));
  app.get('/boom', () => {
    throw new Error('boom');
  });
  return app;
}

describe('cors middleware', () => {
  it('answers a preflight from an allowed origin without reaching the routes', async () => {
    const res = await makeApp().request('/api/anything', {
      method: 'OPTIONS',
      headers: {
        origin: VAULT,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type, bitwarden-client-name',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(VAULT);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    expect(res.headers.get('access-control-allow-headers')).toBe(
      'authorization, content-type, bitwarden-client-name',
    );
    expect(res.headers.get('access-control-max-age')).toBe('7200');
    expect(res.headers.get('vary')).toContain('Origin');
    expect(await res.text()).toBe('');
  });

  it('gives a preflight from another origin no CORS headers', async () => {
    const res = await makeApp().request('/api/thing', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('does not echo a malformed request-headers list', async () => {
    const res = await makeApp().request('/api/thing', {
      method: 'OPTIONS',
      headers: {
        origin: VAULT,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'x-ok, bad header',
      },
    });
    expect(res.headers.get('access-control-allow-headers')).toBeNull();
  });

  it('adds CORS headers to responses for allowed origins', async () => {
    const res = await makeApp().request('/api/thing', {
      headers: { origin: 'chrome-extension://nngceckbapebfimnlniiiahkandclblb' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'chrome-extension://nngceckbapebfimnlniiiahkandclblb',
    );
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('access-control-expose-headers')).toBe('Content-Disposition');
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('answers a preflight without requested headers, and trims the list', async () => {
    const plain = await makeApp().request('/api/thing', {
      method: 'OPTIONS',
      headers: { origin: VAULT, 'access-control-request-method': 'GET' },
    });
    expect(plain.headers.get('access-control-allow-origin')).toBe(VAULT);
    expect(plain.headers.get('access-control-allow-headers')).toBeNull();
    const padded = await makeApp().request('/api/thing', {
      method: 'OPTIONS',
      headers: {
        origin: VAULT,
        'access-control-request-method': 'GET',
        'access-control-request-headers': '  authorization  ',
      },
    });
    expect(padded.headers.get('access-control-allow-headers')).toBe('authorization');
  });

  it('allows the desktop app', async () => {
    const res = await makeApp().request('/api/anything', {
      method: 'OPTIONS',
      headers: {
        origin: 'bw-desktop-file://bundle',
        'access-control-request-method': 'POST',
      },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('bw-desktop-file://bundle');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('leaves them off for other origins and for requests without an origin', async () => {
    for (const headers of [{ origin: 'https://evil.example' }, {}] as Record<string, string>[]) {
      const res = await makeApp().request('/api/thing', { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
      expect(res.headers.get('access-control-expose-headers')).toBeNull();
      expect(res.headers.get('vary')).toContain('Origin');
    }
  });

  it('adds CORS headers to error responses, so the web vault can read them', async () => {
    for (const path of ['/api/missing', '/api/boom']) {
      const res = await makeApp().request(path, { headers: { origin: VAULT } });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.headers.get('access-control-allow-origin')).toBe(VAULT);
    }
  });

  it('reads VAULT_ORIGIN from the environment by default', async () => {
    const app = createRouter({ basePath: '/api', log: () => {} });
    app.get('/thing', (c) => c.json({}));
    const previous = process.env.VAULT_ORIGIN;
    try {
      process.env.VAULT_ORIGIN = 'https://env.example.test';
      const res = await app.request('/api/thing', {
        headers: { origin: 'https://env.example.test' },
      });
      expect(res.headers.get('access-control-allow-origin')).toBe('https://env.example.test');
      delete process.env.VAULT_ORIGIN;
      const unset = await app.request('/api/thing', {
        headers: { origin: 'https://env.example.test' },
      });
      expect(unset.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.VAULT_ORIGIN;
      else process.env.VAULT_ORIGIN = previous;
    }
  });
});
