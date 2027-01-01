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

const outdirs: string[] = [];
let resources: Resource[] = [];
let mailResources: Resource[] = [];
let resourcesById: Record<string, Resource> = {};

type Template = { Resources?: Record<string, Resource> };

/** Synthesizes the backend with the given extra environment and returns its templates. */
function synth(env: Record<string, string | undefined>): Template[] {
  const outdir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-'));
  outdirs.push(outdir);
  const result = spawnSync(process.execPath, ['scripts/synth.mjs', outdir], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new Error(`synth failed:\n${result.stdout}\n${result.stderr}`);
  }
  return readdirSync(outdir)
    .filter((file) => file.endsWith('.template.json'))
    .map((file) => JSON.parse(readFileSync(join(outdir, file), 'utf8')) as Template);
}

const allResources = (templates: Template[]) =>
  templates.flatMap((t) => Object.values(t.Resources ?? {}));

beforeAll(() => {
  const noMail = { AMPWARDEN_MAIL_FROM: undefined, AMPWARDEN_MAIL_CONFIGURATION_SET: undefined };
  // As Amplify Hosting sets it in a branch build.
  const templates = synth({ ...noMail, AWS_COMMIT_ID: COMMIT_ID });
  resourcesById = Object.assign({}, ...templates.map((t) => t.Resources ?? {}));
  resources = allResources(templates);
  mailResources = allResources(
    synth({
      AMPWARDEN_MAIL_FROM: 'Ampwarden <no-reply@Mail.Example.test>',
      AMPWARDEN_MAIL_CONFIGURATION_SET: 'ampwarden-events',
    }),
  );
}, 300_000);

afterAll(() => {
  for (const outdir of outdirs) {
    rmSync(outdir, { recursive: true, force: true });
  }
});

type PolicyStatement = { Action?: unknown; Resource?: unknown; Condition?: unknown };

const sesStatements = (all: Resource[]) =>
  all
    .filter((r) => r.Type === 'AWS::IAM::Policy')
    .flatMap(
      (policy) =>
        (policy.Properties?.PolicyDocument as { Statement?: PolicyStatement[] } | undefined)
          ?.Statement ?? [],
    )
    .filter((statement) => JSON.stringify(statement.Action).includes('ses:'));

/** The symmetric table key, as opposed to the asymmetric signing key. */
const isTableKey = (r: Resource) =>
  r.Type === 'AWS::KMS::Key' && r.Properties?.KeySpec === undefined;
const isSigningKey = (r: Resource) =>
  r.Type === 'AWS::KMS::Key' && r.Properties?.KeyUsage === 'SIGN_VERIFY';

type KmsStatement = {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Principal?: unknown;
  Resource?: unknown;
  Condition?: unknown;
};
const statementsOf = (r: Resource) =>
  (
    (r.Properties?.PolicyDocument ?? r.Properties?.KeyPolicy) as
      { Statement?: KmsStatement[] } | undefined
  )?.Statement ?? [];
const actionsOf = (statement: KmsStatement) => [statement.Action].flat();

const routerEnv = (all: Resource[], name: string) =>
  (
    all.find((r) => r.Type === 'AWS::Lambda::Function' && friendlyName(r) === name)?.Properties
      ?.Environment as { Variables?: Record<string, unknown> } | undefined
  )?.Variables ?? {};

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

  it('grants no SES access and sets no sender when AMPWARDEN_MAIL_FROM is unset', () => {
    expect(sesStatements(resources)).toEqual([]);
    for (const name of ['identity', 'api']) {
      expect(routerEnv(resources, name)).not.toHaveProperty('MAIL_FROM');
    }
  });

  it('lets both routers send from the configured address only', () => {
    for (const name of ['identity', 'api']) {
      expect(routerEnv(mailResources, name)).toMatchObject({
        MAIL_FROM: 'Ampwarden <no-reply@Mail.Example.test>',
        MAIL_CONFIGURATION_SET: 'ampwarden-events',
      });
    }
    const statements = sesStatements(mailResources);
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.Action).toBe('ses:SendEmail');
      expect(statement.Condition).toEqual({
        StringEquals: { 'ses:FromAddress': 'no-reply@mail.example.test' },
      });
      const arns = JSON.stringify(statement.Resource);
      expect(arns).toContain(':identity/mail.example.test"');
      expect(arns).toContain(':identity/no-reply@mail.example.test');
      expect(arns).toContain(':configuration-set/ampwarden-events');
      expect(arns).not.toContain('*');
    }
  });

  it('fails the synth on a malformed sender, rather than deploying a broken mailer', () => {
    const outdir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-'));
    outdirs.push(outdir);
    const result = spawnSync(process.execPath, ['scripts/synth.mjs', outdir], {
      encoding: 'utf8',
      env: { ...process.env, AMPWARDEN_MAIL_FROM: 'not-an-address' },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('InvalidEmailAddressError');
  }, 120_000);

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
    const indexes = props.GlobalSecondaryIndexes as {
      IndexName: string;
      Projection: unknown;
    }[];
    expect(indexes.map((index) => index.IndexName)).toEqual(['gsi1', 'gsi2']);
    for (const index of indexes) {
      // Revocation reads non-key attributes from GSI1 (src/repositories/schema.ts).
      expect(index.Projection).toEqual({ ProjectionType: 'ALL' });
    }

    const keys = resources.filter(isTableKey);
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

    type Statement = { Action: string | string[]; Resource: unknown };
    const policies = resources.filter((r) => r.Type === 'AWS::IAM::Policy');
    const actions = (statement: Statement) => [statement.Action].flat();
    const tableStatementsOf = (policy: Resource) =>
      (policy.Properties?.PolicyDocument as { Statement?: Statement[] } | undefined)?.Statement ??
      [];
    const usesTable = (policy: Resource) =>
      tableStatementsOf(policy).some((st) => actions(st).some((a) => a.startsWith('dynamodb:')));

    const tablePolicies = policies.filter(usesTable);
    const roles = tablePolicies.map((policy) => JSON.stringify(policy.Properties?.Roles));
    expect(roles.filter((role) => role.includes('identitylambda'))).toHaveLength(1);
    expect(roles.filter((role) => role.includes('apilambda'))).toHaveLength(1);
    expect(tablePolicies).toHaveLength(2);

    for (const policy of tablePolicies) {
      const statements = tableStatementsOf(policy);
      for (const statement of statements.filter((st) =>
        actions(st).some((a) => a.startsWith('dynamodb:')),
      )) {
        // Scoped to the table and its indexes, never every table.
        const resource = JSON.stringify(statement.Resource);
        expect(resource).not.toBe('"*"');
        expect(resource).toMatch(/dataTable[0-9A-F]+Arn/);
        expect(actions(statement)).not.toContain('dynamodb:*');
      }
      // The table's customer managed key, without which reads and writes fail.
      const kms = statements.find((st) => actions(st).includes('kms:Decrypt'));
      expect(actions(kms!)).toEqual(expect.arrayContaining(['kms:GenerateDataKey*']));
      expect(JSON.stringify(kms!.Resource)).toMatch(/dataTableKey[0-9A-F]+Arn/);
    }
  });
});

const signingKey = () => {
  const keys = resources.filter(isSigningKey);
  expect(keys).toHaveLength(1);
  return keys[0]!;
};
/** IAM policy statements that mention the signing key, keyed by the role they attach to. */
const signingGrants = () => {
  const grants: Record<string, string[]> = {};
  for (const policy of resources.filter((r) => r.Type === 'AWS::IAM::Policy')) {
    const roles = JSON.stringify(policy.Properties?.Roles);
    const role = /(identity|api|icons)lambda/.exec(roles)?.[1] ?? roles;
    for (const statement of statementsOf(policy)) {
      if (!JSON.stringify(statement.Resource).includes('TokenSigningKey')) continue;
      expect(statement.Effect).toBe('Allow');
      (grants[role] ??= []).push(...actionsOf(statement));
    }
  }
  return grants;
};

describe('token signing key', () => {
  it('is an RSA_2048 SIGN_VERIFY key (RS256)', () => {
    expect(signingKey().Properties).toMatchObject({ KeySpec: 'RSA_2048', KeyUsage: 'SIGN_VERIFY' });
    // Asymmetric keys can't rotate automatically; CloudFormation rejects the property.
    expect(signingKey().Properties?.EnableKeyRotation).toBeUndefined();
  });

  it('lets identity sign, api only read the public key, and icons nothing', () => {
    const grants = signingGrants();
    expect(grants.identity?.toSorted()).toEqual(['kms:GetPublicKey', 'kms:Sign']);
    expect(grants.api).toEqual(['kms:GetPublicKey']);
    expect(Object.keys(grants).toSorted()).toEqual(['api', 'identity']);
  });

  it('denies kms:Sign in the key policy to every principal but the identity role', () => {
    const statements = statementsOf(signingKey());
    const deny = statements.find((st) => st.Sid === 'DenySignExceptTokenIssuer');
    expect(deny).toMatchObject({ Effect: 'Deny', Action: 'kms:Sign', Principal: { AWS: '*' } });
    const condition = deny?.Condition as { ArnNotEquals: Record<string, unknown> };
    expect(Object.keys(condition)).toEqual(['ArnNotEquals']);
    expect(JSON.stringify(condition.ArnNotEquals['aws:PrincipalArn'])).toMatch(
      /^\{"Fn::GetAtt":\["identitylambdaServiceRole[0-9A-F]+","Arn"\]\}$/,
    );
    // Apart from CDK's account-root statement (which delegates to IAM, where the Deny still
    // applies), no statement in the key policy allows Sign directly, by name or wildcard.
    const allows = statements.filter((st) => st.Effect === 'Allow');
    const root = allows.filter((st) => JSON.stringify(st.Principal).includes(':root'));
    expect(root).toHaveLength(1);
    for (const statement of allows.filter((st) => !root.includes(st))) {
      for (const action of actionsOf(statement)) {
        expect(action).not.toMatch(/^kms:(\*|Sign\*?)$/);
      }
    }
  });

  it('tells both routers the key, and icons nothing', () => {
    for (const name of ['identity', 'api']) {
      expect(JSON.stringify(routerEnv(resources, name).TOKEN_SIGNING_KEY_ID)).toMatch(
        /TokenSigningKey[0-9A-F]+/,
      );
    }
    expect(routerEnv(resources, 'icons')).not.toHaveProperty('TOKEN_SIGNING_KEY_ID');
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
      // Not a commit hash, as a manual redeploy may set it.
      env: { ...process.env, AWS_COMMIT_ID: 'HEAD' },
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
    const key = branchResources.find(isTableKey);
    expect(table?.DeletionPolicy).toBe('Retain');
    expect(table?.Properties?.DeletionProtectionEnabled).toBe(true);
    expect(key?.DeletionPolicy).toBe('Retain');
  });

  it('leaves GIT_HASH out when AWS_COMMIT_ID is not a commit hash', () => {
    const api = branchResources.find(
      (r) => r.Type === 'AWS::Lambda::Function' && friendlyName(r) === 'api',
    );
    expect(api).toBeDefined();
    const environment = api!.Properties?.Environment as
      { Variables?: Record<string, unknown> } | undefined;
    expect(environment?.Variables?.GIT_HASH).toBeUndefined();
  });

  it('lets a sandbox be torn down', () => {
    const table = resources.find((r) => r.Type === 'AWS::DynamoDB::Table') as
      (Resource & { DeletionPolicy?: string }) | undefined;
    expect(table?.DeletionPolicy).toBe('Delete');
    expect(table?.Properties?.DeletionProtectionEnabled).toBe(false);
    // CDK keeps keys by default; a sandbox's would linger and cost money.
    const key = resources.find(isTableKey) as (Resource & { DeletionPolicy?: string }) | undefined;
    expect(key?.DeletionPolicy).toBe('Delete');
    const tokenKey = resources.find(isSigningKey) as
      (Resource & { DeletionPolicy?: string }) | undefined;
    expect(tokenKey?.DeletionPolicy).toBe('Delete');
    expect(tokenKey?.Properties?.PendingWindowInDays).toBe(7);
  });

  it('retains the token signing key', () => {
    const key = branchResources.find(isSigningKey);
    expect(key?.DeletionPolicy).toBe('Retain');
  });
});
