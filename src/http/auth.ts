import type { MiddlewareHandler } from 'hono';
import type { AccessTokenClaims } from '../crypto/access-token';
import { InvalidTokenError } from '../crypto/jwt';
import type { User } from '../models/user';
import { apiErrorBody } from './errors';

/** What `requireAccessToken` attaches to the request as `c.get('auth')`. */
export interface Authenticated {
  claims: AccessTokenClaims;
  user: User;
}

export interface AuthEnv {
  Variables: { auth: Authenticated };
}

/** Message of the 401 answer. It never says which check failed. */
export const UNAUTHORIZED_MESSAGE = 'Unauthorized.';

/**
 * The token from an `Authorization: Bearer <token>` header, or undefined. The scheme is
 * case-insensitive (RFC 9110); the token is the rest of the header. WebSocket notifications (#49) send
 * the token as an `access_token` query parameter instead and need their own extractor.
 */
export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? '');
  return match?.[1];
}

/**
 * Rejects requests without a valid access token with a Bitwarden-shaped 401 and
 * `WWW-Authenticate: Bearer`. Bitwarden clients log out on a 401 from an authenticated request
 * (they refresh only before a request, when `exp` is near), which is what makes a security
 * stamp change sign every device out. On success the user and claims are in `c.get('auth')`.
 *
 * `authenticate` is `authenticate()` from `src/crypto/access-token.ts`, bound to the Lambda's
 * `AccessTokens` and `UserRepository`. Errors other than `InvalidTokenError` (DynamoDB or KMS
 * failures) are not authentication failures and propagate as 500s.
 */
export function requireAccessToken(
  authenticate: (token: string) => Promise<Authenticated>,
): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const token = bearerToken(c.req.header('authorization'));
    let auth: Authenticated;
    try {
      if (!token) throw new InvalidTokenError('missing bearer token');
      auth = await authenticate(token);
    } catch (error) {
      if (!(error instanceof InvalidTokenError)) throw error;
      return c.json(apiErrorBody(UNAUTHORIZED_MESSAGE, null), 401, {
        'www-authenticate': 'Bearer',
      });
    }
    c.set('auth', auth);
    await next();
  };
}
