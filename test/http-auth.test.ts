import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { AccessTokens, authenticate } from '../src/crypto';
import { apiErrorBody, createRouter, type LogRecord } from '../src/http';
import { bearerToken, requireAccessToken, type AuthEnv } from '../src/http/auth';
import type { User } from '../src/models/user';
import { FakeKms, makeUser } from './tokens';

const NOW = new Date('2026-12-29T12:00:00.000Z');
const DEVICE = { identifier: 'device-1' };

function makeApp(options: { users?: User[]; now?: () => Date; failUsers?: boolean } = {}) {
  const kms = new FakeKms();
  const tokens = new AccessTokens({
    keyId: kms.keyId,
    client: kms,
    issuer: 'ampwarden|login',
    now: options.now ?? (() => NOW),
  });
  const users = {
    getById: async (id: string) => {
      if (options.failUsers) throw new Error('DynamoDB unavailable');
      return (options.users ?? []).find((u) => u.id === id);
    },
  };
  const records: LogRecord[] = [];
  const router = createRouter({ basePath: '/api', log: (r) => records.push(r) });
  const app = router as unknown as Hono<AuthEnv>;
  app.use(
    '/me',
    requireAccessToken((token) => authenticate(token, tokens, users)),
  );
  app.get('/me', (c) => c.json({ id: c.get('auth').user.id }));
  return { app, tokens, records };
}

const get = (
  app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> },
  auth?: string,
) => app.request('/api/me', auth === undefined ? {} : { headers: { authorization: auth } });

/** What a 401 answer is checked for. */
async function summary(res: Response) {
  return {
    status: res.status,
    wwwAuthenticate: res.headers.get('www-authenticate'),
    cacheControl: res.headers.get('cache-control'),
    body: res.status === 401 ? await res.json() : null,
  };
}

const UNAUTHORIZED = {
  status: 401,
  wwwAuthenticate: 'Bearer',
  cacheControl: 'no-store',
  body: apiErrorBody('Unauthorized.', null),
};

describe('bearerToken', () => {
  it.each([
    ['Bearer abc.def.ghi', 'abc.def.ghi'],
    ['bearer abc', 'abc'],
    ['BEARER  abc ', 'abc'],
    ['Basic abc', undefined],
    ['Bearer', undefined],
    ['Bearer ', undefined],
    ['Bearer a b', undefined],
    ['', undefined],
    [undefined, undefined],
  ])('%j -> %j', (header, token) => {
    expect(bearerToken(header)).toBe(token);
  });
});

describe('requireAccessToken', () => {
  it('lets a valid token through and attaches the user', async () => {
    const user = makeUser();
    const { app, tokens } = makeApp({ users: [user] });
    const { token } = await tokens.issue(user, DEVICE);
    const res = await get(app, `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: user.id });
  });

  it('answers 401 without a token or with another scheme', async () => {
    const { app } = makeApp();
    expect(await summary(await get(app))).toEqual(UNAUTHORIZED);
    expect(await summary(await get(app, 'Basic dXNlcjpwYXNz'))).toEqual(UNAUTHORIZED);
  });

  it('answers 401 to a tampered token', async () => {
    const user = makeUser();
    const { app, tokens } = makeApp({ users: [user] });
    const { token } = await tokens.issue(user, DEVICE);
    const [header, payload, signature] = token.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: 'other' })).toString('base64url');
    expect(await summary(await get(app, `Bearer ${header}.${forged}.${signature}`))).toEqual(
      UNAUTHORIZED,
    );
  });

  it('answers 401 to an expired token', async () => {
    const user = makeUser();
    let now = NOW;
    const { app, tokens } = makeApp({ users: [user], now: () => now });
    const { token } = await tokens.issue(user, DEVICE);
    now = new Date(NOW.getTime() + 2 * 3600 * 1000);
    expect(await summary(await get(app, `Bearer ${token}`))).toEqual(UNAUTHORIZED);
  });

  it('answers 401 once the security stamp changes', async () => {
    const user = makeUser();
    const users = [user];
    const { app, tokens } = makeApp({ users });
    const { token } = await tokens.issue(user, DEVICE);
    expect((await get(app, `Bearer ${token}`)).status).toBe(200);
    users[0] = { ...user, securityStamp: 'rotated' };
    expect(await summary(await get(app, `Bearer ${token}`))).toEqual(UNAUTHORIZED);
  });

  it('answers 500, not 401, when the user lookup fails', async () => {
    const user = makeUser();
    const { app, tokens, records } = makeApp({ users: [user], failUsers: true });
    const { token } = await tokens.issue(user, DEVICE);
    const res = await get(app, `Bearer ${token}`);
    expect(res.status).toBe(500);
    // The log names the error but never contains the token.
    expect(JSON.stringify(records)).not.toContain(token);
    expect(records.some((r) => r.type === 'error')).toBe(true);
  });

  it('never logs the token', async () => {
    const user = makeUser();
    const { app, tokens, records } = makeApp({ users: [user] });
    const { token } = await tokens.issue(user, DEVICE);
    await get(app, `Bearer ${token}`);
    await get(app, `Bearer ${token}x`);
    expect(JSON.stringify(records)).not.toContain(token.split('.')[2]);
  });
});
