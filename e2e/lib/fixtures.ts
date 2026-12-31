// Test users and generated vaults for the compatibility harness (#10).
import { randomBytes } from 'node:crypto';
import { type Kdf, KdfType, encrypt } from './crypto';
import { loginCipher, newAccount, type TestAccount } from './client';

/** Where the suites point. Set by `scripts/e2e.mjs` from its command line. */
export const target = (): string => {
  const url = process.env.AMPWARDEN_E2E_TARGET;
  if (!url)
    throw new Error('Set AMPWARDEN_E2E_TARGET, or run `npm run test:e2e -- --target <url>`');
  return url;
};

/** The server the contract suite compares the target with (normally Vaultwarden). */
export const reference = (): string => {
  const url = process.env.AMPWARDEN_E2E_REFERENCE;
  if (!url) {
    throw new Error(
      'Set AMPWARDEN_E2E_REFERENCE, or run `npm run test:contract -- --reference <url>`',
    );
  }
  return url;
};

export const largeVaultEnabled = (): boolean => process.env.AMPWARDEN_E2E_SKIP_LARGE !== '1';

/**
 * The KDF settings the fixtures cover: the client defaults for new accounts
 * (PBKDF2 600,000 iterations; Argon2id 3 iterations, 64 MiB, 4 threads).
 */
export const KDFS: Record<'PBKDF2' | 'Argon2id', Kdf> = {
  PBKDF2: { kdf: KdfType.PBKDF2, kdfIterations: 600_000 },
  Argon2id: { kdf: KdfType.Argon2id, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 },
};

/**
 * A new account with a unique address on the reserved example.com domain, so
 * runs never collide and never mail a real person. The password is random and
 * unrelated to the address: an address in a public CI log must not be enough to
 * log in to a leftover account. The non-ASCII character checks UTF-8 handling.
 */
export function testAccount(label: string, kdf: Kdf): TestAccount {
  const id = randomBytes(6).toString('hex');
  const password = `${randomBytes(18).toString('base64url')} ✓`;
  return newAccount(`e2e-${label.toLowerCase()}-${id}@example.com`, password, kdf);
}

/** The plain values of generated item `index`, so a test can check what a client decrypted. */
export const generatedItem = (index: number) => ({
  name: `Generated item ${index}`,
  username: `user${index}@example.net`,
  password: `password-${index}`,
  uri: `https://site${index % 500}.example.net/login`,
  notes: index % 10 === 0 ? `Notes for item ${index}` : undefined,
});

/**
 * An import request body (`POST /api/ciphers/import`) for a vault of `count`
 * login items spread over `folderCount` folders, encrypted with the account's
 * user key the way a client import would send it.
 */
export function generatedVault(account: TestAccount, count: number, folderCount = 20) {
  const folders = Array.from({ length: folderCount }, (_, i) => ({
    name: encrypt(`Folder ${i}`, account.keys.userKey),
  }));
  const ciphers = Array.from({ length: count }, (_, i) => loginCipher(account, generatedItem(i)));
  const folderRelationships = ciphers.map((_, i) => ({ key: i, value: i % folderCount }));
  return { ciphers, folders, folderRelationships };
}
