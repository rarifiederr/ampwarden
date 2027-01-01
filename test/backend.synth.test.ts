import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOG_WRITER_ACTIONS } from '../amplify/custom/encryption';
import {
  encryptionViolations,
  templatesOf,
  type Template as GuardTemplate,
} from './encryption-guard';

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
let awsManagedById: Record<string, Resource> = {};
let guardTemplates: GuardTemplate[] = [];
let awsManagedGuardTemplates: GuardTemplate[] = [];

type Template = { Resources?: Record<string, Resource> };

/** Synthesizes the backend with the given extra environment and returns its named templates. */
function synthNamed(
  env: Record<string, string | undefined>,
): { name: string; template: Template }[] {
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
    .map((file) => ({
      name: file,
      template: JSON.parse(readFileSync(join(outdir, file), 'utf8')) as Template,
    }));
}

const synth = (env: Record<string, string | undefined>): Template[] =>
  synthNamed(env).map((named) => named.template);

const allResources = (templates: Template[]) =>
  templates.flatMap((t) => Object.values(t.Resources ?? {}));

beforeAll(() => {
  const noMail = { AMPWARDEN_MAIL_FROM: undefined, AMPWARDEN_MAIL_CONFIGURATION_SET: undefined };
  // As Amplify Hosting sets it in a branch build.
  const named = synthNamed({ ...noMail, AWS_COMMIT_ID: COMMIT_ID });
  guardTemplates = templatesOf(named);
  const templates = named.map((n) => n.template);
  resourcesById = Object.assign({}, ...templates.map((t) => t.Resources ?? {}));
  resources = allResources(templates);
  const awsManaged = synthNamed({ ...noMail, AMPWARDEN_ENCRYPTION_KEYS: 'aws-managed' });
  awsManagedGuardTemplates = templatesOf(awsManaged);
  awsManagedById = Object.assign({}, ...awsManaged.map((n) => n.template.Resources ?? {}));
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

    // The data key (still the table key from #8) and the logs key (#78).
    const keys = resources.filter((r) => r.Type === 'AWS::KMS::Key');
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(key.Properties?.EnableKeyRotation).toBe(true);
    }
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
    const statementsOf = (policy: Resource) =>
      (policy.Properties?.PolicyDocument as { Statement?: Statement[] } | undefined)?.Statement ??
      [];
    const usesTable = (policy: Resource) =>
      statementsOf(policy).some((st) => actions(st).some((a) => a.startsWith('dynamodb:')));

    const tablePolicies = policies.filter(usesTable);
    const roles = tablePolicies.map((policy) => JSON.stringify(policy.Properties?.Roles));
    expect(roles.filter((role) => role.includes('identitylambda'))).toHaveLength(1);
    expect(roles.filter((role) => role.includes('apilambda'))).toHaveLength(1);
    expect(tablePolicies).toHaveLength(2);

    for (const policy of tablePolicies) {
      const statements = statementsOf(policy);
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
      // (The role's other KMS statement is for its log group, on the logs key.)
      const kms = statements.find(
        (st) => actions(st).includes('kms:Decrypt') && /TableKey/.test(JSON.stringify(st.Resource)),
      );
      expect(actions(kms!)).toEqual(expect.arrayContaining(['kms:GenerateDataKey*']));
      expect(JSON.stringify(kms!.Resource)).toMatch(/dataTableKey[0-9A-F]+Arn/);
    }
  });
});

type KeyStatement = {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Principal?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};
const keyNamed = (name: string) => {
  const entry = Object.entries(resourcesById).find(
    ([id, r]) => r.Type === 'AWS::KMS::Key' && id.startsWith(name),
  );
  if (!entry) {
    throw new Error(`no key named ${name}`);
  }
  return entry[1];
};
const keyStatements = (key: Resource) =>
  (key.Properties!.KeyPolicy as { Statement: KeyStatement[] }).Statement;
const lambdas = () =>
  Object.values(resourcesById).filter(
    (r) =>
      r.Type === 'AWS::Lambda::Function' &&
      ['identity', 'api', 'icons'].includes(friendlyName(r) ?? ''),
  );

describe('encryption at rest (ADR 4)', () => {
  it('passes the guard with the default setting', () => {
    expect(encryptionViolations(guardTemplates, 'customer-managed')).toEqual([]);
  });

  it('passes the guard with aws-managed: no symmetric keys, everything still encrypted', () => {
    expect(encryptionViolations(awsManagedGuardTemplates, 'aws-managed')).toEqual([]);
    expect(Object.values(awsManagedById).filter((r) => r.Type === 'AWS::KMS::Key')).toEqual([]);
    const table = Object.values(awsManagedById).find((r) => r.Type === 'AWS::DynamoDB::Table');
    expect(table?.Properties?.SSESpecification).toEqual({ SSEEnabled: true });
    for (const r of Object.values(awsManagedById)) {
      expect(r.Properties?.KmsKeyArn).toBeUndefined();
      expect(r.Properties?.KmsKeyId).toBeUndefined();
    }
  });

  it('keeps the table key from #8 as the data key, so CloudFormation does not replace it', () => {
    // Pinned on purpose: a new logical id would make CloudFormation replace the key, and the
    // table's encryption with it.
    expect(resourcesById.TableKeyF581D96F?.Type).toBe('AWS::KMS::Key');
    const table = Object.values(resourcesById).find((r) => r.Type === 'AWS::DynamoDB::Table');
    expect(table?.Properties?.SSESpecification).toMatchObject({
      KMSMasterKeyId: { 'Fn::GetAtt': ['TableKeyF581D96F', 'Arn'] },
    });
  });

  it('lets callers use the data key only through DynamoDB and Lambda, and only AWS resources get grants', () => {
    const statements = keyStatements(keyNamed('TableKey'));
    // Exactly: the account root (key administration) and two Denies.
    expect(statements.map((st) => st.Sid ?? st.Effect)).toEqual([
      'Allow',
      'DenyUseOutsideIntendedServices',
      'DenyGrantsExceptForAwsResources',
    ]);
    expect(JSON.stringify(statements[0]!.Principal)).toContain(':root');
    expect(statements[1]).toMatchObject({
      Effect: 'Deny',
      Principal: { AWS: '*' },
      Action: ['kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*'],
      Condition: { BoolIfExists: { 'aws:PrincipalIsAWSService': 'false' } },
    });
    const services = JSON.stringify(statements[1]!.Condition!.StringNotEquals!['kms:ViaService']);
    expect(services).toContain('"dynamodb."');
    expect(services).toContain('"lambda."');
    expect((services.match(/amazonaws\.com/g) ?? []).length).toBe(2);
    expect(statements[2]).toMatchObject({
      Effect: 'Deny',
      Principal: { AWS: '*' },
      Action: 'kms:CreateGrant',
      Condition: { Bool: { 'kms:GrantIsForAWSResource': 'false' } },
    });
  });

  it("names the data key only in the identity and api roles' table grants", () => {
    const users = Object.values(resourcesById).filter(
      (r) =>
        r.Type === 'AWS::IAM::Policy' && /TableKey[0-9A-F]{8}/.test(JSON.stringify(r.Properties)),
    );
    const roles = users.map((p) => JSON.stringify(p.Properties?.Roles));
    expect(roles).toHaveLength(2);
    expect(roles.some((r) => r.includes('identitylambda'))).toBe(true);
    expect(roles.some((r) => r.includes('apilambda'))).toBe(true);
  });

  it("lets only CloudWatch Logs, for exactly this deployment's log groups, use the logs key", () => {
    const statements = keyStatements(keyNamed('LogsKey'));
    expect(statements.map((st) => st.Sid ?? st.Effect)).toEqual([
      'Allow',
      'AllowCloudWatchLogs',
      'DenyUseOutsideLogGroups',
      'DenyGrantsExceptForAwsResources',
    ]);
    const allow = statements[1]!;
    const deny = statements[2]!;
    const groups = allow.Condition?.ArnEquals?.['kms:EncryptionContext:aws:logs:arn'] as unknown[];
    expect(JSON.stringify(allow.Principal)).toContain('"logs."');
    expect(groups).toHaveLength(3);
    for (const [i, name] of ['identity', 'api', 'icons'].entries()) {
      expect(JSON.stringify(groups[i])).toMatch(
        new RegExp(
          `:log-group:/ampwarden/amplify-ampwarden-local-sandbox-[0-9a-f]+/${name}"\\]\\]\\}$`,
        ),
      );
    }
    expect(deny.Condition?.ArnNotEquals?.['kms:EncryptionContext:aws:logs:arn']).toEqual(groups);
  });

  it('names every router log group under the deployment prefix and encrypts it', () => {
    const groups = Object.values(resourcesById).filter((r) => r.Type === 'AWS::Logs::LogGroup');
    const names = groups.map((g) => String(g.Properties?.LogGroupName)).toSorted();
    expect(names).toHaveLength(3);
    const stack = /^\/ampwarden\/(amplify-ampwarden-local-sandbox-[0-9a-f]+)\//.exec(
      names[0]!,
    )?.[1];
    expect(names).toEqual(['api', 'icons', 'identity'].map((n) => `/ampwarden/${stack}/${n}`));
    expect(lambdas()).toHaveLength(3);
    for (const fn of lambdas()) {
      expect(JSON.stringify(fn.Properties?.KmsKeyArn)).toMatch(/dataTableKey[0-9A-F]{8}Arn/);
    }
  });

  it('lets each router write to its encrypted log group through Logs only', () => {
    const policies = Object.values(resourcesById).filter((r) => r.Type === 'AWS::IAM::Policy');
    const writers = policies.flatMap((p) =>
      (
        (p.Properties!.PolicyDocument as { Statement?: (KeyStatement & { Resource: unknown })[] })
          .Statement ?? []
      ).filter((st) => /LogsKey[0-9A-F]{8}/.test(JSON.stringify(st.Resource))),
    );
    expect(writers).toHaveLength(3);
    for (const st of writers) {
      expect(st.Action).toEqual(LOG_WRITER_ACTIONS);
      expect(JSON.stringify(st.Condition?.StringEquals?.['kms:ViaService'])).toContain('"logs."');
      // Each role only for its own log group.
      expect(
        JSON.stringify(st.Condition?.ArnEquals?.['kms:EncryptionContext:aws:logs:arn']),
      ).toMatch(
        /:log-group:\/ampwarden\/amplify-ampwarden-local-sandbox-[0-9a-f]+\/(identity|api|icons)"\]\]\}$/,
      );
    }
  });

  it('fails the synth on an unknown AMPWARDEN_ENCRYPTION_KEYS value', () => {
    const outdir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-'));
    outdirs.push(outdir);
    const result = spawnSync(process.execPath, ['scripts/synth.mjs', outdir], {
      encoding: 'utf8',
      env: { ...process.env, AMPWARDEN_ENCRYPTION_KEYS: 'none' },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('AMPWARDEN_ENCRYPTION_KEYS must be');
  }, 120_000);
});

// The synth above is a sandbox; branch deployments must keep their data.
describe('synthesized branch backend', () => {
  let branchDir: string;
  let branchResources: (Resource & { DeletionPolicy?: string })[] = [];
  let branchById: Record<string, Resource> = {};
  let branchGuardTemplates: GuardTemplate[] = [];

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
    const named = readdirSync(branchDir)
      .filter((file) => file.endsWith('.template.json'))
      .map((file) => ({
        name: file,
        template: JSON.parse(readFileSync(join(branchDir, file), 'utf8')) as {
          Resources?: Record<string, Resource & { DeletionPolicy?: string }>;
        },
      }));
    branchGuardTemplates = templatesOf(named);
    const templates = named.map((n) => n.template);
    branchById = Object.assign({}, ...templates.map((t) => t.Resources ?? {}));
    branchResources = templates.flatMap((t) => Object.values(t.Resources ?? {}));
  }, 180_000);

  afterAll(() => {
    rmSync(branchDir, { recursive: true, force: true });
  });

  it('retains the table and its key and turns on deletion protection', () => {
    const table = branchResources.find((r) => r.Type === 'AWS::DynamoDB::Table');
    const keys = branchResources.filter((r) => r.Type === 'AWS::KMS::Key');
    expect(table?.DeletionPolicy).toBe('Retain');
    expect(table?.Properties?.DeletionProtectionEnabled).toBe(true);
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(key.DeletionPolicy).toBe('Retain');
    }
  });

  it("passes the encryption guard, exempting only Amplify's branch linker", () => {
    expect(encryptionViolations(branchGuardTemplates, 'customer-managed')).toEqual([]);
    const unencrypted = Object.entries(branchById).filter(
      ([, r]) =>
        r.Type === 'AWS::Lambda::Function' &&
        r.Properties?.Environment !== undefined &&
        r.Properties.KmsKeyArn === undefined,
    );
    expect(unencrypted.map(([id]) => id)).toEqual([
      expect.stringMatching(/^AmplifyBranchLinkerCustomResourceProviderframeworkonEvent/),
    ]);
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
    const keys = resources.filter((r) => r.Type === 'AWS::KMS::Key') as (Resource & {
      DeletionPolicy?: string;
    })[];
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(key.DeletionPolicy).toBe('Delete');
    }
  });
});
