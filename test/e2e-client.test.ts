import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STEPS, runScript } from '../e2e/contract/steps';
import {
  HttpError,
  cleanUp,
  deleteAccount,
  joinUrl,
  newAccount,
  passwordGrantForm,
  register,
  registerFinishBody,
  request,
} from '../e2e/lib/client';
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
    expect(joinUrl('https://h//', '/a')).toBe('https://h/a');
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

describe('fixtures', () => {
  it('gives each account a random password unrelated to its address', () => {
    const account = testAccount('X', KDF);
    const id = account.email.slice('e2e-x-'.length, -'@example.com'.length);
    expect(account.password).not.toContain(id);
    expect(account.password.length).toBeGreaterThanOrEqual(24);
    expect(testAccount('X', KDF).password).not.toBe(account.password);
  });
});

describe('login and account requests', () => {
  const account = newAccount('grant@example.com', 'pw', KDF);

  it('sends the master password hash, never the password, in the password grant', () => {
    const form = passwordGrantForm(account, 'device-1');
    expect(form).toMatchObject({
      grant_type: 'password',
      username: 'grant@example.com',
      password: account.keys.masterPasswordHash,
      scope: 'api offline_access',
      client_id: 'web',
      deviceType: '9',
      deviceIdentifier: 'device-1',
    });
    expect(Object.values(form)).not.toContain('pw');
  });

  it('sends the whole key pair when registering', () => {
    const body = registerFinishBody(account, 't');
    expect(body.userAsymmetricKeys).toEqual({
      publicKey: account.keys.publicKey,
      encryptedPrivateKey: account.keys.encryptedPrivateKey,
    });
  });

  it('deletes an account with DELETE /api/accounts and the master password hash', async () => {
    const calls = stubFetch(() => new Response(null, { status: 200 }));
    await deleteAccount('http://h', account, {
      accessToken: 'a',
      refreshToken: 'r',
      deviceIdentifier: 'd',
    });
    expect(calls[0]).toMatchObject({
      url: 'http://h/api/accounts',
      method: 'DELETE',
      body: JSON.stringify({ masterPasswordHash: account.keys.masterPasswordHash }),
    });
    expect(calls[0]?.headers.Authorization).toBe('Bearer a');
  });

  it('cleans up by logging in and deleting, and warns with the address when it cannot', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.stubEnv('GITHUB_STEP_SUMMARY', '');
    try {
      const calls = stubFetch((call) =>
        call.url.endsWith('/token')
          ? json({ access_token: 'a', refresh_token: 'r' })
          : new Response(null, { status: 200 }),
      );
      expect(await cleanUp('http://h', account)).toBe(true);
      expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
        'POST /identity/connect/token',
        'DELETE /api/accounts',
      ]);
      expect(stderr).not.toHaveBeenCalled();

      stubFetch((call) =>
        call.url.endsWith('/token')
          ? json({ access_token: 'a', refresh_token: 'r' })
          : new Response(null, { status: 400 }),
      );
      expect(await cleanUp('http://h', account)).toBe(false);
      expect(String(stderr.mock.calls[0]?.[0])).toMatch(
        /could not delete test account grant@example\.com on h: HTTP 400/,
      );
    } finally {
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

/** A server that implements just enough for the whole script, with distinct tokens per grant. */
const fullServer = (call: Call) => {
  const path = new URL(call.url).pathname;
  if (path.endsWith('send-verification-email')) return json('verify-token');
  if (path === '/identity/connect/token') {
    return call.body?.includes('grant_type=refresh_token')
      ? json({ access_token: 'refreshed', refresh_token: 'refresh-2' })
      : json({ access_token: 'first', refresh_token: 'refresh-1' });
  }
  if (path === '/api/folders' && call.method === 'POST') return json({ id: 'folder-1' });
  if (path === '/api/ciphers' && call.method === 'POST') return json({ id: 'cipher-1' });
  return json({});
};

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
    // Registration failed, so there is nothing to clean up: no extra requests.
    expect(calls).toHaveLength(ran.length);
  });

  it('sends each step to the right method and path, in client order', async () => {
    const calls = stubFetch(fullServer);
    await runScript('http://h');
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`))
      .toMatchInlineSnapshot(`
      [
        "GET /api/alive",
        "GET /api/now",
        "GET /api/version",
        "GET /api/config",
        "POST /identity/accounts/prelogin/password",
        "POST /identity/accounts/prelogin",
        "POST /identity/accounts/register/send-verification-email",
        "POST /identity/accounts/register/finish",
        "POST /identity/accounts/prelogin/password",
        "POST /identity/accounts/prelogin",
        "GET /api/devices/knowndevice",
        "POST /identity/connect/token",
        "POST /identity/connect/token",
        "POST /identity/connect/token",
        "GET /api/config",
        "GET /api/accounts/profile",
        "GET /api/accounts/keys",
        "GET /api/accounts/revision-date",
        "POST /api/accounts/verify-password",
        "GET /api/devices/knowndevice",
        "GET /api/settings/domains",
        "POST /api/folders",
        "PUT /api/folders/folder-1",
        "GET /api/folders",
        "POST /api/ciphers",
        "PUT /api/ciphers/cipher-1",
        "GET /api/ciphers/cipher-1",
        "PUT /api/ciphers/cipher-1/delete",
        "PUT /api/ciphers/cipher-1/restore",
        "POST /api/ciphers/import",
        "GET /api/sync",
        "GET /api/sync?excludeDomains=true",
        "GET /api/sync",
        "DELETE /api/ciphers/cipher-1",
        "DELETE /api/folders/folder-1",
        "DELETE /api/accounts",
      ]
    `);
  });

  it('captures tokens and ids and uses them in later steps', async () => {
    const calls = stubFetch(fullServer);
    const results = await runScript('http://h');
    expect(results.every((r) => r.skipped === undefined)).toBe(true);
    const finish = calls.find((c) => c.url.endsWith('/register/finish'))!;
    expect(JSON.parse(finish.body!).emailVerificationToken).toBe('verify-token');

    const tokenCalls = calls.filter((c) => c.url.endsWith('/identity/connect/token'));
    const forms = tokenCalls.map((c) => new URLSearchParams(c.body));
    const account = JSON.parse(finish.body!) as { masterPasswordHash: string };
    expect(forms[0]?.get('password')).not.toBe(account.masterPasswordHash);
    expect(forms[1]?.get('password')).toBe(account.masterPasswordHash);
    expect(forms[2]?.get('refresh_token')).toBe('refresh-1');
    expect(tokenCalls.every((c) => c.headers.Accept === 'application/json')).toBe(true);

    // Every authenticated step after the refresh uses the refreshed token.
    const authed = calls.filter((c) => c.headers.Authorization !== undefined);
    expect(authed.length).toBeGreaterThan(10);
    expect(new Set(authed.map((c) => c.headers.Authorization))).toEqual(
      new Set(['Bearer refreshed']),
    );

    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/api/folders/folder-1'))).toBe(
      true,
    );
    const cipher = JSON.parse(calls.find((c) => c.url.endsWith('/api/ciphers'))!.body!);
    expect(cipher.folderId).toBe('folder-1');
    // The unauthenticated sync step really sends no token.
    const syncs = calls.filter((c) => c.url === 'http://h/api/sync');
    expect(syncs.map((c) => c.headers.Authorization)).toEqual(['Bearer refreshed', undefined]);
  });

  it('deletes a registered account itself when the script stops early', async () => {
    let failed = false;
    const calls = stubFetch((call) => {
      if (call.url.endsWith('/api/folders') && call.method === 'POST' && !failed) {
        failed = true;
        throw new TypeError('fetch failed');
      }
      return fullServer(call);
    });
    await expect(runScript('http://h')).rejects.toThrow('fetch failed');
    expect(calls.slice(-2).map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'POST /identity/connect/token',
      'DELETE /api/accounts',
    ]);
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
    expect(run('--suite', 'contract', '--target=http://h')).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/--reference <url> is required/),
    });
    expect(run('--target', 'http://localhost:8080')).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/only connects to HTTPS/),
    });
    expect(run('--suite', 'toString', '--target', 'https://h')).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/unknown suite/),
    });
  });

  it('refuses URLs with credentials, which would end up in logs', () => {
    expect(run('--target', 'https://user:secret@h')).toMatchObject({
      status: 2,
      stderr: expect.stringMatching(/must not contain a user name or password/),
    });
  });

  it('applies the bw checks to named files, not to the suite option', () => {
    // A named CLI file needs HTTPS even with --suite contract.
    expect(
      run(
        '--suite',
        'contract',
        '--reference',
        'http://r',
        '--target',
        'http://h',
        'e2e/cli.e2e.ts',
      ),
    ).toMatchObject({ status: 2, stderr: expect.stringMatching(/only connects to HTTPS/) });
  });

  it('fails when the suite fails', () => {
    // Nothing listens on port 1, so every contract step fails.
    const result = run(
      '--suite',
      'contract',
      '--reference',
      'https://127.0.0.1:1',
      '--target',
      'https://127.0.0.1:1',
    );
    expect(result.status).not.toBe(0);
    expect(result.status).not.toBe(2);
  }, 60_000);
});
