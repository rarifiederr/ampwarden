import type { LambdaEvent } from '@hono/aws-lambda';

export interface EventOptions {
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
  rawQueryString?: string;
  requestId?: string;
}

/** Builds an API Gateway HTTP API (payload v2) event for handler tests. */
export function makeEvent(method: string, path: string, options: EventOptions = {}): LambdaEvent {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: path,
    rawQueryString: options.rawQueryString ?? '',
    headers: options.headers ?? {},
    body: options.body ?? null,
    isBase64Encoded: options.isBase64Encoded ?? false,
    requestContext: {
      accountId: '123456789012',
      apiId: 'test',
      domainName: 'vault.example.test',
      domainPrefix: 'vault',
      http: {
        method,
        path,
        protocol: 'HTTP/1.1',
        sourceIp: '192.0.2.1',
        userAgent: 'vitest',
      },
      requestId: options.requestId ?? 'test-request',
      routeKey: '$default',
      stage: '$default',
      time: '21/Dec/2026:00:00:00 +0000',
      timeEpoch: 1_797_811_200_000,
    },
  } as unknown as LambdaEvent;
}
