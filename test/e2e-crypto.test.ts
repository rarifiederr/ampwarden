import { createHmac, createPrivateKey, createPublicKey, hkdfSync, pbkdf2Sync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  KdfType,
  decrypt,
  deriveMasterKey,
  encrypt,
  makeAccountKeys,
  masterPasswordHash,
  normalizeEmail,
  splitKey,
  stretchMasterKey,
} from '../e2e/lib/crypto';

const PBKDF2 = { kdf: KdfType.PBKDF2, kdfIterations: 5000 } as const;
const ARGON2 = {
  kdf: KdfType.Argon2id,
  kdfIterations: 2,
  kdfMemory: 16,
  kdfParallelism: 1,
} as const;

describe('master key derivation', () => {
  it('uses the trimmed, lower-cased email as the salt', () => {
    expect(normalizeEmail('  User@Example.COM ')).toBe('user@example.com');
    for (const kdf of [PBKDF2, ARGON2]) {
      expect(deriveMasterKey('pw', '  User@Example.COM ', kdf)).toEqual(
        deriveMasterKey('pw', 'user@example.com', kdf),
      );
    }
  });

  it('derives PBKDF2-SHA256 over the password with the email as salt', () => {
    expect(deriveMasterKey('pw', 'a@example.com', PBKDF2)).toEqual(
      pbkdf2Sync('pw', 'a@example.com', 5000, 32, 'sha256'),
    );
  });

  it('derives a 32-byte Argon2id key that depends on every setting', () => {
    const key = deriveMasterKey('pw', 'a@example.com', ARGON2);
    expect(key).toHaveLength(32);
    expect(deriveMasterKey('pw', 'b@example.com', ARGON2)).not.toEqual(key);
    expect(deriveMasterKey('pw', 'a@example.com', { ...ARGON2, kdfIterations: 3 })).not.toEqual(
      key,
    );
    expect(deriveMasterKey('pw', 'a@example.com', { ...ARGON2, kdfMemory: 32 })).not.toEqual(key);
    expect(deriveMasterKey('pw', 'a@example.com', PBKDF2)).not.toEqual(key);
  });

  // Regression vectors at the fixture settings (Argon2id 3 passes, 64 MiB, 4 lanes;
  // PBKDF2 600,000), recorded from this code on the day the bw CLI logged in to
  // accounts it registered and decrypted their vaults. They pin the details a
  // refactor could break unnoticed: MiB to KiB, the lane count and the
  // SHA-256(email) salt. The CLI end-to-end run is the real check.
  it('matches the recorded master keys for the fixture KDF settings', () => {
    const password = 'correct horse battery staple';
    const email = ' Vector@Example.com';
    expect(
      deriveMasterKey(password, email, {
        kdf: KdfType.Argon2id,
        kdfIterations: 3,
        kdfMemory: 64,
        kdfParallelism: 4,
      }).toString('hex'),
    ).toBe('603b2eabb07edd76b62de911077caf6048504a4d05a6c10d170ccaddfe1f1d73');
    expect(
      deriveMasterKey(password, email, { kdf: KdfType.PBKDF2, kdfIterations: 600_000 }).toString(
        'hex',
      ),
    ).toBe('f56607df329500acd0076601ad69d9352566adab2e8f98a535b194e53b83b9b8');
  });

  it('hashes the master key with one PBKDF2 round salted by the password', () => {
    const masterKey = Buffer.alloc(32, 7);
    expect(masterPasswordHash(masterKey, 'pw')).toBe(
      pbkdf2Sync(masterKey, 'pw', 1, 32, 'sha256').toString('base64'),
    );
  });

  it('stretches the master key with HKDF-Expand (no extract step)', () => {
    // hkdfSync runs extract then expand, so feed our expand the extract output.
    const ikm = Buffer.from('input keying material');
    const salt = Buffer.from('salt');
    const prk = createHmac('sha256', salt).update(ikm).digest();
    const stretched = stretchMasterKey(prk);
    expect(stretched.encKey).toEqual(Buffer.from(hkdfSync('sha256', ikm, salt, 'enc', 32)));
    expect(stretched.macKey).toEqual(Buffer.from(hkdfSync('sha256', ikm, salt, 'mac', 32)));
  });
});

describe('type 2 EncStrings', () => {
  const key = splitKey(Buffer.alloc(64, 1));

  it('round-trips with a fresh IV each time', () => {
    const a = encrypt('secret ✓', key);
    const b = encrypt('secret ✓', key);
    expect(a).toMatch(/^2\.[A-Za-z0-9+/=]{24}\|[A-Za-z0-9+/=]+\|[A-Za-z0-9+/=]{44}$/);
    expect(a).not.toBe(b);
    expect(decrypt(a, key).toString('utf8')).toBe('secret ✓');
  });

  it('rejects a tampered ciphertext or the wrong key', () => {
    const encString = encrypt('secret', key);
    const [head, ct, mac] = encString.split('|') as [string, string, string];
    const flipped = Buffer.from(ct, 'base64');
    flipped[0]! ^= 1;
    expect(() => decrypt(`${head}|${flipped.toString('base64')}|${mac}`, key)).toThrow(/MAC/);
    expect(() => decrypt(encString, splitKey(Buffer.alloc(64, 2)))).toThrow(/MAC/);
    expect(() => decrypt('0.abc|def', key)).toThrow(/type 2/);
  });

  it('only splits 64-byte keys', () => {
    expect(() => splitKey(Buffer.alloc(32))).toThrow(/64-byte/);
  });
});

describe('makeAccountKeys', () => {
  const email = 'keys@example.com';
  const password = 'correct horse';
  const keys = makeAccountKeys(password, email, PBKDF2);
  const masterKey = deriveMasterKey(password, email, PBKDF2);

  it('sends the master password hash, never the master key', () => {
    expect(keys.masterPasswordHash).toBe(masterPasswordHash(masterKey, password));
    expect(keys.masterPasswordHash).not.toBe(masterKey.toString('base64'));
  });

  it('wraps the user key with the stretched master key', () => {
    const userKey = decrypt(keys.protectedUserKey, stretchMasterKey(masterKey));
    expect(userKey).toHaveLength(64);
    expect(splitKey(userKey)).toEqual(keys.userKey);
  });

  it('encrypts an RSA private key that matches the public key', () => {
    const der = decrypt(keys.encryptedPrivateKey, keys.userKey);
    const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    expect(privateKey.asymmetricKeyDetails?.modulusLength).toBe(2048);
    const derived = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    expect(derived.toString('base64')).toBe(keys.publicKey);
  });
});
