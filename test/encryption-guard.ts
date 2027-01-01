import {
  ENCRYPTION_EXEMPTION_TAG,
  ENCRYPTION_EXEMPTIONS,
  EXEMPTION_TYPES,
  LOG_WRITER_ACTIONS,
  type EncryptionExemption,
  type EncryptionKeysSetting,
} from '../amplify/custom/encryption';

/**
 * The encryption-at-rest guard (#78, ADR 4). Given every resource of a synthesized backend, it
 * lists each one that stores data at rest without the key ADR 4 gives it, and each resource type
 * it doesn't know, so a new kind of stored data can't pass unnoticed. The synth test runs it on
 * the real backend for both `AMPWARDEN_ENCRYPTION_KEYS` settings; encryption-guard.test.ts shows
 * that it catches each kind of mistake.
 */

export type Resource = { Type: string; Properties?: Record<string, unknown> };

/** One synthesized template: `root` is the top-level stack, the others are nested stacks. */
export interface Template {
  name: string;
  root: boolean;
  resources: Record<string, Resource>;
}

type KeyName = 'TableKey' | 'LogsKey';

/**
 * A reference to one of the two symmetric keys: a bare `Ref` or `Fn::GetAtt` to its logical id
 * in the data stack, or a bare `Ref` to the parameter CDK names after it when passing its ARN to
 * another nested stack. Nothing looser (an `Fn::If`, a key whose id merely contains the name).
 */
function isKeyRef(value: unknown, key: KeyName): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const own = new RegExp(`^${key}[0-9A-F]{8}$`);
  const param = new RegExp(
    `^referenceto\\w*dataNestedStack\\w*Outputs\\w*data${key}[0-9A-F]{8}Arn$`,
  );
  const entries = Object.entries(value);
  if (entries.length !== 1) {
    return false;
  }
  const [kind, target] = entries[0]!;
  if (kind === 'Ref' && typeof target === 'string') {
    return own.test(target) || param.test(target);
  }
  if (kind === 'Fn::GetAtt' && Array.isArray(target)) {
    return target.length === 2 && own.test(String(target[0])) && target[1] === 'Arn';
  }
  return false;
}

/** Anywhere in `value`, loosely: used only to find stray uses of the logs key. */
const mentions = (value: unknown, key: KeyName) =>
  value !== undefined && new RegExp(`${key}[0-9A-F]{8}`).test(JSON.stringify(value));

const isSymmetricKey = (r: Resource) =>
  r.Type === 'AWS::KMS::Key' &&
  [undefined, 'SYMMETRIC_DEFAULT'].includes(r.Properties?.KeySpec as string | undefined);

/** Amplify's own deploy-time custom resource, in the root stack of branch deployments only. */
const AMPLIFY_DEPLOYMENT_FUNCTIONS = [
  /^AmplifyBranchLinkerCustomResourceLambda[0-9A-F]{8}$/,
  /^AmplifyBranchLinkerCustomResourceProviderframeworkonEvent[0-9A-F]{8}$/,
];

function tagValue(r: Resource): string | undefined {
  const tags = r.Properties?.Tags;
  const list = Array.isArray(tags)
    ? (tags as { Key: string; Value: string }[])
    : Object.entries((tags ?? {}) as Record<string, string>).map(([Key, Value]) => ({
        Key,
        Value,
      }));
  return list.find((t) => t.Key === ENCRYPTION_EXEMPTION_TAG)?.Value;
}

/** The exemption that applies, or a problem with the exemption the resource claims. */
function exemption(
  template: Template,
  id: string,
  r: Resource,
): { reason?: EncryptionExemption; problem?: string } {
  if (
    template.root &&
    r.Type === 'AWS::Lambda::Function' &&
    AMPLIFY_DEPLOYMENT_FUNCTIONS.some((pattern) => pattern.test(id))
  ) {
    return { reason: 'amplify-deployment' };
  }
  const tag = tagValue(r);
  if (tag === undefined) {
    return {};
  }
  if (!(tag in ENCRYPTION_EXEMPTIONS)) {
    return { problem: `unknown exemption "${tag}"` };
  }
  const reason = tag as EncryptionExemption;
  if (!EXEMPTION_TYPES[reason].includes(r.Type)) {
    return { problem: `exemption "${tag}" doesn't apply to ${r.Type}` };
  }
  return { reason };
}

/** Types that hold no data at rest. Anything neither here nor in the rules fails the guard. */
const STATELESS_TYPES = new Set([
  'AWS::CDK::Metadata',
  'AWS::CloudFormation::Stack',
  'AWS::IAM::Role',
  'AWS::IAM::Policy',
  'AWS::IAM::ManagedPolicy',
  'AWS::KMS::Alias',
  'AWS::Lambda::Permission',
  'AWS::ApiGatewayV2::Api',
  'AWS::ApiGatewayV2::Stage',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Route',
]);
const isStateless = (type: string) => STATELESS_TYPES.has(type) || type.startsWith('Custom::');

type Rule = (r: Resource, template: Template) => string | undefined;

const hasEnvironment = (r: Resource) =>
  Object.keys(
    ((r.Properties?.Environment as { Variables?: object } | undefined)?.Variables ?? {}) as object,
  ).length > 0;

/** A function's logs go to a log group in its own template, which the log group rule checks. */
function logsToCheckedGroup(r: Resource, template: Template): boolean {
  const ref = (r.Properties?.LoggingConfig as { LogGroup?: { Ref?: string } } | undefined)?.LogGroup
    ?.Ref;
  return ref !== undefined && template.resources[ref]?.Type === 'AWS::Logs::LogGroup';
}

const bucketRules = (r: Resource) =>
  (
    r.Properties?.BucketEncryption as
      { ServerSideEncryptionConfiguration?: Record<string, unknown>[] } | undefined
  )?.ServerSideEncryptionConfiguration ?? [];

/** Customer managed: what each data-holding type must reference, and where. */
const customerManagedRules: Record<string, Rule> = {
  'AWS::KMS::Key': () => undefined,
  'AWS::DynamoDB::Table': (r) => {
    const sse = r.Properties?.SSESpecification as Record<string, unknown> | undefined;
    return sse?.SSEEnabled === true &&
      sse.SSEType === 'KMS' &&
      isKeyRef(sse.KMSMasterKeyId, 'TableKey')
      ? undefined
      : 'table is not encrypted with the data key';
  },
  'AWS::DynamoDB::GlobalTable': (r) => {
    const replicas = (r.Properties?.Replicas ?? []) as {
      SSESpecification?: { KMSMasterKeyId?: unknown };
    }[];
    return replicas.length > 0 &&
      replicas.every((rep) => isKeyRef(rep.SSESpecification?.KMSMasterKeyId, 'TableKey'))
      ? undefined
      : 'global table lacks the data key';
  },
  'AWS::S3::Bucket': (r) => {
    const ok = bucketRules(r).some((rule) => {
      const sse = rule.ServerSideEncryptionByDefault as Record<string, unknown> | undefined;
      return (
        String(sse?.SSEAlgorithm).startsWith('aws:kms') &&
        isKeyRef(sse?.KMSMasterKeyID, 'TableKey') &&
        rule.BucketKeyEnabled === true
      );
    });
    return ok ? undefined : 'bucket is not SSE-KMS with the data key and a bucket key';
  },
  'AWS::Logs::LogGroup': (r) =>
    isKeyRef(r.Properties?.KmsKeyId, 'LogsKey') ? undefined : 'log group lacks the logs key',
  'AWS::Lambda::Function': (r, template) => {
    if (hasEnvironment(r) && !isKeyRef(r.Properties?.KmsKeyArn, 'TableKey')) {
      return 'function environment is not encrypted with the data key';
    }
    return logsToCheckedGroup(r, template)
      ? undefined
      : "function doesn't log to an explicit, encrypted log group";
  },
  'AWS::Backup::BackupVault': (r) =>
    isKeyRef(r.Properties?.EncryptionKeyArn, 'TableKey')
      ? undefined
      : 'backup vault lacks the data key',
  'AWS::Scheduler::Schedule': (r) =>
    isKeyRef(r.Properties?.KmsKeyArn, 'TableKey') ? undefined : 'schedule lacks the data key',
  'AWS::SQS::Queue': (r) =>
    isKeyRef(r.Properties?.KmsMasterKeyId, 'TableKey') ? undefined : 'queue lacks the data key',
  'AWS::SNS::Topic': (r) =>
    isKeyRef(r.Properties?.KmsMasterKeyId, 'TableKey') ? undefined : 'topic lacks the data key',
  'AWS::SecretsManager::Secret': (r) =>
    isKeyRef(r.Properties?.KmsKeyId, 'TableKey') ? undefined : 'secret lacks the data key',
  // CloudFormation can only create String parameters, which no customer managed key protects.
  // SecureString parameters are made in CDK custom resources with the data key instead.
  'AWS::SSM::Parameter': () => 'plain SSM parameter (use a SecureString with the data key)',
};

/** AWS managed: still encrypted at rest, with no symmetric customer managed key anywhere. */
const awsManagedRules: Record<string, Rule> = {
  'AWS::KMS::Key': (r) =>
    isSymmetricKey(r) ? 'symmetric key created with aws-managed' : undefined,
  'AWS::DynamoDB::Table': (r) =>
    (r.Properties?.SSESpecification as { SSEEnabled?: unknown } | undefined)?.SSEEnabled === true
      ? undefined
      : 'table does not use the AWS managed key',
  'AWS::S3::Bucket': (r) =>
    bucketRules(r).some(
      (rule) =>
        typeof (rule.ServerSideEncryptionByDefault as { SSEAlgorithm?: unknown } | undefined)
          ?.SSEAlgorithm === 'string',
    )
      ? undefined
      : 'bucket has no default encryption',
  // Always encrypted at rest with each service's own key.
  'AWS::Logs::LogGroup': () => undefined,
  'AWS::Lambda::Function': () => undefined,
  'AWS::Backup::BackupVault': () => undefined,
  'AWS::Scheduler::Schedule': () => undefined,
  'AWS::SQS::Queue': () => undefined,
  'AWS::DynamoDB::GlobalTable': () => undefined,
  'AWS::SecretsManager::Secret': () => undefined,
  'AWS::SNS::Topic': (r) =>
    r.Properties?.KmsMasterKeyId ? undefined : 'topic is not encrypted (use alias/aws/sns)',
  'AWS::SSM::Parameter': () => 'plain SSM parameter (use a SecureString)',
};

export interface Violation {
  id: string;
  type: string;
  problem: string;
}

/** Every encryption-at-rest problem in `templates` for `setting`. */
export function encryptionViolations(
  templates: Template[],
  setting: EncryptionKeysSetting,
): Violation[] {
  const violations: Violation[] = [];
  const rules = setting === 'customer-managed' ? customerManagedRules : awsManagedRules;
  for (const template of templates) {
    for (const [logicalId, r] of Object.entries(template.resources)) {
      const id = `${template.name}/${logicalId}`;
      const add = (problem: string) => violations.push({ id, type: r.Type, problem });

      // Checked before exemptions: no exemption lets anything use the logs key.
      if (
        setting === 'customer-managed' &&
        r.Type !== 'AWS::Logs::LogGroup' &&
        r.Type !== 'AWS::KMS::Key' &&
        // Nested stacks only pass the key's ARN on to the log groups.
        r.Type !== 'AWS::CloudFormation::Stack' &&
        mentions(r.Properties, 'LogsKey') &&
        !isLogWriterPolicy(r)
      ) {
        add('uses the logs key outside a log group');
      }
      if (r.Type === 'AWS::IAM::Policy' && grantsKmsOnEverything(r)) {
        add('grants KMS actions on every key');
      }

      const { reason, problem: exemptionProblem } = exemption(template, logicalId, r);
      if (exemptionProblem) {
        add(exemptionProblem);
        continue;
      }
      if (reason) {
        continue;
      }
      const rule = rules[r.Type];
      if (rule) {
        const problem = rule(r, template);
        if (problem) {
          add(problem);
        }
      } else if (!isStateless(r.Type)) {
        add(`unclassified resource type ${r.Type}: add an encryption rule or list it as stateless`);
      }
    }
  }
  return violations;
}

type IamStatement = { Effect?: string; Action?: unknown; Resource?: unknown; Condition?: unknown };

const statementsOf = (r: Resource) =>
  (r.Properties?.PolicyDocument as { Statement?: IamStatement[] } | undefined)?.Statement ?? [];

const actionsOf = (st: IamStatement) => [st.Action].flat().map(String);

function grantsKmsOnEverything(r: Resource): boolean {
  return statementsOf(r).some(
    (st) =>
      st.Effect !== 'Deny' &&
      [st.Resource].flat().includes('*') &&
      actionsOf(st).some((a) => a.startsWith('kms:') || a === '*'),
  );
}

const LOGS_VIA_SERVICE =
  /^\{"Fn::Join":\["",\["logs\.",\{"Ref":"AWS::Region"\},"\.amazonaws\.com"\]\]\}$/;

/**
 * The Lambda roles' permission to write to their own encrypted log group: exactly the actions
 * the Logs docs list, through Logs only, for one log group.
 */
function isLogWriterPolicy(r: Resource): boolean {
  if (r.Type !== 'AWS::IAM::Policy') {
    return false;
  }
  return statementsOf(r)
    .filter((st) => mentions(st, 'LogsKey'))
    .every((st) => {
      const condition = st.Condition as
        { StringEquals?: Record<string, unknown>; ArnEquals?: Record<string, unknown> } | undefined;
      const via = JSON.stringify(condition?.StringEquals?.['kms:ViaService'] ?? null);
      return (
        st.Effect === 'Allow' &&
        isKeyRef(st.Resource, 'LogsKey') &&
        JSON.stringify(actionsOf(st).toSorted()) ===
          JSON.stringify(LOG_WRITER_ACTIONS.toSorted()) &&
        LOGS_VIA_SERVICE.test(via) &&
        condition?.ArnEquals?.['kms:EncryptionContext:aws:logs:arn'] !== undefined
      );
    });
}

/** Turns a synthesized assembly's template files into the guard's input. */
export function templatesOf(
  files: { name: string; template: { Resources?: Record<string, Resource> } }[],
): Template[] {
  return files.map(({ name, template }) => ({
    name,
    root: !name.includes('.nested.'),
    resources: template.Resources ?? {},
  }));
}
