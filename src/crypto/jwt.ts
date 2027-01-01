import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { GetPublicKeyCommand, KMSClient, SignCommand } from '@aws-sdk/client-kms';

/**
 * RS256 JWTs signed by an asymmetric KMS key (#9, docs/ARCHITECTURE.md "Identity and tokens").
 * The private key never leaves KMS: signing sends a SHA-256 digest to `kms:Sign`, and
 * verification uses the public key from `kms:GetPublicKey`, fetched once per Lambda container.
 */

/** The KMS signing algorithm that produces JWT `RS256` signatures. */
export const KMS_SIGNING_ALGORITHM = 'RSASSA_PKCS1_V1_5_SHA_256';
/** The key spec the signing key must have. */
export const KMS_KEY_SPEC = 'RSA_2048';

/** The only header Ampwarden signs and the only algorithm it accepts. */
const HEADER = { alg: 'RS256', typ: 'JWT' } as const;
const ENCODED_HEADER = base64url(JSON.stringify(HEADER));

/**
 * After a failed public key fetch, requests fail for this long without calling KMS again, so an
 * outage or throttling doesn't turn every request (even one with a garbage token) into a KMS call.
 */
export const PUBLIC_KEY_RETRY_AFTER_MS = 5000;

/** Longest token `verify` will look at; real access tokens are well under 2 KB. */
export const MAX_TOKEN_LENGTH = 8192;

/** A token that is malformed, has a bad signature, or fails a claim check. */
export class InvalidTokenError extends Error {
  constructor(reason: string) {
    super(`Invalid token: ${reason}`);
    this.name = 'InvalidTokenError';
  }
}

/** The public half of a signing key, as `kms:GetPublicKey` describes it. */
export interface PublicKeyInfo {
  /** DER-encoded SubjectPublicKeyInfo. */
  der: Uint8Array;
  keySpec?: string;
  keyUsage?: string;
  signingAlgorithms?: string[];
}

/** The two KMS operations tokens need; replaced in tests by a local key pair. */
export interface SigningKeyClient {
  /** Signs a SHA-256 digest with `RSASSA_PKCS1_V1_5_SHA_256`. */
  sign(keyId: string, digest: Uint8Array): Promise<Uint8Array>;
  getPublicKey(keyId: string): Promise<PublicKeyInfo>;
}

/** A `SigningKeyClient` backed by AWS KMS. */
export function kmsSigningKeyClient(kms: Pick<KMSClient, 'send'> = new KMSClient({})) {
  return {
    async sign(keyId, digest) {
      const { Signature } = await kms.send(
        new SignCommand({
          KeyId: keyId,
          Message: digest,
          MessageType: 'DIGEST',
          SigningAlgorithm: KMS_SIGNING_ALGORITHM,
        }),
      );
      if (!Signature) throw new Error('KMS Sign returned no signature.');
      return Signature;
    },
    async getPublicKey(keyId) {
      const out = await kms.send(new GetPublicKeyCommand({ KeyId: keyId }));
      if (!out.PublicKey) throw new Error('KMS GetPublicKey returned no key.');
      return {
        der: out.PublicKey,
        keySpec: out.KeySpec,
        keyUsage: out.KeyUsage,
        signingAlgorithms: out.SigningAlgorithms,
      };
    },
  } satisfies SigningKeyClient;
}

export function base64url(data: string | Uint8Array): string {
  return Buffer.from(data).toString('base64url');
}

const BASE64URL = /^[A-Za-z0-9_-]*$/;

function decodeSegment(segment: string, what: string): Buffer {
  // Node's decoder skips characters outside the alphabet, so check them first: a token must
  // have exactly one encoding.
  if (!BASE64URL.test(segment) || segment.length % 4 === 1) {
    throw new InvalidTokenError(`${what} is not base64url`);
  }
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) {
    throw new InvalidTokenError(`${what} is not canonical base64url`);
  }
  return bytes;
}

function parseObject(bytes: Buffer, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new InvalidTokenError(`${what} is not JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidTokenError(`${what} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

/**
 * Signs JWTs with a KMS key. Only the identity Lambda's role may call `kms:Sign` on it.
 *
 * Any other JWT type signed with this key later (invites, emergency access, email verification,
 * as in Vaultwarden) must use its own `iss`, never carry the `api` scope, and be verified against
 * its own `iss`, so it can never pass as an access token.
 */
export class JwtSigner {
  constructor(
    private readonly keyId: string,
    private readonly client: SigningKeyClient,
  ) {}

  async sign(payload: object): Promise<string> {
    const signingInput = `${ENCODED_HEADER}.${base64url(JSON.stringify(payload))}`;
    const digest = createHash('sha256').update(signingInput, 'ascii').digest();
    const signature = await this.client.sign(this.keyId, digest);
    return `${signingInput}.${base64url(signature)}`;
  }
}

/**
 * Verifies RS256 signatures against the KMS key's public key. The key is fetched on first use
 * and kept for the life of the instance (create one per Lambda container, at module scope); a
 * failed fetch is not cached, so the next request tries again.
 */
export class JwtVerifier {
  private publicKey?: Promise<KeyObject>;
  /** When the last fetch failed; for `RETRY_AFTER_MS` requests fail fast instead of calling KMS. */
  private failedAt?: number;
  private failure?: unknown;

  constructor(
    private readonly keyId: string,
    private readonly client: SigningKeyClient,
    /** Monotonic clock in milliseconds, replaced in tests. */
    private readonly now: () => number = () => performance.now(),
  ) {}

  private key(): Promise<KeyObject> {
    if (
      !this.publicKey &&
      this.failedAt !== undefined &&
      this.now() - this.failedAt < PUBLIC_KEY_RETRY_AFTER_MS
    ) {
      return Promise.reject(this.failure);
    }
    this.publicKey ??= this.fetchKey().catch((error: unknown) => {
      this.publicKey = undefined;
      this.failedAt = this.now();
      this.failure = error;
      throw error;
    });
    return this.publicKey;
  }

  private async fetchKey(): Promise<KeyObject> {
    const info = await this.client.getPublicKey(this.keyId);
    // A key with the wrong spec would still verify something; refuse it outright.
    if (info.keySpec !== KMS_KEY_SPEC) {
      throw new Error(`Token signing key has spec ${info.keySpec}, expected ${KMS_KEY_SPEC}.`);
    }
    if (info.keyUsage !== 'SIGN_VERIFY') {
      throw new Error('Token signing key is not a SIGN_VERIFY key.');
    }
    if (!info.signingAlgorithms?.includes(KMS_SIGNING_ALGORITHM)) {
      throw new Error(`Token signing key does not support ${KMS_SIGNING_ALGORITHM}.`);
    }
    const key = createPublicKey({ key: Buffer.from(info.der), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'rsa') {
      throw new Error('Token signing key is not an RSA key.');
    }
    return key;
  }

  /**
   * Checks the token's form, header and signature and returns its payload. Claims are not
   * checked here; see `AccessTokens.verify`.
   * @throws InvalidTokenError if the token is malformed or the signature doesn't match.
   */
  async verify(token: string): Promise<Record<string, unknown>> {
    if (token.length > MAX_TOKEN_LENGTH) throw new InvalidTokenError('too long');
    const parts = token.split('.');
    if (parts.length !== 3) throw new InvalidTokenError('not a compact JWS');
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];

    const header = parseObject(decodeSegment(encodedHeader, 'header'), 'header');
    // Accept exactly RS256: never `none`, never HS256 keyed with the public key.
    if (header.alg !== HEADER.alg) throw new InvalidTokenError('unsupported algorithm');
    if (header.typ !== undefined && header.typ !== HEADER.typ) {
      throw new InvalidTokenError('unsupported type');
    }
    if (header.crit !== undefined) throw new InvalidTokenError('unsupported critical header');

    const signature = decodeSegment(encodedSignature, 'signature');
    const payloadBytes = decodeSegment(encodedPayload, 'payload');
    const key = await this.key();
    const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii');
    if (!verify('sha256', signingInput, key, signature)) {
      throw new InvalidTokenError('bad signature');
    }
    return parseObject(payloadBytes, 'payload');
  }
}
