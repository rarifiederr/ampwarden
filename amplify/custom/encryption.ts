import { Aws, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { Effect, PolicyStatement, AnyPrincipal, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import { Key } from 'aws-cdk-lib/aws-kms';
import type { CfnFunction, IFunction } from 'aws-cdk-lib/aws-lambda';
import type { CfnLogGroup } from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

/**
 * Encryption at rest (ADR 4, docs/encryption.md).
 *
 * `AMPWARDEN_ENCRYPTION_KEYS` is a per-deployment setting, read when the backend is synthesized:
 *
 * - `customer-managed` (default): two symmetric customer managed keys. The data key (the table key
 *   from #8, construct id `TableKey`) encrypts the table and Lambda environment variables, and
 *   later S3 files, SecureString parameters, TOTP secrets, Scheduler payloads and the backup
 *   vault. The logs key encrypts CloudWatch Logs only.
 * - `aws-managed`: no symmetric keys; every resource uses its service's AWS managed key.
 *
 * Pick before the first deploy: switching later needs the migration in docs/encryption.md. The
 * cost versus security trade-off is explained there and in the README.
 */
export type EncryptionKeysSetting = 'customer-managed' | 'aws-managed';

export const ENCRYPTION_KEYS_ENV = 'AMPWARDEN_ENCRYPTION_KEYS';

export function encryptionKeysFromEnv(env: NodeJS.ProcessEnv = process.env): EncryptionKeysSetting {
  const value = env[ENCRYPTION_KEYS_ENV]?.trim().toLowerCase();
  if (!value) {
    return 'customer-managed';
  }
  if (value === 'customer-managed' || value === 'aws-managed') {
    return value;
  }
  throw new Error(`${ENCRYPTION_KEYS_ENV} must be customer-managed or aws-managed.`);
}

/**
 * Tag that marks a resource as an exemption from the customer managed key rule. The value must
 * be one of `ENCRYPTION_EXEMPTIONS`, each of which ADR 4 explains; the synth guard rejects any
 * other value.
 */
export const ENCRYPTION_EXEMPTION_TAG = 'ampwarden:encryption-exemption';

export const ENCRYPTION_EXEMPTIONS = {
  /** Buckets holding only content CloudFront serves publicly (web vault build, icon cache). */
  'public-content': 'Only public content, served by CloudFront to anyone',
  /**
   * Amplify's own deploy-time custom resource Lambdas (the branch linker). Their environment
   * holds only another function's ARN. The guard recognizes them by logical id, not by tag.
   */
  'amplify-deployment': "Amplify's deploy-time custom resource; its environment holds no data",
} as const;

export type EncryptionExemption = keyof typeof ENCRYPTION_EXEMPTIONS;

/** Services allowed to use the data key on a caller's behalf. Add one when a new service uses it. */
const DATA_KEY_SERVICES = ['dynamodb', 'lambda'] as const;

const CRYPTO_ACTIONS = ['kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*'];

export interface Keys {
  setting: EncryptionKeysSetting;
  /** Undefined with `aws-managed`. */
  dataKey?: Key;
  /** Undefined with `aws-managed`. */
  logsKey?: Key;
}

export interface KeysOptions {
  setting: EncryptionKeysSetting;
  /** Retain keys if the stack is deleted (everything but sandboxes). */
  retain: boolean;
  /** Prefix of this deployment's log group names, from `logGroupPrefix()`. */
  logGroupPrefix: string;
}

/** Log groups are named `/ampwarden/<root stack name>/<function>`, so the logs key can name them. */
export function logGroupPrefix(stackName: string): string {
  return `/ampwarden/${stackName}/`;
}

/**
 * Creates the data and logs keys in `stack` (the data stack). The data key keeps the construct
 * id `TableKey` it had in #8, so CloudFormation updates that key in place instead of replacing it.
 */
export function defineKeys(stack: Stack, options: KeysOptions): Keys {
  if (options.setting === 'aws-managed') {
    return { setting: options.setting };
  }
  const removalPolicy = options.retain ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

  const dataKey = new Key(stack, 'TableKey', {
    description: 'Ampwarden data at rest: table, Lambda environment, files and secrets',
    enableKeyRotation: true,
    removalPolicy,
  });
  // Callers can use the data key only through the services that store data with it, never by
  // calling KMS directly. AWS services acting as themselves (DynamoDB's own grant for background
  // work, for example) carry no kms:ViaService, so they are left out of the Deny.
  dataKey.addToResourcePolicy(
    new PolicyStatement({
      sid: 'DenyUseOutsideIntendedServices',
      effect: Effect.DENY,
      principals: [new AnyPrincipal()],
      actions: CRYPTO_ACTIONS,
      resources: ['*'],
      conditions: {
        StringNotEquals: {
          'kms:ViaService': DATA_KEY_SERVICES.map((s) => `${s}.${Aws.REGION}.amazonaws.com`),
        },
        Bool: { 'aws:PrincipalIsAWSService': 'false' },
      },
    }),
  );

  const logsKey = new Key(stack, 'LogsKey', {
    description: 'Ampwarden CloudWatch Logs encryption',
    enableKeyRotation: true,
    removalPolicy,
  });
  const logGroups = `arn:${Aws.PARTITION}:logs:${Aws.REGION}:${Aws.ACCOUNT_ID}:log-group:${options.logGroupPrefix}*`;
  // From "Encrypt log data in CloudWatch Logs using AWS KMS": the Logs service principal, limited
  // by encryption context to this deployment's log groups.
  logsKey.addToResourcePolicy(
    new PolicyStatement({
      sid: 'AllowCloudWatchLogs',
      effect: Effect.ALLOW,
      principals: [new ServicePrincipal(`logs.${Aws.REGION}.amazonaws.com`)],
      actions: [...CRYPTO_ACTIONS, 'kms:Describe*'],
      resources: ['*'],
      conditions: { ArnLike: { 'kms:EncryptionContext:aws:logs:arn': logGroups } },
    }),
  );
  // Nobody, the account's own administrators included, can use it for anything but those log
  // groups. The log group ARN is in the encryption context of every call Logs makes.
  logsKey.addToResourcePolicy(
    new PolicyStatement({
      sid: 'DenyUseOutsideLogGroups',
      effect: Effect.DENY,
      principals: [new AnyPrincipal()],
      actions: CRYPTO_ACTIONS,
      resources: ['*'],
      conditions: { ArnNotLike: { 'kms:EncryptionContext:aws:logs:arn': logGroups } },
    }),
  );

  return { setting: options.setting, dataKey, logsKey };
}

interface EncryptedFunction {
  resources: {
    lambda: IFunction;
    cfnResources: { cfnFunction: CfnFunction };
  };
}

/**
 * For each Amplify function: names its log group under the deployment's prefix and encrypts it
 * with the logs key, and encrypts its environment variables with the data key. Lambda needs no
 * role permission for its environment (it uses a grant made at deploy time); writing to a log
 * group with a customer managed key goes through Logs on the role's behalf, so the role gets
 * that, through Logs only.
 */
export function encryptFunctions(
  functions: Record<string, EncryptedFunction>,
  keys: Keys,
  prefix: string,
): void {
  for (const [name, fn] of Object.entries(functions)) {
    const logGroup = findLogGroup(fn.resources.lambda, name);
    logGroup.logGroupName = `${prefix}${name}`;
    if (!keys.dataKey || !keys.logsKey) {
      continue;
    }
    logGroup.kmsKeyId = keys.logsKey.keyArn;
    fn.resources.cfnResources.cfnFunction.kmsKeyArn = keys.dataKey.keyArn;
    fn.resources.lambda.addToRolePolicy(logWriter(keys.logsKey));
  }
}

function logWriter(key: IKey): PolicyStatement {
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ['kms:Encrypt', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
    resources: [key.keyArn],
    conditions: { StringEquals: { 'kms:ViaService': `logs.${Aws.REGION}.amazonaws.com` } },
  });
}

/** Amplify's defineFunction puts `<name>-log-group` next to `<name>-lambda`. */
function findLogGroup(lambda: IFunction, name: string): CfnLogGroup {
  const scope: Construct | undefined = lambda.node.scope;
  const group = scope?.node.tryFindChild(`${name}-log-group`);
  const cfn = group?.node.defaultChild as CfnLogGroup | undefined;
  if (!cfn || cfn.cfnResourceType !== 'AWS::Logs::LogGroup') {
    throw new Error(`No log group found for the ${name} function; has Amplify renamed it?`);
  }
  return cfn;
}

/** The root stack's name, which Amplify sets from the backend identifier at synth time. */
export function rootStackName(scope: Construct): string {
  let stack = Stack.of(scope);
  while (stack.nestedStackParent) {
    stack = stack.nestedStackParent;
  }
  return stack.stackName;
}
