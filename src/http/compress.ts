import { gzipSync } from 'node:zlib';
import type { MiddlewareHandler } from 'hono';
import { addVary } from './cors';

/** Bodies smaller than this aren't worth compressing (and base64 for API Gateway). */
export const COMPRESS_THRESHOLD_BYTES = 1024;

const COMPRESSIBLE = /^(?:application\/(?:[\w.+-]*\+)?json|text\/)/i;

/** Whether an `Accept-Encoding` header allows gzip (explicitly or by `*`, with q above zero). */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  let gzip: number | undefined;
  let wildcard: number | undefined;
  for (const part of header.split(',')) {
    const [name = '', ...params] = part.trim().toLowerCase().split(';');
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    if (name.trim() === 'gzip') gzip = Number.isNaN(q) ? 0 : q;
    else if (name.trim() === '*') wildcard = Number.isNaN(q) ? 0 : q;
  }
  return (gzip ?? wildcard ?? 0) > 0;
}

/**
 * Gzips JSON and text responses of at least 1 KB when the client accepts gzip. Large
 * `/api/sync` responses must fit Lambda's 6 MB response limit, and JSON of encrypted strings
 * compresses well. Router responses are already fully built in memory, so the body is buffered
 * rather than streamed, which also gives an exact size for the threshold.
 */
export function compressResponses(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const res = c.res;
    if (!res.body || c.req.method === 'HEAD' || res.headers.has('content-encoding')) return;
    if (!COMPRESSIBLE.test(res.headers.get('content-type') ?? '')) return;
    if (/no-transform/i.test(res.headers.get('cache-control') ?? '')) return;

    // The response depends on Accept-Encoding whether or not this one was compressed.
    // Hono's setter copies the old headers onto the new response, so headers are changed on
    // `c.res` after each assignment, never on the response passed in.
    if (!acceptsGzip(c.req.header('accept-encoding'))) {
      c.res = new Response(res.body, res);
      addVary(c.res.headers, 'Accept-Encoding');
      return;
    }
    const body = new Uint8Array(await res.arrayBuffer());
    const init = { status: res.status, statusText: res.statusText, headers: res.headers };
    if (body.byteLength < COMPRESS_THRESHOLD_BYTES) {
      c.res = new Response(body, init);
    } else {
      c.res = new Response(gzipSync(body), init);
      c.res.headers.set('content-encoding', 'gzip');
      c.res.headers.delete('content-length');
    }
    addVary(c.res.headers, 'Accept-Encoding');
  };
}
