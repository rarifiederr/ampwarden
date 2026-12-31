// Client-side Bitwarden crypto, just enough to create test accounts and vault
// items over HTTP the way an official client would (#10). The `bw` CLI has no
// register command, so the harness registers accounts itself; the CLI then logs
// in and decrypts what was stored here, which checks this code end to end.
//
// Written from the key derivation and EncString formats the Bitwarden clients
// document (master key, master password hash, HKDF-stretched key, type 2
// AES-256-CBC + HMAC-SHA256 EncStrings). Nothing here is copied from the
// Bitwarden server.
import {
  argon2Sync,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  generateKeyPairSync,
  pbkdf2Sync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const KdfType = { PBKDF2: 0, Argon2id: 1 } as const;

export type Kdf =
  | { kdf: typeof KdfType.PBKDF2; kdfIterations: number }
  | {
      kdf: typeof KdfType.Argon2id;
      kdfIterations: number;
      /** MiB, as clients send it. */
      kdfMemory: number;
      kdfParallelism: number;
    };

/** A 64-byte symmetric key split the way Bitwarden uses it. */
export interface SymmetricKey {
  encKey: Buffer;
  macKey: Buffer;
}

/** Clients trim and lower-case the email before using it as a salt. */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export function deriveMasterKey(password: string, email: string, kdf: Kdf): Buffer {
  const salt = normalizeEmail(email);
  if (kdf.kdf === KdfType.PBKDF2) {
    return pbkdf2Sync(password, salt, kdf.kdfIterations, 32, 'sha256');
  }
  return argon2Sync('argon2id', {
    message: Buffer.from(password, 'utf8'),
    nonce: createHash('sha256').update(salt).digest(),
    passes: kdf.kdfIterations,
    memory: kdf.kdfMemory * 1024,
    parallelism: kdf.kdfParallelism,
    tagLength: 32,
  });
}

/** The value clients send as `masterPasswordHash` (and as `password` when logging in). */
export const masterPasswordHash = (masterKey: Buffer, password: string): string =>
  pbkdf2Sync(masterKey, password, 1, 32, 'sha256').toString('base64');

/** HKDF-Expand (RFC 5869) for one 32-byte block: clients skip the extract step. */
function hkdfExpand32(prk: Buffer, info: string): Buffer {
  return createHmac('sha256', prk)
    .update(Buffer.concat([Buffer.from(info, 'utf8'), Buffer.from([1])]))
    .digest();
}

/** The key that wraps the user key: the master key stretched to 64 bytes. */
export const stretchMasterKey = (masterKey: Buffer): SymmetricKey => ({
  encKey: hkdfExpand32(masterKey, 'enc'),
  macKey: hkdfExpand32(masterKey, 'mac'),
});

export const splitKey = (key: Buffer): SymmetricKey => {
  if (key.length !== 64) throw new Error(`expected a 64-byte key, got ${key.length}`);
  return { encKey: key.subarray(0, 32), macKey: key.subarray(32) };
};

/**
 * Encrypts to a type 2 EncString: `2.<iv>|<ciphertext>|<mac>`, all base64.
 * AES-CBC is what the Bitwarden format specifies, and it is authenticated here:
 * an HMAC-SHA256 over IV and ciphertext (encrypt-then-MAC) that `decrypt` checks
 * before decrypting. A different mode would produce data no client can read.
 */
export function encrypt(data: Buffer | string, key: SymmetricKey): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key.encKey, iv); // NOSONAR: format-mandated CBC, MAC'd below
  const ct = Buffer.concat([cipher.update(data), cipher.final()]);
  const mac = createHmac('sha256', key.macKey).update(iv).update(ct).digest();
  return `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`;
}

/** Decrypts a type 2 EncString after checking its MAC. */
export function decrypt(encString: string, key: SymmetricKey): Buffer {
  const match = /^2\.([^|]+)\|([^|]+)\|([^|]+)$/.exec(encString);
  if (!match) throw new Error('not a type 2 EncString');
  const [iv, ct, mac] = match.slice(1).map((part) => Buffer.from(part, 'base64')) as [
    Buffer,
    Buffer,
    Buffer,
  ];
  const expected = createHmac('sha256', key.macKey).update(iv).update(ct).digest();
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) {
    throw new Error('EncString MAC mismatch');
  }
  const decipher = createDecipheriv('aes-256-cbc', key.encKey, iv); // NOSONAR: MAC checked above
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/** Everything a client generates and sends when it registers an account. */
export interface AccountKeys {
  masterPasswordHash: string;
  /** The user key wrapped by the stretched master key (`userSymmetricKey` / `key`). */
  protectedUserKey: string;
  publicKey: string;
  encryptedPrivateKey: string;
  /** The plain user key, for encrypting test vault data. */
  userKey: SymmetricKey;
}

export function makeAccountKeys(password: string, email: string, kdf: Kdf): AccountKeys {
  const masterKey = deriveMasterKey(password, email, kdf);
  const userKeyBytes = randomBytes(64);
  const userKey = splitKey(userKeyBytes);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    masterPasswordHash: masterPasswordHash(masterKey, password),
    protectedUserKey: encrypt(userKeyBytes, stretchMasterKey(masterKey)),
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    encryptedPrivateKey: encrypt(privateKey.export({ type: 'pkcs8', format: 'der' }), userKey),
    userKey,
  };
}
