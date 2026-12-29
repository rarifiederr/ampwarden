import { describe, expect, it } from 'vitest';
import {
  ApiError,
  createRouter,
  MAX_JSON_DEPTH,
  normalizeKeys,
  readJson,
  toCamelCase,
} from '../src/http';

describe('toCamelCase', () => {
  it.each([
    ['MasterPasswordHash', 'masterPasswordHash'],
    ['masterPasswordHash', 'masterPasswordHash'],
    ['Id', 'id'],
    ['id', 'id'],
    ['SSN', 'ssn'],
    ['URLValue', 'urlValue'],
    ['TOTP', 'totp'],
    ['A1', 'a1'],
    ['K', 'k'],
    ['aB', 'aB'],
    ['iOS', 'iOS'],
    ['', ''],
  ])('%s → %s', (input, expected) => {
    expect(toCamelCase(input)).toBe(expected);
  });
});

describe('normalizeKeys', () => {
  it('camelCases property names at every depth, inside arrays too', () => {
    expect(
      normalizeKeys({
        Name: 'x',
        Login: { Username: 'u', Uris: [{ Uri: 'https://a', Match: null }] },
        Fields: [{ Name: 'n', Value: 'v', Type: 0 }],
        Identity: { SSN: 's' },
      }),
    ).toEqual({
      name: 'x',
      login: { username: 'u', uris: [{ uri: 'https://a', match: null }] },
      fields: [{ name: 'n', value: 'v', type: 0 }],
      identity: { ssn: 's' },
    });
  });

  it('leaves keys that are not property names, such as ids, alone', () => {
    const id = 'C8A1E9D2-0B7F-4E3A-9C6D-5F4E3D2C1B0A';
    expect(normalizeKeys({ Ciphers: { [id]: 'k', 'https://x': 1, _private: 2 } })).toEqual({
      ciphers: { [id]: 'k', 'https://x': 1, _private: 2 },
    });
  });

  it('rejects bodies nested deeper than MAX_JSON_DEPTH', () => {
    let deep: unknown = 1;
    for (let i = 0; i <= MAX_JSON_DEPTH; i++) deep = [deep];
    expect(() => normalizeKeys(deep)).toThrow(ApiError);
    let ok: unknown = 1;
    for (let i = 0; i < MAX_JSON_DEPTH; i++) ok = { A: ok };
    expect(() => normalizeKeys(ok)).not.toThrow();
  });

  it('passes scalars through', () => {
    expect(normalizeKeys('s')).toBe('s');
    expect(normalizeKeys(1)).toBe(1);
    expect(normalizeKeys(null)).toBeNull();
    expect(normalizeKeys([1, 'a'])).toEqual([1, 'a']);
  });

  it('drops __proto__ keys instead of changing the prototype', () => {
    const result = normalizeKeys(JSON.parse('{"__proto__": {"polluted": true}, "A": 1}')) as Record<
      string,
      unknown
    >;
    expect(result).toEqual({ a: 1 });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect((result as { polluted?: unknown }).polluted).toBeUndefined();
  });
});

function makeApp() {
  const app = createRouter({ basePath: '/api', log: () => {} });
  app.post('/echo', async (c) => c.json(await readJson(c)));
  return app;
}

describe('readJson', () => {
  it('parses the body and normalizes its keys', async () => {
    const res = await makeApp().request('/api/echo', {
      method: 'POST',
      body: JSON.stringify({ MasterPasswordHash: 'h', Kdf: 0 }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ masterPasswordHash: 'h', kdf: 0 });
  });

  it('rejects an empty or blank body with a 400', async () => {
    for (const body of [undefined, '  \n ']) {
      const res = await makeApp().request('/api/echo', { method: 'POST', body });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ message: 'A request body is required.' });
    }
  });

  it('rejects a deeply nested body with a 400, not a stack overflow', async () => {
    const body = '['.repeat(200_000) + ']'.repeat(200_000);
    const res = await makeApp().request('/api/echo', { method: 'POST', body });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ message: 'The request body is nested too deeply.' });
  });

  it('rejects malformed JSON with a generic 400 that does not quote the body', async () => {
    const secret = 'secret-key-material';
    const res = await makeApp().request('/api/echo', { method: 'POST', body: `{${secret}` });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toMatchObject({
      message: 'The request body is not valid JSON.',
      object: 'error',
    });
  });

  it('throws ApiError', async () => {
    const app = createRouter({ basePath: '/api', log: () => {} });
    let caught: unknown;
    app.post('/x', async (c) => {
      try {
        await readJson(c);
      } catch (error) {
        caught = error;
      }
      return c.json({});
    });
    await app.request('/api/x', { method: 'POST', body: 'nope' });
    expect(caught).toBeInstanceOf(ApiError);
  });
});
