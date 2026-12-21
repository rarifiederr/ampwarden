import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

/** Response shape returned by the router Lambdas to API Gateway HTTP API (payload v2). */
export type HttpResponse = APIGatewayProxyStructuredResultV2;

/**
 * Builds a JSON response. Bitwarden clients expect `application/json; charset=utf-8`.
 */
export function json(
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponse {
  return {
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify(body),
  };
}

/** Builds an empty response, for example a 404 for a route that is not implemented yet. */
export function empty(statusCode: number, headers: Record<string, string> = {}): HttpResponse {
  return { statusCode, headers };
}
