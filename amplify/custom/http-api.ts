import type { Stack } from 'aws-cdk-lib';
import { HttpApi, HttpMethod } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';

export interface HttpApiRouters {
  identity: IFunction;
  api: IFunction;
  icons: IFunction;
}

/**
 * The API Gateway HTTP API in front of the router Lambdas (docs/ARCHITECTURE.md, ADR 3).
 *
 * One catch-all route per path prefix, each proxied to its Lambda with payload format 2.0.
 * There is no gateway CORS or authorizer: `OPTIONS` reaches the Lambdas, which answer
 * preflights and verify Bitwarden tokens themselves. CloudFront (#22) will sit in front of this
 * on the vault hostname; until then clients can use the API's own URL.
 */
export function defineHttpApi(stack: Stack, routers: HttpApiRouters): HttpApi {
  const httpApi = new HttpApi(stack, 'HttpApi', {
    description: 'Ampwarden Bitwarden-compatible API',
  });

  const routes: [string, keyof HttpApiRouters][] = [
    ['/identity/{proxy+}', 'identity'],
    ['/api/{proxy+}', 'api'],
    ['/icons/{proxy+}', 'icons'],
  ];
  for (const [path, name] of routes) {
    httpApi.addRoutes({
      path,
      methods: [HttpMethod.ANY],
      integration: new HttpLambdaIntegration(`${name}Integration`, routers[name]),
    });
  }

  return httpApi;
}
