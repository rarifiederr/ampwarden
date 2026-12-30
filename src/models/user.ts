/**
 * A registered account. Field meanings follow Vaultwarden's `users` table
 * (src/db/models/user.rs); names are camelCase like the Bitwarden API.
 *
 * Key material (`key`, `privateKey`) and the hint are client-encrypted strings stored exactly
 * as received. The server never parses them.
 */

/** Client-side KDF settings, returned by prelogin. Values match Bitwarden's `KdfType`. */
export const KdfType = { Pbkdf2: 0, Argon2id: 1 } as const;
export type KdfType = (typeof KdfType)[keyof typeof KdfType];

export interface KdfSettings {
  type: KdfType;
  iterations: number;
  /** Argon2id memory in MiB; absent for PBKDF2. */
  memory?: number;
  /** Argon2id parallelism; absent for PBKDF2. */
  parallelism?: number;
}

export interface User {
  id: string;
  /** Normalized (trimmed, lowercased) email; unique across users. */
  email: string;
  name?: string;
  /** ISO 8601 time the email was verified, if it has been. */
  emailVerifiedAt?: string;
  enabled: boolean;

  /**
   * Server-side verifier of the client's master password hash (base64), with its salt
   * (base64) and PBKDF2 iteration count. Produced by the crypto module (#14).
   */
  passwordHash: string;
  passwordSalt: string;
  passwordIterations: number;
  /** Master password hint as the client sent it. */
  passwordHint?: string;

  kdf: KdfSettings;
  /** The user's symmetric key, encrypted with the master key (EncString). */
  key: string;
  /** RSA public key (base64), and the private key encrypted with the user key. */
  publicKey?: string;
  privateKey?: string;

  /** Random value embedded in tokens as `sstamp`; changing it signs out every device. */
  securityStamp: string;
  /**
   * Last change to any vault data the user can see (ciphers, folders, sends, ...). Clients
   * compare it with `/api/accounts/revision-date` to decide whether to sync.
   */
  revisionDate: string;
  createdAt: string;
  updatedAt: string;

  culture?: string;
  avatarColor?: string;
  /** Personal API key secret for `client_credentials` login (#34). */
  apiKey?: string;
  /**
   * Custom equivalent domains (JSON array of arrays) and excluded global groups (JSON array of
   * ids), for `/api/settings/domains` and `domains` in `/api/sync` (#19).
   */
  equivalentDomains?: string;
  excludedGlobals?: string;
}

/** Fields that only change through dedicated repository methods. */
export type UserManagedField = 'id' | 'email' | 'createdAt' | 'updatedAt' | 'revisionDate';

/** Fields `UserRepository.update` may change. */
export type UserUpdate = Partial<Omit<User, UserManagedField>>;
