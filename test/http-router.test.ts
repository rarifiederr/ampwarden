import { HTTPException } from 'hono/http-exception';
import { describe, expect, it } from 'vitest';
import {
  acceptsGzip,
  ApiError,
  apiErrorBody,
  createRouter,
  DEFAULT_HEADERS,
  IdentityError,
  identityErrorBody,
  type LogRecord,
  type RouterOptions,
} from '../src/http';

function makeApp(options: Partial<RouterOptions> = {}) {
  const records: LogRecord[] = [];
  const app = createRouter({ basePath: '/api', log: (r) => records.push(r), ...options });
  app.get('/ok', (c) => c.json({ ok: true }));
  app.get('/cached', (c) => c.json({}, 200, { 'cache-control': 'max-age=60' }));
  app.get('/big', (c) => c.json({ data: 'x'.repeat(5000) }));
  app.get('/api-error', () => {
    throw new ApiError('Invalid thing.', { validationErrors: { thing: ['Invalid.'] } });
  });
  app.get('/identity-error', () => {
    throw new IdentityError('invalid_grant', 'invalid_username_or_password', {
      message: 'Username or password is incorrect. Try again.',
    });
  });
  app.get('/hono-error', () => {
    throw new HTTPException(413, { message: 'Payload too large.' });
  });
  app.get('/crash', () => {
    throw new TypeError('secret-from-body cannot be read');
  });
  app.post('/echo', async (c) => c.json({ length: (await c.req.text()).length }));
  return { app, records };
}

describe('router', () => {
  it('answers unknown routes with a Bitwarden-shaped 404', async () => {
    const { app } = makeApp();
    for (const [method, path] of [
      ['GET', '/api/missing'],
      ['POST', '/api/ok'],
      ['GET', '/api'],
      ['GET', '/elsewhere'],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await res.json()).toEqual(apiErrorBody('Resource not found.', null));
    }
  });

  it('sets no-store and nosniff on every response, including errors', async () => {
    const { app } = makeApp();
    for (const path of ['/api/ok', '/api/missing', '/api/crash', '/api/api-error']) {
      const res = await app.request(path);
      for (const [name, value] of Object.entries(DEFAULT_HEADERS)) {
        expect(res.headers.get(name)).toBe(value);
      }
    }
  });

  it('keeps a cache policy a handler set', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/cached');
    expect(res.headers.get('cache-control')).toBe('max-age=60');
  });

  it('maps ApiError and IdentityError to their status and body', async () => {
    const { app } = makeApp();
    const api = await app.request('/api/api-error');
    expect(api.status).toBe(400);
    expect(await api.json()).toEqual(apiErrorBody('Invalid thing.', { thing: ['Invalid.'] }));

    const identity = await app.request('/api/identity-error');
    expect(identity.status).toBe(400);
    expect(await identity.json()).toEqual(
      identityErrorBody(
        'invalid_grant',
        'invalid_username_or_password',
        'Username or password is incorrect. Try again.',
      ),
    );
  });

  it("maps Hono's client errors to the Bitwarden shape", async () => {
    const { app } = makeApp();
    const res = await app.request('/api/hono-error');
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual(apiErrorBody('Payload too large.'));
  });

  it('answers unexpected errors with a generic 500 and logs no message', async () => {
    const { app, records } = makeApp();
    const res = await app.request('/api/crash');
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('secret-from-body');
    expect(JSON.parse(text)).toEqual(apiErrorBody('An unexpected error occurred.'));

    const error = records.find((r) => r.type === 'error');
    expect(error).toMatchObject({ type: 'error', errorName: 'TypeError' });
    expect(error?.type === 'error' && error.stack).toMatch(/^\s+at /);
    expect(JSON.stringify(records)).not.toContain('secret-from-body');
    expect(records.find((r) => r.type === 'request')).toMatchObject({ status: 500 });
  });

  it('logs one metadata line per request, without the body or query string', async () => {
    const { app, records } = makeApp();
    await app.request('/api/echo?token=secret-query', {
      method: 'POST',
      body: 'secret-body',
      headers: {
        'device-type': '9',
        'bitwarden-client-name': 'web',
        'bitwarden-client-version': '2026.12.0',
        authorization: 'Bearer secret-token',
      },
    });
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record).toMatchObject({
      type: 'request',
      method: 'POST',
      path: '/api/echo',
      status: 200,
      deviceType: '9',
      clientName: 'web',
      clientVersion: '2026.12.0',
    });
    expect(record?.type === 'request' && record.latencyMs).toBeGreaterThanOrEqual(0);
    expect(record?.requestId).toMatch(/[0-9a-f-]{36}/);
    const logged = JSON.stringify(records);
    for (const secret of ['secret-query', 'secret-body', 'secret-token']) {
      expect(logged).not.toContain(secret);
    }
  });

  it('logs missing client headers as null and caps long ones', async () => {
    const { app, records } = makeApp();
    await app.request('/api/ok', { headers: { 'bitwarden-client-name': 'x'.repeat(500) } });
    expect(records[0]).toMatchObject({ deviceType: null, clientVersion: null });
    expect(records[0]?.type === 'request' && records[0].clientName).toHaveLength(64);
  });

  it('can leave paths out of the log', async () => {
    const { app, records } = makeApp({ logPaths: false });
    await app.request('/api/ok');
    expect(records[0]).toMatchObject({ type: 'request', path: null, status: 200 });
  });

  it('logs preflight requests too', async () => {
    const { app, records } = makeApp();
    await app.request('/api/ok', { method: 'OPTIONS' });
    expect(records[0]).toMatchObject({ method: 'OPTIONS', status: 204 });
  });

  it('compresses large responses when the client accepts gzip', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/big', { headers: { 'accept-encoding': 'gzip, br' } });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('vary')).toContain('Accept-Encoding');
    const body = await new Response(res.body?.pipeThrough(new DecompressionStream('gzip'))).json();
    expect(body).toEqual({ data: 'x'.repeat(5000) });
  });

  it('leaves small responses and clients without gzip uncompressed', async () => {
    const { app } = makeApp();
    const small = await app.request('/api/ok', { headers: { 'accept-encoding': 'gzip' } });
    expect(small.headers.get('content-encoding')).toBeNull();
    const plain = await app.request('/api/big');
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(await plain.json()).toEqual({ data: 'x'.repeat(5000) });
  });
});

describe('acceptsGzip', () => {
  it.each([
    ['gzip', true],
    ['gzip, deflate, br', true],
    ['br;q=1.0, gzip;q=0.8', true],
    ['*', true],
    ['gzip;q=0', false],
    ['gzip;q=0, *', false],
    ['*;q=0', false],
    ['br', false],
    ['identity', false],
    ['', false],
    [undefined, false],
  ])('%s → %s', (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected);
  });
});
