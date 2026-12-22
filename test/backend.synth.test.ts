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
  it('defines the identity and api router Lambdas on Node 26 within the HTTP API timeout', () => {
    const functions = resources.filter((r) => r.Type === 'AWS::Lambda::Function');
    const routers = functions.filter((fn) => ['identity', 'api'].includes(friendlyName(fn) ?? ''));
    expect(routers.map(friendlyName).toSorted()).toEqual(['api', 'identity']);
    expect(routers).toHaveLength(2);
    for (const fn of routers) {
      expect(fn.Properties?.Runtime).toBe('nodejs26.x');
      expect(fn.Properties?.Timeout).toBeLessThan(30);
    }
  });

  it('gives every Lambda log group a finite retention', () => {
    const logGroups = resources.filter((r) => r.Type === 'AWS::Logs::LogGroup');
    expect(logGroups.length).toBeGreaterThanOrEqual(2);
    for (const group of logGroups) {
      expect(group.Properties?.RetentionInDays).toBeTypeOf('number');
    }
  });

  it('defines one on-demand DynamoDB table with PITR, a rotating CMK and TTL', () => {
    const tables = resources.filter((r) => r.Type === 'AWS::DynamoDB::Table');
    expect(tables).toHaveLength(1);
    const props = tables[0]!.Properties!;
    expect(props).toMatchObject({
      BillingMode: 'PAY_PER_REQUEST',
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
    });
    expect((props.SSESpecification as Record<string, unknown>).KMSMasterKeyId).toBeDefined();
    const indexes = props.GlobalSecondaryIndexes as { IndexName: string }[];
    expect(indexes.map((index) => index.IndexName)).toEqual(['gsi1', 'gsi2']);

    const keys = resources.filter((r) => r.Type === 'AWS::KMS::Key');
    expect(keys).toHaveLength(1);
    expect(keys[0]!.Properties?.EnableKeyRotation).toBe(true);
  });

  it('lets only the router Lambdas use the table, and tells them its name', () => {
    const functions = resources.filter((r) => r.Type === 'AWS::Lambda::Function');
    const routers = functions.filter((fn) => ['identity', 'api'].includes(friendlyName(fn) ?? ''));
    for (const fn of routers) {
      const environment = fn.Properties?.Environment as
        { Variables?: Record<string, unknown> } | undefined;
      expect(environment?.Variables?.TABLE_NAME).toBeDefined();
    }
    const tablePolicies = resources.filter(
      (r) =>
        r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties).includes('dynamodb:PutItem'),
    );
    expect(tablePolicies).toHaveLength(2);
  });
});

// The synth above is a sandbox; branch deployments must keep their data.
describe('synthesized branch backend', () => {
  let branchDir: string;
  let branchResources: (Resource & { DeletionPolicy?: string })[] = [];

  beforeAll(() => {
    branchDir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-branch-'));
    const result = spawnSync(process.execPath, ['scripts/synth.mjs', branchDir, 'branch'], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`synth failed:\n${result.stdout}\n${result.stderr}`);
    }
    branchResources = readdirSync(branchDir)
      .filter((file) => file.endsWith('.template.json'))
      .flatMap((file) => {
        const template = JSON.parse(readFileSync(join(branchDir, file), 'utf8')) as {
          Resources?: Record<string, Resource & { DeletionPolicy?: string }>;
        };
        return Object.values(template.Resources ?? {});
      });
  }, 180_000);

  afterAll(() => {
    rmSync(branchDir, { recursive: true, force: true });
  });

  it('retains the table and its key and turns on deletion protection', () => {
    const table = branchResources.find((r) => r.Type === 'AWS::DynamoDB::Table');
    const key = branchResources.find((r) => r.Type === 'AWS::KMS::Key');
    expect(table?.DeletionPolicy).toBe('Retain');
    expect(table?.Properties?.DeletionProtectionEnabled).toBe(true);
    expect(key?.DeletionPolicy).toBe('Retain');
  });

  it('lets a sandbox be torn down', () => {
    const table = resources.find((r) => r.Type === 'AWS::DynamoDB::Table') as
      (Resource & { DeletionPolicy?: string }) | undefined;
    expect(table?.DeletionPolicy).toBe('Delete');
    expect(table?.Properties?.DeletionProtectionEnabled).toBe(false);
  });
});
