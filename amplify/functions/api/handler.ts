import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { empty, type HttpResponse } from '../../../src/http/index';

/**
 * Placeholder router. Routes are added by the HTTP edge issue (#7) and the feature issues;
 * until then every request gets a 404.
 */
export async function handler(_event: APIGatewayProxyEventV2): Promise<HttpResponse> {
  return empty(404);
}
