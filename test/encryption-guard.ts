import {
  ENCRYPTION_EXEMPTION_TAG,
  ENCRYPTION_EXEMPTIONS,
  type EncryptionKeysSetting,
} from '../amplify/custom/encryption';

/**
 * The encryption-at-rest guard (#78, ADR 4). Given every resource of a synthesized backend, it
 * lists each one that stores data at rest without the key ADR 4 gives it. The synth test runs it
 * on the real backend for both `AMPWARDEN_ENCRYPTION_KEYS` settings; encryption-guard.test.ts
 * shows that it catches each kind of mistake.
 */

export type Resource = { Type: string; Properties?: Record<string, unknown> };

/** Logical ids, or cross-stack parameters named after them, of the two symmetric keys. */
const DATA_KEY = /TableKey[0-9A-F]{8}/;
const LOGS_KEY = /LogsKey[0-9A-F]{8}/;

/** Amplify's own deploy-time custom resource (branch deployments only). */
const AMPLIFY_DEPLOYMENT_FUNCTION = /^AmplifyBranchLinker/;

const refersTo = (value: unknown, key: RegExp) =>
  value !== undefined && key.test(JSON.stringify(value));

const isSymmetricKey = (r: Resource) =>
  r.Type === 'AWS::KMS::Key' &&
  [undefined, 'SYMMETRIC_DEFAULT'].includes(r.Properties?.KeySpec as string | undefined);

function exemption(id: string, r: Resource): string | undefined {
  const tags = r.Properties?.Tags;
  const list = Array.isArray(tags)
    ? (tags as { Key: string; Value: string }[])
    : Object.entries((tags ?? {}) as Record<string, string>).map(([Key, Value]) => ({
        Key,
        Value,
      }));
  const tag = list.find((t) => t.Key === ENCRYPTION_EXEMPTION_TAG)?.Value;
  if (tag !== undefined) {
    return tag;
  }
  if (r.Type === 'AWS::Lambda::Function' && AMPLIFY_DEPLOYMENT_FUNCTION.test(id)) {
    return 'amplify-deployment';
  }
  return undefined;
}

const hasEnvironment = (r: Resource) =>
  Object.keys(
    ((r.Properties?.Environment as { Variables?: object } | undefined)?.Variables ?? {}) as object,
  ).length > 0;

type Rule = (r: Resource) => string | undefined;

/** Customer managed: what each data-holding type must reference, and where. */
const customerManagedRules: Record<string, Rule> = {
  'AWS::DynamoDB::Table': (r) => {
    const sse = r.Properties?.SSESpecification as Record<string, unknown> | undefined;
    return sse?.SSEEnabled === true &&
      sse.SSEType === 'KMS' &&
      refersTo(sse.KMSMasterKeyId, DATA_KEY)
      ? undefined
      : 'table is not encrypted with the data key';
  },
  'AWS::DynamoDB::GlobalTable': (r) =>
    refersTo(r.Properties?.Replicas, DATA_KEY) ? undefined : 'global table lacks the data key',
  'AWS::S3::Bucket': (r) => {
    const rules =
      (
        r.Properties?.BucketEncryption as
          { ServerSideEncryptionConfiguration?: Record<string, unknown>[] } | undefined
      )?.ServerSideEncryptionConfiguration ?? [];
    const ok = rules.some((rule) => {
      const sse = rule.ServerSideEncryptionByDefault as Record<string, unknown> | undefined;
      return (
        String(sse?.SSEAlgorithm).startsWith('aws:kms') &&
        refersTo(sse?.KMSMasterKeyID, DATA_KEY) &&
        rule.BucketKeyEnabled === true
      );
    });
    return ok ? undefined : 'bucket is not SSE-KMS with the data key and a bucket key';
  },
  'AWS::Logs::LogGroup': (r) =>
    refersTo(r.Properties?.KmsKeyId, LOGS_KEY) ? undefined : 'log group lacks the logs key',
  'AWS::Lambda::Function': (r) =>
    !hasEnvironment(r) || refersTo(r.Properties?.KmsKeyArn, DATA_KEY)
      ? undefined
      : 'function environment is not encrypted with the data key',
  'AWS::Backup::BackupVault': (r) =>
    refersTo(r.Properties?.EncryptionKeyArn, DATA_KEY)
      ? undefined
      : 'backup vault lacks the data key',
  'AWS::Scheduler::Schedule': (r) =>
    refersTo(r.Properties?.KmsKeyArn, DATA_KEY) ? undefined : 'schedule lacks the data key',
  'AWS::SQS::Queue': (r) =>
    refersTo(r.Properties?.KmsMasterKeyId, DATA_KEY) ? undefined : 'queue lacks the data key',
  'AWS::SNS::Topic': (r) =>
    refersTo(r.Properties?.KmsMasterKeyId, DATA_KEY) ? undefined : 'topic lacks the data key',
  'AWS::SecretsManager::Secret': (r) =>
    refersTo(r.Properties?.KmsKeyId, DATA_KEY) ? undefined : 'secret lacks the data key',
  // CloudFormation can only create String parameters, which no customer managed key protects.
  // SecureString parameters are made in CDK custom resources with the data key instead.
  'AWS::SSM::Parameter': () => 'plain SSM parameter (use a SecureString with the data key)',
};

/** AWS managed: still encrypted at rest, with no symmetric customer managed key anywhere. */
const awsManagedRules: Record<string, Rule> = {
  'AWS::DynamoDB::Table': (r) =>
    (r.Properties?.SSESpecification as { SSEEnabled?: unknown } | undefined)?.SSEEnabled === true
      ? undefined
      : 'table does not use the AWS managed key',
  'AWS::S3::Bucket': (r) =>
    r.Properties?.BucketEncryption ? undefined : 'bucket has no default encryption',
  'AWS::SSM::Parameter': () => 'plain SSM parameter (use a SecureString)',
  'AWS::KMS::Key': (r) =>
    isSymmetricKey(r) ? 'symmetric key created with aws-managed' : undefined,
};

export interface Violation {
  id: string;
  type: string;
  problem: string;
}

/** Every encryption-at-rest problem in `resources` (logical id to resource) for `setting`. */
export function encryptionViolations(
  resources: Record<string, Resource>,
  setting: EncryptionKeysSetting,
): Violation[] {
  const violations: Violation[] = [];
  const rules = setting === 'customer-managed' ? customerManagedRules : awsManagedRules;
  for (const [id, r] of Object.entries(resources)) {
    const reason = exemption(id, r);
    if (reason !== undefined) {
      if (!(reason in ENCRYPTION_EXEMPTIONS)) {
        violations.push({ id, type: r.Type, problem: `unknown exemption "${reason}"` });
      }
      continue;
    }
    const problem = rules[r.Type]?.(r);
    if (problem) {
      violations.push({ id, type: r.Type, problem });
    }
    // The logs key serves CloudWatch Logs alone; nothing else may name it.
    if (
      setting === 'customer-managed' &&
      r.Type !== 'AWS::Logs::LogGroup' &&
      // Nested stacks only pass the key's ARN on to the log groups.
      r.Type !== 'AWS::CloudFormation::Stack' &&
      !LOGS_KEY.test(id) &&
      refersTo(r.Properties, LOGS_KEY) &&
      !isLogWriterPolicy(r)
    ) {
      violations.push({ id, type: r.Type, problem: 'uses the logs key outside a log group' });
    }
  }
  return violations;
}

/** The Lambda roles' permission to write to their own encrypted log groups, through Logs only. */
function isLogWriterPolicy(r: Resource): boolean {
  if (r.Type !== 'AWS::IAM::Policy') {
    return false;
  }
  const statements =
    (r.Properties?.PolicyDocument as { Statement?: Record<string, unknown>[] } | undefined)
      ?.Statement ?? [];
  return statements
    .filter((st) => refersTo(st.Resource, LOGS_KEY))
    .every((st) =>
      JSON.stringify(st.Condition ?? null).includes('"kms:ViaService":{"Fn::Join":["",["logs.'),
    );
}
