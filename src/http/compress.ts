import { gzipSync } from 'node:zlib';
import type { MiddlewareHandler } from 'hono';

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
    const vary = res.headers.get('vary');
    if (!vary || !/(?:^|,)\s*accept-encoding\s*(?:,|$)/i.test(vary)) {
      res.headers.append('vary', 'Accept-Encoding');
    }
    if (!acceptsGzip(c.req.header('accept-encoding'))) return;

    const body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    if (body.byteLength < COMPRESS_THRESHOLD_BYTES) {
      c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
      return;
    }
    headers.set('content-encoding', 'gzip');
    headers.delete('content-length');
    c.res = new Response(gzipSync(body), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };
}
