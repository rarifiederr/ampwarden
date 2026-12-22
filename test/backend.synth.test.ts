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

let outdir: string;
let resources: Resource[] = [];

beforeAll(() => {
  outdir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-'));
  const result = spawnSync(process.execPath, ['scripts/synth.mjs', outdir], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`synth failed:\n${result.stdout}\n${result.stderr}`);
  }
  resources = readdirSync(outdir)
    .filter((file) => file.endsWith('.template.json'))
    .flatMap((file) => {
      const template = JSON.parse(readFileSync(join(outdir, file), 'utf8')) as {
        Resources?: Record<string, Resource>;
      };
      return Object.values(template.Resources ?? {});
    });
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

  it('lets API Gateway invoke each router Lambda', () => {
    const permissions = resources.filter(
      (r) =>
        r.Type === 'AWS::Lambda::Permission' &&
        r.Properties?.Principal === 'apigateway.amazonaws.com',
    );
    expect(permissions).toHaveLength(3);
  });

  it('gives every Lambda log group a finite retention', () => {
    const logGroups = resources.filter((r) => r.Type === 'AWS::Logs::LogGroup');
    expect(logGroups.length).toBeGreaterThanOrEqual(2);
    for (const group of logGroups) {
      expect(group.Properties?.RetentionInDays).toBeTypeOf('number');
    }
  });
});
