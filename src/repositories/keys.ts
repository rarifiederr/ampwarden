/**
 * Key builders for the single table. Every key in docs/data-model.md is built here, so the
 * prefixes live in one place.
 *
 * `#` separates key segments, so no segment may contain one: a device identifier `a#b` would
 * otherwise fall under the `a#` prefix of device `a`. Some segments (device identifiers) come
 * from clients, so every builder checks its inputs.
 */

/** Longest id accepted in a key. UUIDs are 36 characters and SHA-256 hex digests 64. */
const MAX_KEY_PART_LENGTH = 128;

export class InvalidKeyError extends Error {
  constructor(what: string) {
    super(`invalid ${what} for a table key`);
    this.name = 'InvalidKeyError';
  }
}

/** Throws unless `value` is a non-empty, bounded string with no `#` or control characters. */
export function assertKeyPart(value: string, what: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_KEY_PART_LENGTH ||
    // oxlint-disable-next-line no-control-regex -- control characters are what this rejects
    /[#\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new InvalidKeyError(what);
  }
  return value;
}

/** A UTF-16 surrogate without its pair (not valid Unicode; `isWellFormed` is ES2024). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Normalizes an email the way it is stored and looked up: trimmed and lowercased. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export const userKey = (userId: string) => ({
  pk: `USER#${assertKeyPart(userId, 'user id')}`,
  sk: 'PROFILE',
});

/**
 * Uniqueness guard: one item per normalized email, pointing at the user that owns it. The
 * email is the last segment of a fixed-prefix key, so a `#` in it is harmless (and legal in
 * the local part of an address). Its length is bounded, and control characters and lone
 * surrogates are refused. Unicode normalization (NFC) is left to registration (#13), because
 * the client hashes the address it typed as the KDF salt.
 */
export const emailKey = (email: string) => {
  const normalized = normalizeEmail(email);
  if (
    normalized.length === 0 ||
    normalized.length > 320 ||
    LONE_SURROGATE.test(normalized) ||
    // oxlint-disable-next-line no-control-regex -- control characters are what this rejects
    /[\u0000-\u001f\u007f]/.test(normalized)
  ) {
    throw new InvalidKeyError('email');
  }
  return { pk: `EMAIL#${normalized}`, sk: 'EMAIL' };
};

export const devicePrefix = 'DEVICE#';
export const deviceKey = (userId: string, identifier: string) => ({
  pk: `USER#${assertKeyPart(userId, 'user id')}`,
  sk: `${devicePrefix}${assertKeyPart(identifier, 'device identifier')}`,
});

export const refreshTokenKey = (tokenHash: string) => ({
  pk: `TOKEN#${assertKeyPart(tokenHash, 'token hash')}`,
  sk: 'TOKEN',
});

/** GSI1 keys for a refresh token: list a user's tokens, or one device's with a prefix. */
export const refreshTokenPrefix = 'TOKEN#';
export const refreshTokenDevicePrefix = (deviceIdentifier: string) =>
  `${refreshTokenPrefix}${assertKeyPart(deviceIdentifier, 'device identifier')}#`;
export const refreshTokenGsi1 = (userId: string, deviceIdentifier: string, tokenHash: string) => ({
  gsi1pk: `USER#${assertKeyPart(userId, 'user id')}`,
  gsi1sk: `${refreshTokenDevicePrefix(deviceIdentifier)}${assertKeyPart(tokenHash, 'token hash')}`,
});
