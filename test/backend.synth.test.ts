import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Resource = { Type: string; Properties?: Record<string, unknown> };

const friendlyName = (fn: Resource) =>
  (fn.Properties?.Tags as { Key: string; Value: string }[] | undefined)?.find(
    (tag) => tag.Key === 'amplify:friendly-name',
  )?.Value;

const COMMIT_ID = '0123456789abcdef0123456789abcdef01234567';

let outdir: string;
let resources: Resource[] = [];
let resourcesById: Record<string, Resource> = {};

beforeAll(() => {
  outdir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-'));
  const result = spawnSync(process.execPath, ['scripts/synth.mjs', outdir], {
    encoding: 'utf8',
    // As Amplify Hosting sets it in a branch build.
    env: { ...process.env, AWS_COMMIT_ID: COMMIT_ID },
  });
  if (result.status !== 0) {
    throw new Error(`synth failed:\n${result.stdout}\n${result.stderr}`);
  }
  const templates = readdirSync(outdir)
    .filter((file) => file.endsWith('.template.json'))
    .map(
      (file) =>
        JSON.parse(readFileSync(join(outdir, file), 'utf8')) as {
          Resources?: Record<string, Resource>;
        },
    );
  resourcesById = Object.assign({}, ...templates.map((t) => t.Resources ?? {}));
  resources = templates.flatMap((t) => Object.values(t.Resources ?? {}));
}, 180_000);

afterAll(() => {
  rmSync(outdir, { recursive: true, force: true });
});

describe('synthesized backend', () => {
  it('defines the router Lambdas on Node 26 within the HTTP API timeout', () => {
    const functions = resources.filter((r) => r.Type === 'AWS::Lambda::Function');
    const routers = functions.filter((fn) =>
      ['identity', 'api', 'icons'].includes(friendlyName(fn) ?? ''),
    );
    expect(routers.map(friendlyName).toSorted()).toEqual(['api', 'icons', 'identity']);
    expect(routers).toHaveLength(3);
    for (const fn of routers) {
      expect(fn.Properties?.Runtime).toBe('nodejs26.x');
      expect(fn.Properties?.Timeout).toBeLessThan(30);
    }
  });

  it('defines one HTTP API with a catch-all route per router', () => {
    const apis = resources.filter((r) => r.Type === 'AWS::ApiGatewayV2::Api');
    expect(apis).toHaveLength(1);
    expect(apis[0]?.Properties?.ProtocolType).toBe('HTTP');
    // No gateway CORS: the Lambdas answer preflights for extension origins.
    expect(apis[0]?.Properties?.CorsConfiguration).toBeUndefined();

    const routes = resources.filter((r) => r.Type === 'AWS::ApiGatewayV2::Route');
    expect(routes.map((r) => r.Properties?.RouteKey).toSorted()).toEqual([
      'ANY /api/{proxy+}',
      'ANY /icons/{proxy+}',
      'ANY /identity/{proxy+}',
    ]);
    for (const route of routes) {
      expect(route.Properties?.AuthorizationType ?? 'NONE').toBe('NONE');
    }

    const integrations = resources.filter((r) => r.Type === 'AWS::ApiGatewayV2::Integration');
    expect(integrations).toHaveLength(3);
    for (const integration of integrations) {
      expect(integration.Properties?.IntegrationType).toBe('AWS_PROXY');
      expect(integration.Properties?.PayloadFormatVersion).toBe('2.0');
    }

    const stages = resources.filter((r) => r.Type === 'AWS::ApiGatewayV2::Stage');
    expect(stages).toHaveLength(1);
    expect(stages[0]?.Properties?.StageName).toBe('$default');
    expect(stages[0]?.Properties?.AutoDeploy).toBe(true);
  });

  it('sends each route to its own router Lambda', () => {
    const routes = resources.filter((r) => r.Type === 'AWS::ApiGatewayV2::Route');
    const targets = new Set<string>();
    for (const route of routes) {
      const name = /^ANY \/(\w+)\//.exec(String(route.Properties?.RouteKey))?.[1];
      const target = route.Properties?.Target as { 'Fn::Join': [string, unknown[]] };
      const integrationId = (target['Fn::Join'][1][1] as { Ref: string }).Ref;
      const integration = resourcesById[integrationId];
      expect(integration?.Type).toBe('AWS::ApiGatewayV2::Integration');
      // The function ARN arrives as a nested-stack parameter named after the function.
      const uri = (integration!.Properties!.IntegrationUri as { Ref: string }).Ref;
      expect(uri).toMatch(new RegExp(`function${name}lambda[0-9A-F]{8}Arn$`));
      targets.add(uri);
    }
    expect(targets.size).toBe(3);
  });

  it('lets API Gateway invoke each router Lambda', () => {
    const permissions = resources.filter(
      (r) =>
        r.Type === 'AWS::Lambda::Permission' &&
        r.Properties?.Principal === 'apigateway.amazonaws.com',
    );
    expect(permissions).toHaveLength(3);
    const functions = permissions.map((p) => JSON.stringify(p.Properties?.FunctionName));
    expect(new Set(functions).size).toBe(3);
    for (const name of ['identity', 'api', 'icons']) {
      expect(functions.some((f) => f.includes(`function${name}lambda`))).toBe(true);
    }
  });

  it("tells only the api Lambda the commit it was built from, for /api/config's gitHash", () => {
    const functions = resources.filter((r) => r.Type === 'AWS::Lambda::Function');
    const variables = (name: string) =>
      (
        functions.find((fn) => friendlyName(fn) === name)?.Properties?.Environment as
          { Variables?: Record<string, unknown> } | undefined
      )?.Variables ?? {};
    expect(variables('api').GIT_HASH).toBe(COMMIT_ID);
    expect(variables('identity').GIT_HASH).toBeUndefined();
    expect(variables('icons').GIT_HASH).toBeUndefined();
  });

  it('gives every Lambda log group a finite retention', () => {
    const logGroups = resources.filter((r) => r.Type === 'AWS::Logs::LogGroup');
    expect(logGroups.length).toBeGreaterThanOrEqual(2);
    for (const group of logGroups) {
      expect(group.Properties?.RetentionInDays).toBeTypeOf('number');
    }
  });
});
