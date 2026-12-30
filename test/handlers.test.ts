import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { handle } from '@hono/aws-lambda';
import { createApiApp, formatDate } from '../amplify/functions/api/app';
import { handler as apiHandler } from '../amplify/functions/api/handler';
import { handler as iconsHandler } from '../amplify/functions/icons/handler';
import { handler as identityHandler } from '../amplify/functions/identity/handler';
import { apiErrorBody, readJson } from '../src/http';
import { makeEvent } from './fixtures';

let info: MockInstance<typeof console.info>;
// One argument, a plain object: the Lambda runtime's JSON log format nests it under `message`.
const logged = () =>
  info.mock.calls.map((args) => {
    expect(args).toHaveLength(1);
    expect(args[0]).toBeTypeOf('object');
    return args[0] as object;
  });

beforeEach(() => {
  info = vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  info.mockRestore();
});

describe.each([
  ['identity', identityHandler, '/identity/unknown'],
  ['api', apiHandler, '/api/unknown'],
  ['icons', iconsHandler, '/icons/example.com/icon.png'],
])('%s Lambda handler', (_name, handler, path) => {
  it('answers unknown routes with a Bitwarden-shaped 404', async () => {
    const res = await handler(makeEvent('GET', path));
    expect(res.statusCode).toBe(404);
    expect(res.isBase64Encoded).toBe(false);
    expect(res.headers?.['content-type']).toBe('application/json; charset=utf-8');
    expect(res.headers?.['x-content-type-options']).toBe('nosniff');
    expect(res.headers?.['cache-control']).toBe('no-store');
    expect(JSON.parse(res.body)).toEqual(apiErrorBody('Resource not found.', null));
  });

  it('never logs the body, query string or other headers (#53)', async () => {
    const secret = 'S3CRET-vault-data';
    await handler(
      makeEvent('POST', path, {
        body: `password=${secret}&username=${secret}`,
        rawQueryString: `access_token=${secret}`,
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/x-www-form-urlencoded',
          cookie: secret,
          'bitwarden-client-name': 'cli',
        },
      }),
    );
    const output = JSON.stringify(info.mock.calls);
    expect(output).not.toContain(secret);
    expect(logged()).toEqual([expect.objectContaining({ type: 'request', clientName: 'cli' })]);
  });

  it("logs API Gateway's request id", async () => {
    await handler(makeEvent('GET', path, { requestId: 'gw-123' }));
    expect(logged()).toEqual([expect.objectContaining({ requestId: 'gw-123', status: 404 })]);
  });
});

describe('GET /api/alive', () => {
  it('answers 200 with the current time as a JSON string', async () => {
    const before = Date.now();
    const res = await apiHandler(makeEvent('GET', '/api/alive'));
    expect(res.statusCode).toBe(200);
    const value = JSON.parse(res.body) as string;
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(Date.parse(value)).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe('formatDate', () => {
  it('writes UTC with six fractional digits', () => {
    expect(formatDate(new Date(Date.UTC(2026, 11, 21, 2, 38, 9, 123)))).toBe(
      '2026-12-21T02:38:09.123000Z',
    );
  });
});

describe('icons Lambda', () => {
  it('does not log the path, which names a site in the vault', async () => {
    await iconsHandler(makeEvent('GET', '/icons/private-bank.example/icon.png'));
    expect(JSON.stringify(logged())).not.toContain('private-bank');
    expect(logged()).toEqual([expect.objectContaining({ path: null })]);
  });
});

describe('Lambda adapter', () => {
  it('leaves small bodies uncompressed and not base64-encoded', async () => {
    const res = await apiHandler(
      makeEvent('GET', '/api/missing', { headers: { 'accept-encoding': 'gzip' } }),
    );
    expect(res.statusCode).toBe(404);
    expect(res.isBase64Encoded).toBe(false);
    expect(res.headers?.['content-encoding']).toBeUndefined();
  });

  it('answers preflights', async () => {
    const res = await apiHandler(
      makeEvent('OPTIONS', '/api/ciphers', {
        headers: {
          origin: 'chrome-extension://nngceckbapebfimnlniiiahkandclblb',
          'access-control-request-method': 'POST',
        },
      }),
    );
    expect(res.statusCode).toBe(204);
    expect(res.headers?.['access-control-allow-origin']).toBe(
      'chrome-extension://nngceckbapebfimnlniiiahkandclblb',
    );
  });

  it('returns compressed bodies as base64 with content-encoding', async () => {
    const app = createApiApp({ log: () => {} });
    app.get('/big', (c) => c.json({ data: 'y'.repeat(4000) }));
    const res = await handle(app)(
      makeEvent('GET', '/api/big', { headers: { 'accept-encoding': 'gzip' } }),
    );
    expect(res.isBase64Encoded).toBe(true);
    expect(res.headers?.['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(Buffer.from(res.body, 'base64')).toString('utf8'))).toEqual({
      data: 'y'.repeat(4000),
    });
  });

  it('decodes base64 request bodies', async () => {
    const app = createApiApp({ log: () => {} });
    app.post('/echo', async (c) => c.json(await readJson(c)));
    const res = await handle(app)(
      makeEvent('POST', '/api/echo', {
        body: Buffer.from('{"Name":"n"}').toString('base64'),
        isBase64Encoded: true,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ name: 'n' });
  });
});
