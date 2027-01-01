// The scripted requests of the contract suite (#10). The same script runs
// against the reference server (Vaultwarden) and the target (Ampwarden), each
// with its own fresh account, and the responses are compared by status code and
// JSON shape. Steps follow the order a client uses them: metadata, register,
// log in, then the vault.
import { randomBytes, randomUUID } from 'node:crypto';
import { KdfType, encrypt } from '../lib/crypto';
import {
  CLIENT_HEADERS,
  type HttpResult,
  type TestAccount,
  cleanUp,
  loginCipher,
  passwordGrantForm,
  registerFinishBody,
  request,
} from '../lib/client';
import { testAccount } from '../lib/fixtures';

/** Values a step captures from one server's responses for later steps. */
type Captures = Partial<
  Record<'verificationToken' | 'accessToken' | 'refreshToken' | 'folderId' | 'cipherId', string>
>;

export interface Context {
  account: TestAccount;
  deviceIdentifier: string;
  captures: Captures;
}

export interface Step {
  name: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Captures the step needs; it is skipped on a server where an earlier step didn't provide them. */
  needs?: (keyof Captures)[];
  path: (ctx: Context) => string;
  /** Sends the access token. */
  auth?: boolean;
  headers?: (ctx: Context) => Record<string, string>;
  json?: (ctx: Context) => unknown;
  form?: (ctx: Context) => Record<string, string>;
  /** Shape paths whose keys legitimately differ between servers (see compareShapes). */
  ignore?: string[];
  capture?: (ctx: Context, json: unknown) => void;
}

const field = (json: unknown, key: string): string | undefined => {
  const value = (json as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value : undefined;
};

const base64Url = (value: string) => Buffer.from(value, 'utf8').toString('base64url');

/** Keys Vaultwarden adds for its own use that no Bitwarden client reads. */
const VAULTWARDEN_PROFILE_KEYS = ['_status', 'organizationsNew'];
const VAULTWARDEN_SYNC_KEYS = [
  ...VAULTWARDEN_PROFILE_KEYS.map((key) => `profile.${key}`),
  'policiesNew',
];

/** Clients send Accept: application/json with every token request. */
const TOKEN_HEADERS = () => ({ Accept: 'application/json' });

const contractItem = (ctx: Context, name: string, password: string) =>
  loginCipher(
    ctx.account,
    {
      name,
      username: 'contract-user',
      password,
      uri: 'https://contract.example.net',
      notes: 'Contract notes',
    },
    ctx.captures.folderId,
  );

const unknownEmail = () => `e2e-unknown-${randomBytes(6).toString('hex')}@example.com`;

export const STEPS: Step[] = [
  { name: 'GET /api/alive', path: () => '/api/alive' },
  { name: 'GET /api/now', path: () => '/api/now' },
  { name: 'GET /api/version', path: () => '/api/version' },
  {
    name: 'GET /api/config',
    path: () => '/api/config',
    // Feature flags are each server's own; the set of flags is not part of the contract.
    ignore: ['featureStates.*'],
  },
  {
    name: 'POST /identity/accounts/prelogin/password (unknown email)',
    path: () => '/identity/accounts/prelogin/password',
    json: () => ({ email: unknownEmail() }),
  },
  {
    name: 'POST /identity/accounts/prelogin (unknown email)',
    path: () => '/identity/accounts/prelogin',
    json: () => ({ email: unknownEmail() }),
  },
  {
    name: 'POST /identity/accounts/register/send-verification-email',
    path: () => '/identity/accounts/register/send-verification-email',
    headers: () => ({ Accept: 'application/json' }),
    json: (ctx) => ({
      email: ctx.account.email,
      name: 'Ampwarden E2E',
      receiveMarketingEmails: false,
    }),
    capture: (ctx, json) => {
      if (typeof json === 'string') ctx.captures.verificationToken = json;
    },
  },
  {
    name: 'POST /identity/accounts/register/finish',
    needs: ['verificationToken'],
    path: () => '/identity/accounts/register/finish',
    json: (ctx) => registerFinishBody(ctx.account, ctx.captures.verificationToken!),
  },
  {
    name: 'POST /identity/accounts/prelogin/password',
    path: () => '/identity/accounts/prelogin/password',
    json: (ctx) => ({ email: ctx.account.email }),
  },
  {
    name: 'POST /identity/accounts/prelogin',
    path: () => '/identity/accounts/prelogin',
    json: (ctx) => ({ email: ctx.account.email }),
  },
  {
    // Clients ask before logging in from a new device; the answer is false here.
    name: 'GET /api/devices/knowndevice (new device)',
    path: () => '/api/devices/knowndevice',
    headers: (ctx) => ({
      'X-Request-Email': base64Url(ctx.account.email),
      'X-Device-Identifier': ctx.deviceIdentifier,
    }),
  },
  {
    name: 'POST /identity/connect/token (wrong password)',
    path: () => '/identity/connect/token',
    headers: TOKEN_HEADERS,
    form: (ctx) => ({
      ...passwordGrantForm(ctx.account, ctx.deviceIdentifier),
      password: randomBytes(32).toString('base64'),
    }),
  },
  {
    name: 'POST /identity/connect/token (password grant)',
    path: () => '/identity/connect/token',
    headers: TOKEN_HEADERS,
    form: (ctx) => passwordGrantForm(ctx.account, ctx.deviceIdentifier),
    capture: (ctx, json) => {
      ctx.captures.accessToken = field(json, 'access_token');
      ctx.captures.refreshToken = field(json, 'refresh_token');
    },
  },
  {
    name: 'POST /identity/connect/token (refresh grant)',
    needs: ['refreshToken'],
    path: () => '/identity/connect/token',
    headers: TOKEN_HEADERS,
    form: (ctx) => ({
      grant_type: 'refresh_token',
      client_id: 'web',
      refresh_token: ctx.captures.refreshToken!,
    }),
    // Later steps use the refreshed token, so a refresh that issues a dud fails them.
    capture: (ctx, json) => {
      ctx.captures.accessToken = field(json, 'access_token');
    },
  },
  {
    name: 'GET /api/config (signed in)',
    auth: true,
    path: () => '/api/config',
    ignore: ['featureStates.*'],
  },
  {
    name: 'GET /api/accounts/profile',
    auth: true,
    path: () => '/api/accounts/profile',
    ignore: VAULTWARDEN_PROFILE_KEYS,
  },
  { name: 'GET /api/accounts/keys', auth: true, path: () => '/api/accounts/keys' },
  {
    name: 'GET /api/accounts/revision-date',
    auth: true,
    path: () => '/api/accounts/revision-date',
  },
  {
    name: 'POST /api/accounts/verify-password',
    auth: true,
    path: () => '/api/accounts/verify-password',
    json: (ctx) => ({ masterPasswordHash: ctx.account.keys.masterPasswordHash }),
  },
  {
    name: 'GET /api/devices/knowndevice',
    path: () => '/api/devices/knowndevice',
    headers: (ctx) => ({
      'X-Request-Email': base64Url(ctx.account.email),
      'X-Device-Identifier': ctx.deviceIdentifier,
    }),
  },
  { name: 'GET /api/settings/domains', auth: true, path: () => '/api/settings/domains' },
  {
    name: 'POST /api/folders',
    auth: true,
    path: () => '/api/folders',
    json: (ctx) => ({ name: encrypt('Contract folder', ctx.account.keys.userKey) }),
    capture: (ctx, json) => {
      ctx.captures.folderId = field(json, 'id');
    },
  },
  {
    name: 'PUT /api/folders/<id>',
    method: 'PUT',
    auth: true,
    needs: ['folderId'],
    path: (ctx) => `/api/folders/${ctx.captures.folderId}`,
    json: (ctx) => ({ name: encrypt('Renamed folder', ctx.account.keys.userKey) }),
  },
  { name: 'GET /api/folders', auth: true, path: () => '/api/folders' },
  {
    name: 'POST /api/ciphers',
    auth: true,
    needs: ['folderId'],
    path: () => '/api/ciphers',
    json: (ctx) => contractItem(ctx, 'Contract item', 'contract password'),
    capture: (ctx, json) => {
      ctx.captures.cipherId = field(json, 'id');
    },
  },
  {
    name: 'PUT /api/ciphers/<id>',
    method: 'PUT',
    auth: true,
    needs: ['cipherId', 'folderId'],
    path: (ctx) => `/api/ciphers/${ctx.captures.cipherId}`,
    json: (ctx) => contractItem(ctx, 'Contract item', 'changed password'),
  },
  {
    name: 'GET /api/ciphers/<id>',
    auth: true,
    needs: ['cipherId'],
    path: (ctx) => `/api/ciphers/${ctx.captures.cipherId}`,
  },
  {
    name: 'PUT /api/ciphers/<id>/delete',
    method: 'PUT',
    auth: true,
    needs: ['cipherId'],
    path: (ctx) => `/api/ciphers/${ctx.captures.cipherId}/delete`,
  },
  {
    name: 'PUT /api/ciphers/<id>/restore',
    method: 'PUT',
    auth: true,
    needs: ['cipherId'],
    path: (ctx) => `/api/ciphers/${ctx.captures.cipherId}/restore`,
  },
  {
    name: 'POST /api/ciphers/import',
    auth: true,
    path: () => '/api/ciphers/import',
    json: (ctx) => ({
      ciphers: [contractItem(ctx, 'Imported 1', 'p1'), contractItem(ctx, 'Imported 2', 'p2')].map(
        (cipher) => ({ ...cipher, folderId: null }),
      ),
      folders: [{ name: encrypt('Imported folder', ctx.account.keys.userKey) }],
      folderRelationships: [{ key: 0, value: 0 }],
    }),
  },
  {
    name: 'GET /api/sync',
    auth: true,
    path: () => '/api/sync',
    ignore: VAULTWARDEN_SYNC_KEYS,
  },
  {
    name: 'GET /api/sync?excludeDomains=true',
    auth: true,
    path: () => '/api/sync?excludeDomains=true',
    ignore: VAULTWARDEN_SYNC_KEYS,
  },
  { name: 'GET /api/sync (no token)', path: () => '/api/sync' },
  {
    name: 'DELETE /api/ciphers/<id>',
    method: 'DELETE',
    auth: true,
    needs: ['cipherId'],
    path: (ctx) => `/api/ciphers/${ctx.captures.cipherId}`,
  },
  {
    name: 'DELETE /api/folders/<id>',
    method: 'DELETE',
    auth: true,
    needs: ['folderId'],
    path: (ctx) => `/api/folders/${ctx.captures.folderId}`,
  },
  {
    name: 'DELETE /api/accounts',
    method: 'DELETE',
    auth: true,
    path: () => '/api/accounts',
    json: (ctx) => ({ masterPasswordHash: ctx.account.keys.masterPasswordHash }),
  },
];

export type StepResult =
  { step: string; skipped: string } | { step: string; skipped?: undefined; result: HttpResult };

const ok = (result: StepResult | undefined) =>
  result?.skipped === undefined &&
  result !== undefined &&
  result.result.status < 300 &&
  result.result.status >= 200;

/**
 * Runs the whole script against one server with a fresh PBKDF2 account. If the
 * account was registered and the script didn't delete it (a step failed or a
 * request threw), it is deleted afterwards.
 */
export async function runScript(baseUrl: string, steps: Step[] = STEPS): Promise<StepResult[]> {
  const ctx: Context = {
    account: testAccount('contract', { kdf: KdfType.PBKDF2, kdfIterations: 600_000 }),
    deviceIdentifier: randomUUID(),
    captures: {},
  };
  const results: StepResult[] = [];
  const byName = (name: string) => results.find((result) => result.step === name);
  try {
    for (const step of steps) {
      const missing = (step.needs ?? []).filter((name) => !ctx.captures[name]);
      if (step.auth && !ctx.captures.accessToken) missing.push('accessToken');
      if (missing.length > 0) {
        results.push({ step: step.name, skipped: `no ${missing.join(', ')} from an earlier step` });
        continue;
      }
      const result = await request(baseUrl, step.path(ctx), {
        method: step.method,
        headers: { ...CLIENT_HEADERS, ...step.headers?.(ctx) },
        json: step.json?.(ctx),
        form: step.form?.(ctx),
        token: step.auth ? ctx.captures.accessToken : undefined,
      });
      if (result.status >= 200 && result.status < 300) step.capture?.(ctx, result.json);
      results.push({ step: step.name, result });
    }
  } finally {
    const registered = ok(byName('POST /identity/accounts/register/finish'));
    if (registered && !ok(byName('DELETE /api/accounts'))) await cleanUp(baseUrl, ctx.account);
  }
  return results;
}
