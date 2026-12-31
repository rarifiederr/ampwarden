// A small Bitwarden API client for the compatibility harness (#10). It speaks
// HTTP the way the web vault does, so fixtures can be created on any server
// (Vaultwarden, an Ampwarden sandbox or staging) without a GUI client.
//
// Response bodies hold key material and encrypted vault data, so errors from
// this module name the request and status only, never the body.
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { type Kdf, KdfType, encrypt, makeAccountKeys, type AccountKeys } from './crypto';

/** Identifies the harness as a web vault client. */
export const CLIENT_HEADERS = {
  'Bitwarden-Client-Name': 'web',
  'Bitwarden-Client-Version': '2026.11.0',
  'Device-Type': '9',
} as const;

export interface HttpResult {
  status: number;
  contentType: string;
  /** Parsed JSON, or undefined when the body is empty or not JSON. */
  json: unknown;
  /** The Content-Length header: the size on the wire, compressed if the server compressed it. */
  contentLength: number | undefined;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string>;
  token?: string;
}

/** Joins a server base URL (with or without a trailing slash) and a path. */
export function joinUrl(base: string, path: string): string {
  let end = base.length;
  while (end > 0 && base[end - 1] === '/') end--;
  return `${base.slice(0, end)}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function request(
  baseUrl: string,
  path: string,
  options: RequestOptions = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...CLIENT_HEADERS, ...options.headers };
  let body: string | undefined;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  } else if (options.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8';
    body = new URLSearchParams(options.form).toString();
  }
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  const response = await fetch(joinUrl(baseUrl, path), {
    method: options.method ?? (body === undefined ? 'GET' : 'POST'),
    headers,
    body,
  });
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let json: unknown;
  if (text && /json/i.test(contentType)) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  const length = response.headers.get('content-length');
  return {
    status: response.status,
    contentType,
    json,
    contentLength: length === null ? undefined : Number(length),
  };
}

export class HttpError extends Error {
  constructor(
    readonly what: string,
    readonly status: number,
  ) {
    super(`${what} failed with HTTP ${status}`);
  }
}

const expectOk = (what: string, result: HttpResult): HttpResult => {
  if (result.status < 200 || result.status > 299) throw new HttpError(what, result.status);
  return result;
};

/** A test account: its credentials, KDF settings and client-side keys. */
export interface TestAccount {
  email: string;
  password: string;
  kdf: Kdf;
  keys: AccountKeys;
}

export const kdfBody = (kdf: Kdf) =>
  kdf.kdf === KdfType.Argon2id
    ? {
        kdf: kdf.kdf,
        kdfIterations: kdf.kdfIterations,
        kdfMemory: kdf.kdfMemory,
        kdfParallelism: kdf.kdfParallelism,
      }
    : { kdf: kdf.kdf, kdfIterations: kdf.kdfIterations, kdfMemory: null, kdfParallelism: null };

/** Builds a fresh account's keys without contacting a server. */
export function newAccount(email: string, password: string, kdf: Kdf): TestAccount {
  return { email, password, kdf, keys: makeAccountKeys(password, email, kdf) };
}

/**
 * Asks for a registration token. Servers that don't verify email by mail
 * (Vaultwarden with mail off) return the token in the response; a server that
 * mails it can't be registered against without reading that mailbox.
 */
export async function sendVerificationEmail(
  baseUrl: string,
  account: TestAccount,
): Promise<HttpResult> {
  return request(baseUrl, '/identity/accounts/register/send-verification-email', {
    headers: { Accept: 'application/json' },
    json: { email: account.email, name: 'Ampwarden E2E', receiveMarketingEmails: false },
  });
}

export const registerFinishBody = (account: TestAccount, emailVerificationToken: string) => ({
  email: account.email,
  emailVerificationToken,
  masterPasswordHash: account.keys.masterPasswordHash,
  masterPasswordHint: null,
  userSymmetricKey: account.keys.protectedUserKey,
  userAsymmetricKeys: {
    publicKey: account.keys.publicKey,
    encryptedPrivateKey: account.keys.encryptedPrivateKey,
  },
  ...kdfBody(account.kdf),
});

export async function register(baseUrl: string, account: TestAccount): Promise<void> {
  const verification = expectOk(
    'send-verification-email',
    await sendVerificationEmail(baseUrl, account),
  );
  if (typeof verification.json !== 'string') {
    throw new Error(
      'The server mailed the registration token instead of returning it. Run the harness ' +
        'against a server with registration email verification off (see docs/testing.md).',
    );
  }
  expectOk(
    'register/finish',
    await request(baseUrl, '/identity/accounts/register/finish', {
      json: registerFinishBody(account, verification.json),
    }),
  );
}

export interface Session {
  accessToken: string;
  refreshToken: string;
  deviceIdentifier: string;
}

export const passwordGrantForm = (account: TestAccount, deviceIdentifier: string) => ({
  grant_type: 'password',
  username: account.email,
  password: account.keys.masterPasswordHash,
  scope: 'api offline_access',
  client_id: 'web',
  deviceType: CLIENT_HEADERS['Device-Type'],
  deviceIdentifier,
  deviceName: 'chrome',
});

export async function login(baseUrl: string, account: TestAccount): Promise<Session> {
  const deviceIdentifier = randomUUID();
  const result = expectOk(
    'password grant',
    await request(baseUrl, '/identity/connect/token', {
      headers: { Accept: 'application/json' },
      form: passwordGrantForm(account, deviceIdentifier),
    }),
  );
  const body = result.json as { access_token?: unknown; refresh_token?: unknown } | undefined;
  if (typeof body?.access_token !== 'string' || typeof body.refresh_token !== 'string') {
    throw new Error('password grant returned no tokens');
  }
  return { accessToken: body.access_token, refreshToken: body.refresh_token, deviceIdentifier };
}

/** Deletes the account; used to clean up after a run. */
export async function deleteAccount(
  baseUrl: string,
  account: TestAccount,
  session: Session,
): Promise<HttpResult> {
  return request(baseUrl, '/api/accounts', {
    method: 'DELETE',
    token: session.accessToken,
    json: { masterPasswordHash: account.keys.masterPasswordHash },
  });
}

/** A login item encrypted with the account's user key, as clients send it. */
export function loginCipher(
  account: TestAccount,
  item: { name: string; username: string; password: string; uri: string; notes?: string },
  folderId: string | null = null,
) {
  const key = account.keys.userKey;
  return {
    type: 1,
    folderId,
    organizationId: null,
    name: encrypt(item.name, key),
    notes: item.notes === undefined ? null : encrypt(item.notes, key),
    favorite: false,
    reprompt: 0,
    login: {
      username: encrypt(item.username, key),
      password: encrypt(item.password, key),
      uris: [{ uri: encrypt(item.uri, key), match: null }],
      totp: null,
    },
    fields: [],
    lastKnownRevisionDate: null,
  };
}

/**
 * Logs the account in and deletes it. Cleanup is best effort, but a failure is
 * reported with the address (a random example.com one, not a secret) so leftover
 * accounts on a shared server can be found. Returns whether the account is gone.
 */
export async function cleanUp(baseUrl: string, account: TestAccount): Promise<boolean> {
  let reason: string;
  try {
    const result = await deleteAccount(baseUrl, account, await login(baseUrl, account));
    if (result.status >= 200 && result.status < 300) return true;
    reason = `HTTP ${result.status}`;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  await warn(
    `could not delete test account ${account.email} on ${new URL(baseUrl).host}: ${reason}`,
  );
  return false;
}

/** Writes a warning to stderr and, in GitHub Actions, the job summary. */
export async function warn(message: string): Promise<void> {
  process.stderr.write(`warning: ${message}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) await appendFile(summary, `- warning: ${message}\n`);
}
