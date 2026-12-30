import {
  constants,
  createHash,
  generateKeyPairSync,
  privateEncrypt,
  type KeyObject,
} from 'node:crypto';
import type { SigningKeyClient } from '../src/crypto/jwt';
import type { User } from '../src/models/user';

/**
 * A `SigningKeyClient` that behaves like KMS for an RSA_2048 key, with a local key pair. Like
 * KMS with `MessageType: 'DIGEST'`, `sign` receives the SHA-256 digest and signs it with
 * PKCS#1 v1.5, so the signatures are what KMS would produce.
 */
export class FakeKms implements SigningKeyClient {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  signCalls = 0;
  publicKeyCalls = 0;
  /** Makes the next `getPublicKey` calls fail, to test that failures aren't cached. */
  failPublicKey = 0;
  keySpec: string | undefined = 'RSA_2048';
  keyUsage: string | undefined = 'SIGN_VERIFY';
  signingAlgorithms: string[] | undefined = ['RSASSA_PKCS1_V1_5_SHA_256', 'RSASSA_PSS_SHA_256'];
  /** Overrides the public key returned, for tests with a non-RSA key. */
  publicKeyDer?: Uint8Array;

  /**
   * Uses one RSA key pair shared by every instance (generating one per test is slow), unless
   * `newKey` asks for a key of its own.
   */
  constructor(
    readonly keyId = 'arn:aws:kms:us-west-2:111122223333:key/test',
    { newKey = false } = {},
  ) {
    const pair = newKey ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : sharedPair();
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
  }

  async sign(keyId: string, digest: Uint8Array): Promise<Uint8Array> {
    if (keyId !== this.keyId) throw new Error(`unknown key ${keyId}`);
    if (digest.length !== 32) throw new Error('digest must be 32 bytes');
    this.signCalls++;
    // A DigestInfo-wrapped PKCS#1 v1.5 signature over a precomputed SHA-256 digest.
    return signDigest(this.privateKey, digest);
  }

  async getPublicKey(keyId: string) {
    if (keyId !== this.keyId) throw new Error(`unknown key ${keyId}`);
    this.publicKeyCalls++;
    if (this.failPublicKey > 0) {
      this.failPublicKey--;
      throw new Error('KMS unavailable');
    }
    return {
      der: this.publicKeyDer ?? this.publicKey.export({ format: 'der', type: 'spki' }),
      keySpec: this.keySpec,
      keyUsage: this.keyUsage,
      signingAlgorithms: this.signingAlgorithms,
    };
  }
}

let shared: { privateKey: KeyObject; publicKey: KeyObject } | undefined;
function sharedPair() {
  shared ??= generateKeyPairSync('rsa', { modulusLength: 2048 });
  return shared;
}

/** ASN.1 DigestInfo prefix for SHA-256 (RFC 8017 section 9.2, note 1). */
const SHA256_DIGEST_INFO = Buffer.from('3031300d060960864801650304020105000420', 'hex');

function signDigest(key: KeyObject, digest: Uint8Array): Uint8Array {
  // RSASSA-PKCS1-v1_5 (RFC 8017 section 8.2.1) is the private-key operation on EMSA-PKCS1-v1_5
  // padding of DigestInfo || digest, which is what `privateEncrypt` with PKCS#1 padding does.
  return privateEncrypt(
    { key, padding: constants.RSA_PKCS1_PADDING },
    Buffer.concat([SHA256_DIGEST_INFO, digest]),
  );
}

const enc = (v: object | string) =>
  Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** Signs an arbitrary header and payload with the fake key, for tampering tests. */
export function signRaw(kms: FakeKms, header: object | string, payload: object | string): string {
  const input = `${enc(header)}.${enc(payload)}`;
  const digest = createHash('sha256').update(input).digest();
  return `${input}.${Buffer.from(signDigest(kms.privateKey, digest)).toString('base64url')}`;
}

export function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: '6f1c7d1e-8f43-4c0e-9d0a-3c1f0b9e2a11',
    email: 'alice@example.test',
    name: 'Alice',
    emailVerifiedAt: '2026-12-01T00:00:00.000Z',
    enabled: true,
    passwordHash: 'aGFzaA==',
    passwordSalt: 'c2FsdA==',
    passwordIterations: 600000,
    kdf: { type: 0, iterations: 600000 },
    key: '2.key|iv|mac',
    securityStamp: 'stamp-1',
    revisionDate: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}
