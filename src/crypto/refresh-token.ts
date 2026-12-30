import { createHash, randomBytes } from 'node:crypto';

/** Bytes of randomness in a refresh token (#9 asks for at least 32). */
const REFRESH_TOKEN_BYTES = 64;

/** Hashes a refresh token for storage and lookup: lowercase hex SHA-256. */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Generates a refresh token for the client and the hash the server stores. */
export function newRefreshToken(): { token: string; tokenHash: string } {
  const token = randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
  return { token, tokenHash: hashRefreshToken(token) };
}
