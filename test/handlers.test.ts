import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { handler as apiHandler } from '../amplify/functions/api/handler';
import { handler as identityHandler } from '../amplify/functions/identity/handler';

const event = {
  version: '2.0',
  routeKey: '$default',
  rawPath: '/api/unknown',
  rawQueryString: '',
  headers: {},
  isBase64Encoded: false,
  requestContext: {},
} as unknown as APIGatewayProxyEventV2;

describe.each([
  ['identity', identityHandler],
  ['api', apiHandler],
])('%s placeholder handler', (_name, handler) => {
  it('answers 404 until routes exist', async () => {
    await expect(handler(event)).resolves.toEqual({ statusCode: 404, headers: {} });
  });
});
