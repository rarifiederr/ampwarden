import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

/** Response shape returned by the router Lambdas to API Gateway HTTP API (payload v2). */
export type HttpResponse = APIGatewayProxyStructuredResultV2;

/**
 * Headers on every API response. Vault data must never be cached by CloudFront or the browser
 * (Vaultwarden sends the same pair on its API responses).
 */
export const DEFAULT_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

/** Merges header maps, lowercasing names so a later `Content-Type` replaces `content-type`. */
function mergeHeaders(...maps: Record<string, string>[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const map of maps) {
    for (const [name, value] of Object.entries(map)) {
      merged[name.toLowerCase()] = value;
    }
  }
  return merged;
}

/** Builds a JSON response. Bitwarden clients expect `application/json; charset=utf-8`. */
export function json(
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponse {
  if (body === undefined) {
    throw new TypeError('json() needs a body; use empty() for a response without one');
  }
  return {
    statusCode,
    headers: mergeHeaders(
      DEFAULT_HEADERS,
      { 'content-type': 'application/json; charset=utf-8' },
      headers,
    ),
    body: JSON.stringify(body),
  };
}

/** Builds a response without a body, for example a 404 for a route that doesn't exist yet. */
export function empty(statusCode: number, headers: Record<string, string> = {}): HttpResponse {
  return { statusCode, headers: mergeHeaders(DEFAULT_HEADERS, headers) };
}
