import type { MiddlewareHandler } from 'hono';

/**
 * Browser extension origins. Extension ids are letters, digits and hyphens (Chrome uses 32
 * letters, Firefox and Safari use UUIDs), so anything else is rejected.
 */
const EXTENSION_ORIGIN =
  /^(?:chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9-]+$/i;

/** Origin the Safari app extension sends (the Bitwarden server allows it too). */
const SAFARI_FILE_ORIGIN = 'file://';

/** How long browsers may cache a preflight answer. Chrome caps this at two hours. */
const PREFLIGHT_MAX_AGE_SECONDS = 7200;

/** A header list as browsers send it in `Access-Control-Request-Headers`. */
const HEADER_LIST = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+(?:\s*,\s*[A-Za-z0-9!#$%&'*+.^_`|~-]+)*$/;

/** HTTP methods the API answers. */
const ALLOWED_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';

/**
 * Whether a browser at `origin` may read API responses: the web vault's own origin (when one is
 * configured) and the official browser extensions. Bearer tokens, not cookies, authenticate
 * requests, so CORS limits which pages can read responses rather than guarding credentials.
 */
export function isAllowedOrigin(origin: string | undefined, vaultOrigin: string | undefined) {
  if (!origin) return false;
  if (vaultOrigin && origin === vaultOrigin) return true;
  return origin === SAFARI_FILE_ORIGIN || EXTENSION_ORIGIN.test(origin);
}

/**
 * CORS for the router Lambdas. API Gateway sends `OPTIONS` to the Lambda (no gateway CORS), so
 * this answers every preflight before routing. Responses to allowed origins echo the origin and
 * allow credentials, which the web vault's `credentials: 'include'` fetches require.
 *
 * `vaultOrigin` is read on each request so it can come from the environment (`VAULT_ORIGIN`,
 * set once the CloudFront distribution exists).
 */
export function cors(vaultOrigin: () => string | undefined): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header('origin');
    const allowed = isAllowedOrigin(origin, vaultOrigin());

    if (c.req.method === 'OPTIONS') {
      const headers = new Headers({ vary: 'Origin' });
      if (allowed && origin) {
        headers.set('access-control-allow-origin', origin);
        headers.set('access-control-allow-credentials', 'true');
        headers.set('access-control-allow-methods', ALLOWED_METHODS);
        const requested = c.req.header('access-control-request-headers')?.trim();
        if (requested && HEADER_LIST.test(requested)) {
          headers.set('access-control-allow-headers', requested);
        }
        headers.set('access-control-max-age', String(PREFLIGHT_MAX_AGE_SECONDS));
      }
      return new Response(null, { status: 204, headers });
    }

    await next();
    c.res.headers.append('vary', 'Origin');
    if (allowed && origin) {
      c.res.headers.set('access-control-allow-origin', origin);
      c.res.headers.set('access-control-allow-credentials', 'true');
    }
  };
}
