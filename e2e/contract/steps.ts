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
    name: 'POST /identity/accounts/prelogin (unknown email)',
    path: () => '/identity/accounts/prelogin',
    json: () => ({ email: `e2e-unknown-${randomBytes(6).toString('hex')}@example.com` }),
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
    name: 'POST /identity/accounts/prelogin',
    path: () => '/identity/accounts/prelogin',
    json: (ctx) => ({ email: ctx.account.email }),
  },
  {
    name: 'POST /identity/connect/token (wrong password)',
    path: () => '/identity/connect/token',
    form: (ctx) => ({
      ...passwordGrantForm(ctx.account, ctx.deviceIdentifier),
      password: randomBytes(32).toString('base64'),
    }),
  },
  {
    name: 'POST /identity/connect/token (password grant)',
    path: () => '/identity/connect/token',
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
    form: (ctx) => ({
      grant_type: 'refresh_token',
      client_id: 'web',
      refresh_token: ctx.captures.refreshToken!,
    }),
    capture: (ctx, json) => {
      ctx.captures.accessToken = field(json, 'access_token') ?? ctx.captures.accessToken;
    },
  },
  { name: 'GET /api/accounts/profile', auth: true, path: () => '/api/accounts/profile' },
  {
    name: 'GET /api/accounts/revision-date',
    auth: true,
    path: () => '/api/accounts/revision-date',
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
    json: (ctx) =>
      loginCipher(
        ctx.account,
        {
          name: 'Contract item',
          username: 'contract-user',
          password: 'contract password',
          uri: 'https://contract.example.net',
          notes: 'Contract notes',
        },
        ctx.captures.folderId,
      ),
    capture: (ctx, json) => {
      ctx.captures.cipherId = field(json, 'id');
    },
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
  { name: 'GET /api/sync', auth: true, path: () => '/api/sync' },
  {
    name: 'GET /api/sync?excludeDomains=true',
    auth: true,
    path: () => '/api/sync?excludeDomains=true',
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

/** Runs the whole script against one server with a fresh PBKDF2 account. */
export async function runScript(baseUrl: string, steps: Step[] = STEPS): Promise<StepResult[]> {
  const ctx: Context = {
    account: testAccount('contract', { kdf: KdfType.PBKDF2, kdfIterations: 600_000 }),
    deviceIdentifier: randomUUID(),
    captures: {},
  };
  const results: StepResult[] = [];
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
  return results;
}
