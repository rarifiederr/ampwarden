import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { GetPublicKeyCommand, SignCommand } from '@aws-sdk/client-kms';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_TOKEN_LIFETIME_SECONDS,
  AccessTokens,
  accessTokenIssuer,
  authenticate,
  InvalidTokenError,
  JwtSigner,
  JwtVerifier,
  kmsSigningKeyClient,
  MAX_TOKEN_LENGTH,
  PUBLIC_KEY_RETRY_AFTER_MS,
  type AccessTokenClaims,
} from '../src/crypto';
import type { User } from '../src/models/user';
import { FakeKms, makeUser, signRaw } from './tokens';

const NOW = new Date('2026-12-29T12:00:00.000Z');
const NOW_S = NOW.getTime() / 1000;
const ISSUER = 'https://vault.example.test|login';
const DEVICE = { identifier: '1b5e3a52-4a64-4c1b-8f1e-0e8c6a1d2f33' };

function setup(now: () => Date = () => NOW) {
  const kms = new FakeKms();
  const tokens = new AccessTokens({ keyId: kms.keyId, client: kms, issuer: ISSUER, now });
  return { kms, tokens };
}

const usersOf = (...users: User[]) => ({
  getById: async (id: string) => users.find((u) => u.id === id),
});

/** Matches an `InvalidTokenError` message, optionally with a reason. */
const invalid = (reason = '') => new RegExp(`^Invalid token: .*${reason}`);

const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');

function decodePart(token: string, index: number): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[index]!, 'base64url').toString('utf8'));
}

describe('FakeKms', () => {
  it('produces the signature an RS256 library would, from the digest alone', async () => {
    const kms = new FakeKms();
    const input = 'header.payload';
    const digest = createHash('sha256').update(input).digest();
    const signature = await kms.sign(kms.keyId, digest);
    const expected = createSign('sha256').update(input).sign(kms.privateKey);
    expect(Buffer.from(signature).equals(expected)).toBe(true);
  });
});

describe('JwtSigner and JwtVerifier', () => {
  it('round-trips a payload with an RS256 JWT header', async () => {
    const kms = new FakeKms();
    const token = await new JwtSigner(kms.keyId, kms).sign({ hello: 'world' });
    expect(decodePart(token, 0)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(await new JwtVerifier(kms.keyId, kms).verify(token)).toEqual({ hello: 'world' });
  });

  it('sends KMS only a 32-byte digest, never the token contents', async () => {
    const kms = new FakeKms();
    const digests: Uint8Array[] = [];
    const spy = {
      sign: async (keyId: string, digest: Uint8Array) => {
        digests.push(digest);
        return kms.sign(keyId, digest);
      },
      getPublicKey: kms.getPublicKey.bind(kms),
    };
    await new JwtSigner(kms.keyId, spy).sign({ email: 'alice@example.test' });
    expect(digests).toHaveLength(1);
    expect(digests[0]).toHaveLength(32);
  });

  it('fetches the public key once per verifier', async () => {
    const kms = new FakeKms();
    const token = await new JwtSigner(kms.keyId, kms).sign({ a: 1 });
    const verifier = new JwtVerifier(kms.keyId, kms);
    await Promise.all([verifier.verify(token), verifier.verify(token)]);
    await verifier.verify(token);
    expect(kms.publicKeyCalls).toBe(1);
  });

  it('retries a failed public key fetch after 5 seconds, failing fast until then', async () => {
    const kms = new FakeKms();
    const token = await new JwtSigner(kms.keyId, kms).sign({ a: 1 });
    let clock = 1000;
    const verifier = new JwtVerifier(kms.keyId, kms, () => clock);
    kms.failPublicKey = 1;
    await expect(verifier.verify(token)).rejects.toThrow('KMS unavailable');
    clock += PUBLIC_KEY_RETRY_AFTER_MS - 1;
    await expect(verifier.verify(token)).rejects.toThrow('KMS unavailable');
    expect(kms.publicKeyCalls).toBe(1);
    clock += 1;
    await expect(verifier.verify(token)).resolves.toEqual({ a: 1 });
    expect(kms.publicKeyCalls).toBe(2);
  });

  it.each([
    ['another key spec', (kms: FakeKms) => (kms.keySpec = 'ECC_NIST_P256'), 'RSA_2048'],
    ['no key spec', (kms: FakeKms) => (kms.keySpec = undefined), 'RSA_2048'],
    ['an encryption key', (kms: FakeKms) => (kms.keyUsage = 'ENCRYPT_DECRYPT'), 'SIGN_VERIFY'],
    ['no key usage', (kms: FakeKms) => (kms.keyUsage = undefined), 'SIGN_VERIFY'],
    [
      'only PSS',
      (kms: FakeKms) => (kms.signingAlgorithms = ['RSASSA_PSS_SHA_256']),
      'RSASSA_PKCS1_V1_5_SHA_256',
    ],
    [
      'no signing algorithms',
      (kms: FakeKms) => (kms.signingAlgorithms = undefined),
      'RSASSA_PKCS1_V1_5_SHA_256',
    ],
    [
      'an EC public key',
      (kms: FakeKms) =>
        (kms.publicKeyDer = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
          format: 'der',
          type: 'spki',
        })),
      'not an RSA key',
    ],
  ])('refuses %s', async (_name, change, message) => {
    const kms = new FakeKms();
    const token = await new JwtSigner(kms.keyId, kms).sign({ a: 1 });
    change(kms);
    await expect(new JwtVerifier(kms.keyId, kms).verify(token)).rejects.toThrow(message);
  });

  it('accepts a header without typ', async () => {
    const kms = new FakeKms();
    const token = signRaw(kms, { alg: 'RS256' }, { a: 1 });
    await expect(new JwtVerifier(kms.keyId, kms).verify(token)).resolves.toEqual({ a: 1 });
  });

  it('rejects a signature segment that decodes to the same bytes but is not canonical', async () => {
    const kms = new FakeKms();
    const token = await new JwtSigner(kms.keyId, kms).sign({ a: 1 });
    const [header, payload, signature] = token.split('.') as [string, string, string];
    // 256 bytes encode to 342 characters; the last one carries 2 data bits and 4 zero bits.
    // Setting the low bits gives a character that decodes to the same signature.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(signature.at(-1)!);
    const twin = `${signature.slice(0, -1)}${alphabet[last | 1]}`;
    expect(Buffer.from(twin, 'base64url').equals(Buffer.from(signature, 'base64url'))).toBe(true);
    await expect(
      new JwtVerifier(kms.keyId, kms).verify(`${header}.${payload}.${twin}`),
    ).rejects.toThrow(invalid('canonical'));
    await expect(
      new JwtVerifier(kms.keyId, kms).verify(`${header}.${payload}.${signature}AAA`),
    ).rejects.toThrow(invalid('signature is not base64url'));
  });

  it('rejects a token signed by another key', async () => {
    const kms = new FakeKms();
    const other = new FakeKms(kms.keyId, { newKey: true });
    const token = await new JwtSigner(kms.keyId, other).sign({ a: 1 });
    await expect(new JwtVerifier(kms.keyId, kms).verify(token)).rejects.toThrow(
      invalid('bad signature'),
    );
    await expect(new JwtVerifier(kms.keyId, kms).verify(token)).rejects.toBeInstanceOf(
      InvalidTokenError,
    );
  });

  it.each([
    ['alg none', { alg: 'none', typ: 'JWT' }, 'unsupported algorithm'],
    ['HS256', { alg: 'HS256', typ: 'JWT' }, 'unsupported algorithm'],
    ['RS512', { alg: 'RS512', typ: 'JWT' }, 'unsupported algorithm'],
    ['lowercase alg', { alg: 'rs256' }, 'unsupported algorithm'],
    ['another typ', { alg: 'RS256', typ: 'at+jwt' }, 'unsupported type'],
    ['crit', { alg: 'RS256', crit: ['exp'] }, 'critical'],
  ])('rejects a header with %s, even when correctly signed', async (_name, header, reason) => {
    const kms = new FakeKms();
    const token = signRaw(kms, header, { a: 1 });
    await expect(new JwtVerifier(kms.keyId, kms).verify(token)).rejects.toThrow(invalid(reason));
  });

  it('rejects an unsigned token (alg none, empty signature)', async () => {
    const kms = new FakeKms();
    const token = `${enc({ alg: 'none' })}.${enc({ a: 1 })}.`;
    await expect(new JwtVerifier(kms.keyId, kms).verify(token)).rejects.toThrow(
      invalid('unsupported algorithm'),
    );
  });

  it('rejects an HS256 token keyed with the public key', async () => {
    const kms = new FakeKms();
    const { createHmac } = await import('node:crypto');
    const input = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ a: 1 })}`;
    const pem = kms.publicKey.export({ format: 'pem', type: 'spki' });
    const mac = createHmac('sha256', pem).update(input).digest('base64url');
    await expect(new JwtVerifier(kms.keyId, kms).verify(`${input}.${mac}`)).rejects.toThrow(
      invalid('unsupported algorithm'),
    );
  });

  it.each([
    ['two parts', 'a.b'],
    ['four parts', 'a.b.c.d'],
    ['empty', ''],
    ['non-base64url header', '!!!.e30.AA'],
    ['padded segment', 'eyJhbGciOiJSUzI1NiJ9=.e30.AA'],
    ['header not JSON', `${Buffer.from('nope').toString('base64url')}.e30.AA`],
    ['header an array', `${Buffer.from('[]').toString('base64url')}.e30.AA`],
  ])('rejects a malformed token: %s', async (_name, token) => {
    const kms = new FakeKms();
    await expect(new JwtVerifier(kms.keyId, kms).verify(token)).rejects.toThrow(invalid());
  });

  it('rejects an over-long token before verifying it', async () => {
    const kms = new FakeKms();
    await expect(
      new JwtVerifier(kms.keyId, kms).verify('a'.repeat(MAX_TOKEN_LENGTH + 1)),
    ).rejects.toThrow(invalid('too long'));
    expect(kms.publicKeyCalls).toBe(0);
  });

  it('rejects a payload that is not a JSON object, even when signed', async () => {
    const kms = new FakeKms();
    const token = signRaw(kms, { alg: 'RS256', typ: 'JWT' }, '"just a string"');
    await expect(new JwtVerifier(kms.keyId, kms).verify(token)).rejects.toThrow(
      invalid('JSON object'),
    );
  });
});

describe('AccessTokens', () => {
  it('issues the claims clients read, valid for one hour', async () => {
    const { tokens } = setup();
    const user = makeUser();
    const { token, expiresIn, claims } = await tokens.issue(user, DEVICE);
    expect(expiresIn).toBe(3600);
    const expected: AccessTokenClaims = {
      nbf: NOW_S,
      exp: NOW_S + ACCESS_TOKEN_LIFETIME_SECONDS,
      iss: ISSUER,
      sub: user.id,
      email: 'alice@example.test',
      email_verified: true,
      name: 'Alice',
      premium: true,
      sstamp: 'stamp-1',
      device: DEVICE.identifier,
      scope: ['api', 'offline_access'],
      amr: ['Application'],
      orgowner: [],
      orgadmin: [],
      orguser: [],
      orgmanager: [],
    };
    expect(claims).toEqual(expected);
    expect(decodePart(token, 1)).toEqual(expected);
    expect(await tokens.verify(token)).toEqual(expected);
  });

  it('reports an unverified email and a missing name', async () => {
    const { tokens } = setup();
    const user = makeUser({ emailVerifiedAt: undefined, name: undefined });
    const { claims } = await tokens.issue(user, DEVICE);
    expect(claims.email_verified).toBe(false);
    expect(claims.name).toBe('');
  });

  it('accepts a token up to 30 seconds past expiry and rejects it after', async () => {
    let now = NOW;
    const { tokens } = setup(() => now);
    const { token } = await tokens.issue(makeUser(), DEVICE);
    now = new Date(NOW.getTime() + (3600 + 29) * 1000);
    await expect(tokens.verify(token)).resolves.toBeDefined();
    now = new Date(NOW.getTime() + (3600 + 30) * 1000);
    await expect(tokens.verify(token)).rejects.toThrow(invalid('expired'));
  });

  it('rejects a token used more than 30 seconds before nbf', async () => {
    let now = NOW;
    const { tokens } = setup(() => now);
    const { token } = await tokens.issue(makeUser(), DEVICE);
    now = new Date(NOW.getTime() - 31 * 1000);
    await expect(tokens.verify(token)).rejects.toThrow(invalid('not yet valid'));
    now = new Date(NOW.getTime() - 29 * 1000);
    await expect(tokens.verify(token)).resolves.toBeDefined();
  });

  it('rejects a token from another issuer', async () => {
    const { kms, tokens } = setup();
    const { token } = await tokens.issue(makeUser(), DEVICE);
    const other = new AccessTokens({
      keyId: kms.keyId,
      client: kms,
      issuer: 'https://other.example.test|login',
      now: () => NOW,
    });
    await expect(other.verify(token)).rejects.toThrow(invalid('wrong issuer'));
  });

  it('rejects a tampered payload', async () => {
    const { tokens } = setup();
    const { token } = await tokens.issue(makeUser(), DEVICE);
    const [header, payload, signature] = token.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    for (const change of [{ sub: 'someone-else' }, { exp: NOW_S + 10 * 3600 }, { sstamp: 'x' }]) {
      const forged = Buffer.from(JSON.stringify({ ...claims, ...change })).toString('base64url');
      await expect(tokens.verify(`${header}.${forged}.${signature}`)).rejects.toThrow(
        invalid('bad signature'),
      );
    }
  });

  it('rejects a tampered signature', async () => {
    const { tokens } = setup();
    const { token } = await tokens.issue(makeUser(), DEVICE);
    const signature = Buffer.from(token.split('.')[2]!, 'base64url');
    signature[10]! ^= 1;
    const forged = `${token.split('.').slice(0, 2).join('.')}.${signature.toString('base64url')}`;
    await expect(tokens.verify(forged)).rejects.toThrow(invalid('bad signature'));
  });

  it.each([
    ['sub missing', { sub: undefined }],
    ['sub a number', { sub: 1 }],
    ['sstamp missing', { sstamp: undefined }],
    ['device empty', { device: '' }],
    ['sub empty', { sub: '' }],
    ['sstamp empty', { sstamp: '' }],
    ['nbf a string', { nbf: String(NOW_S) }],
    ['email a number', { email: 1 }],
    ['email_verified a string', { email_verified: 'true' }],
    ['scope without api', { scope: ['offline_access'] }],
    ['scope a string', { scope: 'api' }],
    ['exp a string', { exp: String(NOW_S + 3600) }],
    ['premium a string', { premium: 'true' }],
    ['orgowner missing', { orgowner: undefined }],
  ])('rejects a correctly signed token with %s', async (_name, change) => {
    const { kms, tokens } = setup();
    const claims = tokens.claims(makeUser(), DEVICE);
    const token = signRaw(kms, { alg: 'RS256', typ: 'JWT' }, { ...claims, ...change });
    await expect(tokens.verify(token)).rejects.toThrow(invalid());
  });

  it('builds the issuer from the vault origin, or a constant without one', () => {
    expect(accessTokenIssuer('https://vault.example.test')).toBe(
      'https://vault.example.test|login',
    );
    expect(accessTokenIssuer(undefined)).toBe('ampwarden|login');
    expect(accessTokenIssuer('')).toBe('ampwarden|login');
  });
});

describe('authenticate', () => {
  it('returns the claims and the current user', async () => {
    const { tokens } = setup();
    const user = makeUser();
    const { token } = await tokens.issue(user, DEVICE);
    const result = await authenticate(token, tokens, usersOf(user));
    expect(result.user).toEqual(user);
    expect(result.claims.sub).toBe(user.id);
  });

  it('rejects a token whose security stamp has changed', async () => {
    const { tokens } = setup();
    const user = makeUser();
    const { token } = await tokens.issue(user, DEVICE);
    const changed = { ...user, securityStamp: 'stamp-2' };
    await expect(authenticate(token, tokens, usersOf(changed))).rejects.toThrow(
      invalid('security stamp'),
    );
  });

  it('rejects a token for a deleted or disabled user', async () => {
    const { tokens } = setup();
    const user = makeUser();
    const { token } = await tokens.issue(user, DEVICE);
    await expect(authenticate(token, tokens, usersOf())).rejects.toThrow(invalid('unknown user'));
    await expect(authenticate(token, tokens, usersOf({ ...user, enabled: false }))).rejects.toThrow(
      invalid('disabled'),
    );
  });

  it('does not read the user when the signature is bad', async () => {
    const { tokens } = setup();
    const otherKms = new FakeKms(undefined, { newKey: true });
    const otherTokens = new AccessTokens({
      keyId: otherKms.keyId,
      client: otherKms,
      issuer: ISSUER,
      now: () => NOW,
    });
    const { token } = await otherTokens.issue(makeUser(), DEVICE);
    let reads = 0;
    const users = {
      getById: async () => {
        reads++;
        return makeUser();
      },
    };
    await expect(authenticate(token, tokens, users)).rejects.toThrow(invalid());
    expect(reads).toBe(0);
  });
});

describe('kmsSigningKeyClient', () => {
  it('signs a digest with RSASSA_PKCS1_V1_5_SHA_256 and reads the public key', async () => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const der = publicKey.export({ format: 'der', type: 'spki' });
    const sent: unknown[] = [];
    const kms = {
      send: async (command: unknown) => {
        sent.push(command);
        if (command instanceof SignCommand) return { Signature: new Uint8Array([1, 2, 3]) };
        if (command instanceof GetPublicKeyCommand) {
          return {
            PublicKey: new Uint8Array(der),
            KeySpec: 'RSA_2048',
            KeyUsage: 'SIGN_VERIFY',
            SigningAlgorithms: ['RSASSA_PKCS1_V1_5_SHA_256'],
          };
        }
        throw new Error('unexpected command');
      },
    };
    const client = kmsSigningKeyClient(kms as never);
    const digest = new Uint8Array(32).fill(7);
    expect(await client.sign('key-arn', digest)).toEqual(new Uint8Array([1, 2, 3]));
    expect((sent[0] as SignCommand).input).toEqual({
      KeyId: 'key-arn',
      Message: digest,
      MessageType: 'DIGEST',
      SigningAlgorithm: 'RSASSA_PKCS1_V1_5_SHA_256',
    });
    const info = await client.getPublicKey('key-arn');
    expect((sent[1] as GetPublicKeyCommand).input).toEqual({ KeyId: 'key-arn' });
    expect(Buffer.from(info.der).equals(der)).toBe(true);
    expect(info.keySpec).toBe('RSA_2048');
  });

  it('fails when KMS returns no signature or key', async () => {
    const client = kmsSigningKeyClient({ send: async () => ({}) } as never);
    await expect(client.sign('k', new Uint8Array(32))).rejects.toThrow('no signature');
    await expect(client.getPublicKey('k')).rejects.toThrow('no key');
  });
});
