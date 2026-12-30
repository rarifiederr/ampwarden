import type { ApiGatewayRequestContextV2, LambdaContext, LambdaEvent } from '@hono/aws-lambda';
import { Hono } from 'hono';
import type { BlankSchema } from 'hono/types';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { compressResponses } from './compress';
import { cors } from './cors';
import { apiErrorBody, HttpError, INTERNAL_ERROR_MESSAGE, NOT_FOUND_MESSAGE } from './errors';
import { errorLog, headerForLog, writeLog, type LogWriter } from './log';

/** Bindings the Lambda adapter passes to every request. */
export interface RouterEnv {
  Bindings: {
    event?: LambdaEvent;
    requestContext?: ApiGatewayRequestContextV2;
    lambdaContext?: LambdaContext;
  };
  Variables: { requestId: string };
}

export interface RouterOptions {
  /** Path prefix the gateway routes to this Lambda, for example `/api`. */
  basePath: string;
  /** Whether request paths may be logged. Off for icons, whose paths name the user's sites. */
  logPaths?: boolean;
  /** Log destination, replaced in tests. */
  log?: LogWriter;
  /** The web vault origin allowed by CORS. Defaults to the `VAULT_ORIGIN` environment variable. */
  vaultOrigin?: () => string | undefined;
}

/**
 * Headers on every response. Vault data must never be cached by CloudFront or the browser, and
 * responses must not be sniffed as another content type.
 */
export const DEFAULT_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

/**
 * Creates a router with the middleware every Lambda shares, in this order:
 *
 * 1. request id and one structured log line per request (metadata only, never bodies);
 * 2. default headers (`no-store`, `nosniff`) unless a handler set its own cache policy;
 * 3. CORS, which also answers preflight requests;
 * 4. gzip for JSON and text bodies of 1 KB or more when the client accepts it (big `/api/sync`
 *    responses must stay under Lambda's 6 MB limit).
 *
 * Errors become Bitwarden-shaped JSON: `HttpError`s with their own status and body, unknown
 * routes a 404, anything else a 500 whose details go to the log only. Error responses pass back
 * through the middleware, so they get CORS and default headers too.
 */
export function createRouter(options: RouterOptions): Router {
  const log = options.log ?? writeLog;
  const vaultOrigin = options.vaultOrigin ?? (() => process.env.VAULT_ORIGIN || undefined);
  // Middleware and handlers go on the root app, so paths outside the base path (which the
  // gateway doesn't route here) still get headers, CORS and a log line.
  const app = new Hono<RouterEnv>();

  app.use(async (c, next) => {
    const started = performance.now();
    const requestId = c.env?.requestContext?.requestId ?? crypto.randomUUID();
    c.set('requestId', requestId);
    await next();
    log({
      type: 'request',
      requestId,
      method: c.req.method,
      path: options.logPaths === false ? null : c.req.path,
      status: c.res.status,
      latencyMs: Math.round(performance.now() - started),
      deviceType: headerForLog(c.req.header('device-type')),
      clientName: headerForLog(c.req.header('bitwarden-client-name')),
      clientVersion: headerForLog(c.req.header('bitwarden-client-version')),
    });
  });

  app.use(async (c, next) => {
    await next();
    // Rebuild so the headers are mutable; Hono's setter copies the old ones over.
    c.res = new Response(c.res.body, c.res);
    for (const [name, value] of Object.entries(DEFAULT_HEADERS)) {
      if (!c.res.headers.has(name)) c.res.headers.set(name, value);
    }
    // Hono's c.json() leaves out the charset; the Bitwarden server sends it.
    if (c.res.headers.get('content-type') === 'application/json') {
      c.res.headers.set('content-type', 'application/json; charset=utf-8');
    }
  });

  app.use(cors(vaultOrigin));
  app.use(compressResponses());

  app.notFound((c) => c.json(apiErrorBody(NOT_FOUND_MESSAGE, null), 404));

  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json(error.body, error.status);
    }
    if (error instanceof HTTPException && error.status < 500) {
      // Hono's own middleware (for example a body limit) signals client errors this way.
      const status = error.status as ContentfulStatusCode;
      return c.json(apiErrorBody(error.message || 'The request is invalid.'), status);
    }
    const logged = isWrappedNonError(error) ? new NonErrorThrown() : error;
    log(errorLog(c.get('requestId') ?? 'unknown', logged));
    return c.json(apiErrorBody(INTERNAL_ERROR_MESSAGE), 500);
  });

  return app.basePath(options.basePath);
}

/** A router created by `createRouter`, with its base path applied. */
export type Router = Hono<RouterEnv, BlankSchema, string>;

/**
 * Whether Hono wrapped a thrown value that isn't an `Error` before passing it to onError.
 * Since Hono 5, `compose` does this itself (`toError` in hono/compose): a plain `Error` whose
 * `cause` is the thrown value, with the value as its message when it's a string. Recognizing
 * that shape lets the error log name it `NonErrorThrown` rather than a generic `Error`.
 */
export function isWrappedNonError(error: Error): boolean {
  if (error.constructor !== Error || !('cause' in error) || error.cause instanceof Error) {
    return false;
  }
  const expected = typeof error.cause === 'string' ? error.cause : '';
  return error.message === expected;
}

/** Stands in for a thrown value that isn't an `Error`; the value itself is never logged. */
export class NonErrorThrown extends Error {
  constructor() {
    super('A value that is not an Error was thrown.');
    this.name = 'NonErrorThrown';
  }
}
