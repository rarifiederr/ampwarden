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
import { isWrappedNonError } from '../src/http/app';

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
  app.get('/hono-error-blank', () => {
    throw new HTTPException(400);
  });
  app.get('/hono-5xx', () => {
    throw new HTTPException(503, { message: 'secret-internal-detail' });
  });
  app.get('/throw-string', () => {
    // oxlint-disable-next-line no-throw-literal -- the case under test.
    throw 'secret-thrown-string';
  });
  app.get('/throw-object', () => {
    // oxlint-disable-next-line no-throw-literal -- the case under test.
    throw { secret: 'secret-thrown-object' };
  });
  app.get('/throw-multiline', () => {
    // oxlint-disable-next-line no-throw-literal -- the case under test.
    throw 'secret-line\n    at secret-frame (evil.js:1:1)';
  });
  app.use('/middleware-throw', () => {
    // oxlint-disable-next-line no-throw-literal -- the case under test.
    throw 'secret-from-middleware';
  });
  app.get('/middleware-throw', (c) => c.json({ ok: true }));
  app.get('/error-with-cause', () => {
    throw new Error('internal failure', { cause: 'secret-cause' });
  });
  app.get('/redirect', () => Response.redirect('https://vault.example.test/next', 302));
  app.get('/teapot', (c) => c.json({ data: 'z'.repeat(3000) }, 418));
  app.get('/length', (c) =>
    c.body('w'.repeat(5000), 200, {
      'content-type': 'text/plain',
      'content-length': '5000',
    }),
  );
  app.get('/encoded', (c) =>
    c.body('v'.repeat(5000), 200, {
      'content-type': 'text/plain',
      'content-encoding': 'br',
    }),
  );
  app.get('/no-transform', (c) =>
    c.json({ data: 'u'.repeat(3000) }, 200, {
      'cache-control': 'no-store, no-transform',
    }),
  );
  app.get('/binary', (c) =>
    c.body(new Uint8Array(3000), 200, {
      'content-type': 'application/octet-stream',
    }),
  );
  app.get('/vary', (c) =>
    c.json({ data: 't'.repeat(3000) }, 200, {
      vary: 'Origin, Accept-Encoding',
    }),
  );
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

  it('sets no-store and nosniff on every response, including errors and preflights', async () => {
    expect(DEFAULT_HEADERS).toEqual({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    const { app } = makeApp();
    for (const [method, path] of [
      ['GET', '/api/ok'],
      ['GET', '/api/missing'],
      ['GET', '/api/crash'],
      ['GET', '/api/api-error'],
      ['GET', '/api/redirect'],
      ['GET', '/elsewhere'],
      ['OPTIONS', '/api/ok'],
    ]) {
      const res = await app.request(path!, { method });
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('sends JSON as application/json; charset=utf-8', async () => {
    const { app } = makeApp();
    for (const path of ['/api/ok', '/api/missing', '/api/api-error']) {
      const res = await app.request(path);
      expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    }
  });

  it('runs the middleware for paths outside the base path', async () => {
    const { app, records } = makeApp();
    const res = await app.request('/elsewhere', { headers: { origin: 'file://' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('access-control-allow-origin')).toBe('file://');
    expect(records).toEqual([expect.objectContaining({ path: '/elsewhere', status: 404 })]);
  });

  it('can change headers of responses whose headers are immutable', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/redirect', {
      headers: { origin: 'bw-desktop-file://bundle' },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://vault.example.test/next');
    expect(res.headers.get('access-control-allow-origin')).toBe('bw-desktop-file://bundle');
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
    const blank = await app.request('/api/hono-error-blank');
    expect(blank.status).toBe(400);
    expect(await blank.json()).toEqual(apiErrorBody('The request is invalid.'));
  });

  it("hides the message of Hono's server errors behind a generic 500", async () => {
    const { app, records } = makeApp();
    const res = await app.request('/api/hono-5xx');
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('secret-internal-detail');
    expect(JSON.parse(text)).toEqual(apiErrorBody('An unexpected error occurred.'));
    expect(JSON.stringify(records)).not.toContain('secret-internal-detail');
  });

  it('turns thrown non-Error values into a logged 500 with CORS headers', async () => {
    const { app, records } = makeApp();
    const res = await app.request('/api/throw-string', { headers: { origin: 'file://' } });
    expect(res.status).toBe(500);
    expect(res.headers.get('access-control-allow-origin')).toBe('file://');
    expect(await res.json()).toEqual(apiErrorBody('An unexpected error occurred.'));
    expect(records.find((r) => r.type === 'error')).toMatchObject({ errorName: 'NonErrorThrown' });
    expect(JSON.stringify(records)).not.toContain('secret-thrown-string');
  });

  it('names thrown non-string, non-Error values NonErrorThrown and logs no part of them', async () => {
    const { app, records } = makeApp();
    const res = await app.request('/api/throw-object', { headers: { origin: 'file://' } });
    expect(res.status).toBe(500);
    expect(res.headers.get('access-control-allow-origin')).toBe('file://');
    expect(await res.json()).toEqual(apiErrorBody('An unexpected error occurred.'));
    expect(records.find((r) => r.type === 'error')).toMatchObject({ errorName: 'NonErrorThrown' });
    expect(JSON.stringify(records)).not.toContain('secret-thrown-object');
  });

  it('keeps every line of a thrown multi-line string out of the logs', async () => {
    const { app, records } = makeApp();
    const res = await app.request('/api/throw-multiline');
    expect(res.status).toBe(500);
    expect(records.find((r) => r.type === 'error')).toMatchObject({ errorName: 'NonErrorThrown' });
    expect(JSON.stringify(records)).not.toContain('secret-line');
    expect(JSON.stringify(records)).not.toContain('secret-frame');
  });

  it('handles a non-Error thrown from middleware the same way', async () => {
    const { app, records } = makeApp();
    const res = await app.request('/api/middleware-throw', { headers: { origin: 'file://' } });
    expect(res.status).toBe(500);
    expect(res.headers.get('access-control-allow-origin')).toBe('file://');
    expect(await res.json()).toEqual(apiErrorBody('An unexpected error occurred.'));
    expect(records.find((r) => r.type === 'error')).toMatchObject({ errorName: 'NonErrorThrown' });
    expect(JSON.stringify(records)).not.toContain('secret-from-middleware');
  });

  it('keeps the name of a real Error that has a non-Error cause', async () => {
    const { app, records } = makeApp();
    const res = await app.request('/api/error-with-cause');
    expect(res.status).toBe(500);
    expect(records.find((r) => r.type === 'error')).toMatchObject({ errorName: 'Error' });
    expect(JSON.stringify(records)).not.toContain('secret-cause');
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

  it('keeps the status of compressed responses', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/teapot', { headers: { 'accept-encoding': 'gzip' } });
    expect(res.status).toBe(418);
    expect(res.headers.get('content-encoding')).toBe('gzip');
  });

  it('drops a content-length that no longer matches the compressed body', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/length', { headers: { 'accept-encoding': 'gzip' } });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('content-length')).toBeNull();
  });

  it('does not compress HEAD, encoded, no-transform or binary responses', async () => {
    const { app } = makeApp();
    const gzip = { 'accept-encoding': 'gzip' };
    const head = await app.request('/api/big', { method: 'HEAD', headers: gzip });
    expect(head.headers.get('content-encoding')).toBeNull();
    const encoded = await app.request('/api/encoded', { headers: gzip });
    expect(encoded.headers.get('content-encoding')).toBe('br');
    expect((await encoded.text()).length).toBe(5000);
    const noTransform = await app.request('/api/no-transform', { headers: gzip });
    expect(noTransform.headers.get('content-encoding')).toBeNull();
    const binary = await app.request('/api/binary', { headers: gzip });
    expect(binary.headers.get('content-encoding')).toBeNull();
  });

  it('adds Vary: Accept-Encoding to compressible responses whether or not it compressed', async () => {
    const { app } = makeApp();
    for (const headers of [{}, { 'accept-encoding': 'gzip' }] as Record<string, string>[]) {
      const res = await app.request('/api/ok', { headers });
      expect(res.headers.get('vary')).toContain('Accept-Encoding');
    }
  });

  it('does not repeat Vary tokens a handler already set', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/vary', {
      headers: { 'accept-encoding': 'gzip', origin: 'file://' },
    });
    expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding');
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
    ['gzip;q=abc', false],
    ['gzip;q=0.001', true],
    ['', false],
    [undefined, false],
  ])('%s → %s', (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected);
  });
});

describe('isWrappedNonError', () => {
  it("recognizes Hono's wrapper for thrown strings and other values", () => {
    expect(isWrappedNonError(new Error('thrown', { cause: 'thrown' }))).toBe(true);
    expect(isWrappedNonError(new Error(undefined, { cause: { a: 1 } }))).toBe(true);
    expect(isWrappedNonError(new Error(undefined, { cause: undefined }))).toBe(true);
    expect(isWrappedNonError(new Error(undefined, { cause: 42 }))).toBe(true);
    expect(isWrappedNonError(new Error('', { cause: { a: 1 } }))).toBe(true);
  });

  it('rejects errors that Hono did not wrap', () => {
    expect(isWrappedNonError(new Error('plain'))).toBe(false);
    expect(isWrappedNonError(new Error())).toBe(false);
    expect(isWrappedNonError(new Error('other message', { cause: 'thrown' }))).toBe(false);
    expect(isWrappedNonError(new Error('x', { cause: { a: 1 } }))).toBe(false);
    expect(isWrappedNonError(new Error(undefined, { cause: new Error('inner') }))).toBe(false);
    expect(isWrappedNonError(new TypeError('thrown', { cause: 'thrown' }))).toBe(false);
  });
});
