import type { APIGatewayProxyEventV2 } from 'aws-lambda';

/** Builds an API Gateway HTTP API (payload v2) event for handler tests. */
export function makeEvent(
  method: string,
  path: string,
  overrides: Partial<APIGatewayProxyEventV2> = {},
): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: path,
    rawQueryString: '',
    headers: {},
    isBase64Encoded: false,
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
      requestId: 'test-request',
      routeKey: '$default',
      stage: '$default',
      time: '21/Dec/2026:00:00:00 +0000',
      timeEpoch: 1_797_811_200_000,
    },
    ...overrides,
  };
}
