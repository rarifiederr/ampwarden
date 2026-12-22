import type { MiddlewareHandler } from 'hono';

/**
 * Browser extension origins. Extension ids are letters, digits and hyphens (Chrome uses 32
 * letters, Firefox and Safari use UUIDs), so anything else is rejected.
 */
const EXTENSION_ORIGIN =
  /^(?:chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9-]+$/i;

/**
 * Fixed origins of the official apps that aren't web pages: Safari's app extension and the
 * Electron desktop app, which fetches with `credentials: 'include'`. The Bitwarden server
 * (`CoreHelpers.IsCorsOriginAllowed`) and Vaultwarden (`src/util.rs`) allow both.
 */
const APP_ORIGINS: ReadonlySet<string> = new Set(['file://', 'bw-desktop-file://bundle']);

/**
 * Response headers that cross-origin clients may read. The clients take a download's file name
 * from `Content-Disposition`, which browsers hide from CORS responses unless it is exposed.
 */
const EXPOSED_HEADERS = 'Content-Disposition';

/** How long browsers may cache a preflight answer. Chrome caps this at two hours. */
const PREFLIGHT_MAX_AGE_SECONDS = 7200;

/** A header list as browsers send it in `Access-Control-Request-Headers`. */
const HEADER_LIST = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+(?:\s*,\s*[A-Za-z0-9!#$%&'*+.^_`|~-]+)*$/;

/** HTTP methods the API answers. */
const ALLOWED_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';

/**
 * Whether a browser at `origin` may read API responses: the web vault's own origin (when one is
 * configured), the official browser extensions and the desktop app. Bearer tokens, not cookies, authenticate
 * requests, so CORS limits which pages can read responses rather than guarding credentials.
 */
export function isAllowedOrigin(origin: string | undefined, vaultOrigin: string | undefined) {
  if (!origin) return false;
  const vault = normalizeOrigin(vaultOrigin);
  if (vault && origin === vault) return true;
  return APP_ORIGINS.has(origin) || EXTENSION_ORIGIN.test(origin);
}

/**
 * Reduces a configured vault URL to the origin browsers send (`https://host[:port]`, no path or
 * trailing slash). A value that isn't an http(s) URL allows nothing.
 */
export function normalizeOrigin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Adds a token to the `Vary` header unless it is already listed. */
export function addVary(headers: Headers, token: string): void {
  const current = headers.get('vary');
  if (!current) {
    headers.set('vary', token);
    return;
  }
  const listed = current.split(',').map((t) => t.trim().toLowerCase());
  if (!listed.includes(token.toLowerCase()) && !listed.includes('*')) {
    headers.set('vary', `${current}, ${token}`);
  }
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
    // Rebuild the response so its headers can be changed (fetch and redirect responses have
    // immutable headers); Hono's setter copies the old headers over.
    c.res = new Response(c.res.body, c.res);
    addVary(c.res.headers, 'Origin');
    if (allowed && origin) {
      c.res.headers.set('access-control-allow-origin', origin);
      c.res.headers.set('access-control-allow-credentials', 'true');
      c.res.headers.set('access-control-expose-headers', EXPOSED_HEADERS);
    }
  };
}
