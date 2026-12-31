import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STEPS, runScript } from '../e2e/contract/steps';
import { HttpError, joinUrl, newAccount, register, request } from '../e2e/lib/client';
import { KdfType, decrypt } from '../e2e/lib/crypto';
import { KDFS, generatedItem, generatedVault, testAccount } from '../e2e/lib/fixtures';

const KDF = { kdf: KdfType.PBKDF2, kdfIterations: 1000 } as const;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** Replaces fetch with a handler and records every call. */
function stubFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const call = {
        url,
        method: init.method ?? 'GET',
        headers: init.headers as Record<string, string>,
        body: init.body as string | undefined,
      };
      calls.push(call);
      return handler(call);
    }),
  );
  return calls;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('request', () => {
  it('joins base URLs with or without a trailing slash', () => {
    expect(joinUrl('http://h:8080/', '/api/alive')).toBe('http://h:8080/api/alive');
    expect(joinUrl('https://h/base', 'api/alive')).toBe('https://h/base/api/alive');
  });

  it('sends JSON or form bodies with client headers and a bearer token', async () => {
    const calls = stubFetch(() => json({ ok: true }));
    await request('http://h', '/a', { json: { x: 1 }, token: 't' });
    await request('http://h', '/b', {
      form: { grant_type: 'password', scope: 'api offline_access' },
    });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      body: '{"x":1}',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer t',
        'Device-Type': '9',
      },
    });
    expect(calls[1]?.body).toBe('grant_type=password&scope=api+offline_access');
    expect(calls[1]?.headers['Content-Type']).toMatch(/^application\/x-www-form-urlencoded/);
  });

  it('parses only JSON responses', async () => {
    stubFetch(() => new Response('{"a":1}', { headers: { 'content-type': 'text/plain' } }));
    expect((await request('http://h', '/')).json).toBeUndefined();
    stubFetch(() => new Response('not json', { headers: { 'content-type': 'application/json' } }));
    expect((await request('http://h', '/')).json).toBeUndefined();
    stubFetch(() => json('2026.1.0'));
    expect((await request('http://h', '/')).json).toBe('2026.1.0');
  });
});

describe('register', () => {
  const account = newAccount('reg@example.com', 'pw', KDF);

  it('finishes registration with the returned token and the client keys', async () => {
    const calls = stubFetch((call) =>
      call.url.endsWith('send-verification-email')
        ? json('token-1')
        : new Response(null, { status: 200 }),
    );
    await register('http://h', account);
    const finish = JSON.parse(calls[1]!.body!);
    expect(calls[1]!.url).toBe('http://h/identity/accounts/register/finish');
    expect(finish).toMatchObject({
      email: 'reg@example.com',
      emailVerificationToken: 'token-1',
      masterPasswordHash: account.keys.masterPasswordHash,
      userSymmetricKey: account.keys.protectedUserKey,
      userAsymmetricKeys: { publicKey: account.keys.publicKey },
      kdf: 0,
      kdfIterations: 1000,
      kdfMemory: null,
      kdfParallelism: null,
    });
  });

  it('explains when the server mails the token instead', async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    await expect(register('http://h', account)).rejects.toThrow(/mailed the registration token/);
  });

  it('reports a failed request by name and status, without the body', async () => {
    stubFetch(() => json({ message: 'secret-body-detail' }, 400));
    const error = await register('http://h', account).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as Error).message).toBe('send-verification-email failed with HTTP 400');
  });
});

describe('fixtures', () => {
  it('makes unique example.com accounts with the client default KDFs', () => {
    expect(KDFS.PBKDF2).toEqual({ kdf: 0, kdfIterations: 600_000 });
    expect(KDFS.Argon2id).toEqual({ kdf: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 });
    const a = testAccount('X', KDF);
    const b = testAccount('X', KDF);
    expect(a.email).toMatch(/^e2e-x-[0-9a-f]{12}@example\.com$/);
    expect(a.email).not.toBe(b.email);
  });

  it('generates an import body whose items decrypt with the user key', () => {
    const account = newAccount('gen@example.com', 'pw', KDF);
    const vault = generatedVault(account, 25, 4);
    expect(vault.ciphers).toHaveLength(25);
    expect(vault.folders).toHaveLength(4);
    expect(vault.folderRelationships[6]).toEqual({ key: 6, value: 2 });
    const key = account.keys.userKey;
    const cipher = vault.ciphers[10]!;
    expect(decrypt(cipher.name, key).toString()).toBe(generatedItem(10).name);
    expect(decrypt(cipher.login.password, key).toString()).toBe(generatedItem(10).password);
    expect(decrypt(cipher.notes!, key).toString()).toBe('Notes for item 10');
    expect(vault.ciphers[11]!.notes).toBeNull();
  });
});

describe('contract script', () => {
  it('runs every step and skips the ones whose captures are missing', async () => {
    // A server that answers 404 to everything: nothing is captured after registration fails.
    const calls = stubFetch(() => json({ message: 'Not found' }, 404));
    const results = await runScript('http://h');
    expect(results.map((r) => r.step)).toEqual(STEPS.map((s) => s.name));
    const ran = results.filter((r) => r.skipped === undefined).map((r) => r.step);
    expect(ran).toContain('GET /api/config');
    expect(ran).toContain('POST /identity/connect/token (password grant)');
    expect(ran).not.toContain('GET /api/accounts/profile');
    expect(results.find((r) => r.step === 'PUT /api/folders/<id>')).toMatchObject({
      skipped: 'no folderId, accessToken from an earlier step',
    });
    expect(calls.every((call) => call.headers.Authorization === undefined)).toBe(true);
  });

  it('captures tokens and ids and uses them in later steps', async () => {
    const calls = stubFetch((call) => {
      const path = new URL(call.url).pathname;
      if (path.endsWith('send-verification-email')) return json('verify-token');
      if (path === '/identity/connect/token') {
        return json({ access_token: 'access', refresh_token: 'refresh' });
      }
      if (path === '/api/folders' && call.method === 'POST') return json({ id: 'folder-1' });
      if (path === '/api/ciphers' && call.method === 'POST') return json({ id: 'cipher-1' });
      return json({});
    });
    const results = await runScript('http://h');
    expect(results.every((r) => r.skipped === undefined)).toBe(true);
    const finish = calls.find((c) => c.url.endsWith('/register/finish'))!;
    expect(JSON.parse(finish.body!).emailVerificationToken).toBe('verify-token');
    const profile = calls.find((c) => c.url.endsWith('/api/accounts/profile'))!;
    expect(profile.headers.Authorization).toBe('Bearer access');
    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/api/folders/folder-1'))).toBe(
      true,
    );
    expect(
      calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/ciphers/cipher-1')),
    ).toBe(true);
    const cipher = JSON.parse(calls.find((c) => c.url.endsWith('/api/ciphers'))!.body!);
    expect(cipher.folderId).toBe('folder-1');
    // The unauthenticated sync step really sends no token.
    const syncs = calls.filter((c) => c.url === 'http://h/api/sync');
    expect(syncs.map((c) => c.headers.Authorization)).toEqual(['Bearer access', undefined]);
  });
});

/** Runs the harness runner without any target set in the environment. */
const run = (...args: string[]) => {
  const env = { ...process.env };
  delete env.AMPWARDEN_E2E_TARGET;
  delete env.AMPWARDEN_E2E_REFERENCE;
  return spawnSync(process.execPath, ['scripts/e2e.mjs', ...args], { encoding: 'utf8', env });
};

describe('scripts/e2e.mjs', () => {
  it('requires a target, a reference for the contract suite, and a known suite', () => {
    expect(run()).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/--target <url> is required/),
    });
    expect(run('--target', 'ftp://h')).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/http\(s\)/),
    });
    expect(run('--suite', 'contract', '--target', 'http://h')).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/--reference <url> is required/),
    });
    expect(run('--target', 'http://localhost:8080')).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/only connects to HTTPS/),
    });
    expect(run('--suite', 'nope', '--target', 'http://h')).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/unknown suite/),
    });
  });
});
