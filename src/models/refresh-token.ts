/**
 * A refresh token issued to one device. Only the SHA-256 hash of the token is stored, so a
 * table read never yields a usable token. Tokens rotate on every use (#9, #14).
 */
export interface RefreshToken {
  /** Lowercase hex SHA-256 of the token the client holds. */
  tokenHash: string;
  userId: string;
  deviceIdentifier: string;
  /** The user's security stamp when the token was issued; a changed stamp invalidates it. */
  securityStamp: string;
  createdAt: string;
  expiresAt: string;
}
