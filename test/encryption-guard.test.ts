import { App, Stack } from 'aws-cdk-lib';
import {
  type CfnFunction,
  Code,
  Function as LambdaFunction,
  Runtime,
} from 'aws-cdk-lib/aws-lambda';
import { describe, expect, it } from 'vitest';
import {
  ENCRYPTION_EXEMPTION_TAG,
  ENCRYPTION_EXEMPTIONS,
  LOG_WRITER_ACTIONS,
  encryptFunctions,
  encryptionKeysFromEnv,
  logGroupName,
} from '../amplify/custom/encryption';
import { encryptionViolations, type Template } from './encryption-guard';

// References as the synthesized templates write them: a GetAtt in the data stack, a
// cross-stack parameter named after the key elsewhere.
const dataKey = { 'Fn::GetAtt': ['TableKeyF581D96F', 'Arn'] };
const param = (key: string) => ({
  Ref: `referencetoamplifyx1dataNestedStackdataNestedStackResourceAB7332B9Outputsamplifyx1data${key}Arn`,
});
const dataKeyParam = param('TableKey0261CAD1');
const logsKey = param('LogsKeyE93236DE');
const logsVia = { 'Fn::Join': ['', ['logs.', { Ref: 'AWS::Region' }, '.amazonaws.com']] };

const logWriter = (overrides: Record<string, unknown> = {}) => ({
  Effect: 'Allow',
  Action: LOG_WRITER_ACTIONS,
  Resource: logsKey,
  Condition: {
    StringEquals: { 'kms:ViaService': logsVia },
    ArnEquals: { 'kms:EncryptionContext:aws:logs:arn': 'arn:…:log-group:/ampwarden/x/identity' },
  },
  ...overrides,
});

/** A backend the guard accepts with the default setting: root, data and function templates. */
const good = () => {
  const root: Template = {
    name: 'root.template.json',
    root: true,
    resources: {
      AmplifyBranchLinkerCustomResourceProviderframeworkonEvent3B23F900: {
        Type: 'AWS::Lambda::Function',
        Properties: { Environment: { Variables: { USER_ON_EVENT_FUNCTION_ARN: 'arn' } } },
      },
      Linker: { Type: 'Custom::AmplifyBranchLinkerResource', Properties: {} },
      functionStack: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { Parameters: { a: logsKey } },
      },
    },
  };
  const data: Template = {
    name: 'data.nested.template.json',
    root: false,
    resources: {
      TableKeyF581D96F: { Type: 'AWS::KMS::Key', Properties: { EnableKeyRotation: true } },
      LogsKeyA6AB43B2: { Type: 'AWS::KMS::Key', Properties: { EnableKeyRotation: true } },
      Table: {
        Type: 'AWS::DynamoDB::Table',
        Properties: {
          SSESpecification: { SSEEnabled: true, SSEType: 'KMS', KMSMasterKeyId: dataKey },
        },
      },
      Files: {
        Type: 'AWS::S3::Bucket',
        Properties: {
          BucketEncryption: {
            ServerSideEncryptionConfiguration: [
              {
                ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: dataKey },
                BucketKeyEnabled: true,
              },
            ],
          },
        },
      },
      WebVault: {
        Type: 'AWS::S3::Bucket',
        Properties: {
          BucketEncryption: {
            ServerSideEncryptionConfiguration: [
              { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
            ],
          },
          Tags: [{ Key: ENCRYPTION_EXEMPTION_TAG, Value: 'public-content' }],
        },
      },
      Vault: { Type: 'AWS::Backup::BackupVault', Properties: { EncryptionKeyArn: dataKey } },
    },
  };
  const fn: Template = {
    name: 'function.nested.template.json',
    root: false,
    resources: {
      identityloggroup: { Type: 'AWS::Logs::LogGroup', Properties: { KmsKeyId: logsKey } },
      identitylambda: {
        Type: 'AWS::Lambda::Function',
        Properties: {
          Environment: { Variables: { TABLE_NAME: 't' } },
          KmsKeyArn: dataKeyParam,
          LoggingConfig: { LogGroup: { Ref: 'identityloggroup' } },
        },
      },
      noEnvLambda: {
        Type: 'AWS::Lambda::Function',
        Properties: { LoggingConfig: { LogGroup: { Ref: 'identityloggroup' } } },
      },
      identityPolicy: {
        Type: 'AWS::IAM::Policy',
        Properties: { PolicyDocument: { Statement: [logWriter()] } },
      },
      identityRole: { Type: 'AWS::IAM::Role', Properties: {} },
    },
  };
  return { root, data, fn, all: [root, data, fn] };
};

const tags = (value: string) => [{ Key: ENCRYPTION_EXEMPTION_TAG, Value: value }];

const problems = (
  templates: Template[],
  setting: 'customer-managed' | 'aws-managed' = 'customer-managed',
) => encryptionViolations(templates, setting).map((v) => `${v.id}: ${v.problem}`);

describe('encryption guard, customer-managed', () => {
  it('accepts a backend that follows ADR 4', () => {
    expect(problems(good().all)).toEqual([]);
  });

  it('rejects a table on the AWS managed key, on the logs key, or without SSEType KMS', () => {
    const b = good();
    const table = b.data.resources.Table!;
    table.Properties = { SSESpecification: { SSEEnabled: true } };
    expect(problems(b.all)).toEqual([
      'data.nested.template.json/Table: table is not encrypted with the data key',
    ]);
    table.Properties = { SSESpecification: { SSEEnabled: true, KMSMasterKeyId: dataKey } };
    expect(problems(b.all)).toEqual([
      'data.nested.template.json/Table: table is not encrypted with the data key',
    ]);
    table.Properties = {
      SSESpecification: { SSEEnabled: true, SSEType: 'KMS', KMSMasterKeyId: logsKey },
    };
    expect(problems(b.all)).toEqual([
      'data.nested.template.json/Table: uses the logs key outside a log group',
      'data.nested.template.json/Table: table is not encrypted with the data key',
    ]);
  });

  it('accepts only an exact reference to the data key', () => {
    const b = good();
    const sse = (b.data.resources.Table!.Properties!.SSESpecification ?? {}) as Record<
      string,
      unknown
    >;
    for (const lookalike of [
      { 'Fn::GetAtt': ['BackupTableKeyABCDEF12', 'Arn'] },
      { Ref: 'referencetoamplifyx1dataNestedStackOutputsamplifyx1dataBackupTableKey0261CAD1Arn' },
      { 'Fn::If': ['Cond', dataKey, { Ref: 'AWS::NoValue' }] },
      'arn:aws:kms:us-west-2:111122223333:key/TableKeyF581D96F',
    ]) {
      sse.KMSMasterKeyId = lookalike;
      expect({ lookalike, problems: problems(b.all) }).toEqual({
        lookalike,
        problems: ['data.nested.template.json/Table: table is not encrypted with the data key'],
      });
    }
  });

  it('rejects a new bucket without the data key or without a bucket key', () => {
    const b = good();
    b.data.resources.Attachments = { Type: 'AWS::S3::Bucket', Properties: {} };
    const files = b.data.resources.Files!.Properties!.BucketEncryption as {
      ServerSideEncryptionConfiguration: { BucketKeyEnabled?: boolean }[];
    };
    files.ServerSideEncryptionConfiguration[0]!.BucketKeyEnabled = false;
    expect(problems(b.all)).toEqual([
      'data.nested.template.json/Files: bucket is not SSE-KMS with the data key and a bucket key',
      'data.nested.template.json/Attachments: bucket is not SSE-KMS with the data key and a bucket key',
    ]);
  });

  it('rejects a log group without the logs key, including one on the data key', () => {
    const b = good();
    b.fn.resources.apiloggroup = { Type: 'AWS::Logs::LogGroup', Properties: {} };
    b.fn.resources.iconsloggroup = {
      Type: 'AWS::Logs::LogGroup',
      Properties: { KmsKeyId: dataKeyParam },
    };
    expect(problems(b.all)).toEqual([
      'function.nested.template.json/apiloggroup: log group lacks the logs key',
      'function.nested.template.json/iconsloggroup: log group lacks the logs key',
    ]);
  });

  it('rejects a function whose environment is not on the data key, or that logs to an implicit group', () => {
    const b = good();
    b.fn.resources.newlambda = {
      Type: 'AWS::Lambda::Function',
      Properties: {
        Environment: { Variables: { A: 'b' } },
        LoggingConfig: { LogGroup: { Ref: 'identityloggroup' } },
      },
    };
    b.fn.resources.implicitLogs = { Type: 'AWS::Lambda::Function', Properties: {} };
    expect(problems(b.all)).toEqual([
      'function.nested.template.json/newlambda: function environment is not encrypted with the data key',
      "function.nested.template.json/implicitLogs: function doesn't log to an explicit, encrypted log group",
    ]);
  });

  it('rejects plain parameters and stores of data without the data key', () => {
    const b = good();
    const types = [
      'AWS::SSM::Parameter',
      'AWS::Backup::BackupVault',
      'AWS::Scheduler::Schedule',
      'AWS::SQS::Queue',
      'AWS::SNS::Topic',
      'AWS::SecretsManager::Secret',
      'AWS::DynamoDB::GlobalTable',
    ];
    for (const type of types) {
      b.data.resources[type] = { Type: type, Properties: {} };
    }
    expect(problems(b.all)).toEqual(
      [
        'plain SSM parameter (use a SecureString with the data key)',
        'backup vault lacks the data key',
        'schedule lacks the data key',
        'queue lacks the data key',
        'topic lacks the data key',
        'secret lacks the data key',
        'global table lacks the data key',
      ].map((problem, i) => `data.nested.template.json/${types[i]}: ${problem}`),
    );
  });

  it('rejects resource types it has no rule for, so new kinds of storage need one', () => {
    const b = good();
    b.data.resources.Stream = { Type: 'AWS::Kinesis::Stream', Properties: {} };
    b.data.resources.Files2 = { Type: 'AWS::EFS::FileSystem', Properties: {} };
    expect(problems(b.all)).toEqual([
      'data.nested.template.json/Stream: unclassified resource type AWS::Kinesis::Stream: add an encryption rule or list it as stateless',
      'data.nested.template.json/Files2: unclassified resource type AWS::EFS::FileSystem: add an encryption rule or list it as stateless',
    ]);
  });

  it('rejects the logs key used anywhere but a log group, even in an IAM grant', () => {
    const b = good();
    b.data.resources.Queue = { Type: 'AWS::SQS::Queue', Properties: { KmsMasterKeyId: logsKey } };
    b.fn.resources.directPolicy = {
      Type: 'AWS::IAM::Policy',
      Properties: {
        PolicyDocument: {
          Statement: [{ Effect: 'Allow', Action: 'kms:Decrypt', Resource: logsKey }],
        },
      },
    };
    expect(problems(b.all)).toEqual([
      'data.nested.template.json/Queue: uses the logs key outside a log group',
      'data.nested.template.json/Queue: queue lacks the data key',
      'function.nested.template.json/directPolicy: uses the logs key outside a log group',
    ]);
  });

  it('accepts a log writer grant only with the documented actions, through Logs, for one log group', () => {
    for (const bad of [
      logWriter({ Action: [...LOG_WRITER_ACTIONS, 'kms:CreateGrant'] }),
      logWriter({ Condition: { StringNotEquals: { 'kms:ViaService': logsVia } } }),
      logWriter({ Condition: { StringEquals: { 'kms:ViaService': logsVia } } }),
      logWriter({ Effect: 'Deny' }),
    ]) {
      const b = good();
      b.fn.resources.identityPolicy!.Properties = { PolicyDocument: { Statement: [bad] } };
      expect(problems(b.all)).toEqual([
        'function.nested.template.json/identityPolicy: uses the logs key outside a log group',
      ]);
    }
  });

  it('rejects an IAM policy granting KMS actions on every key', () => {
    const b = good();
    b.fn.resources.broad = {
      Type: 'AWS::IAM::Policy',
      Properties: {
        PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'kms:Decrypt', Resource: '*' }] },
      },
    };
    expect(problems(b.all)).toEqual([
      'function.nested.template.json/broad: grants KMS actions on every key',
    ]);
  });

  it('accepts only the exemptions ADR 4 lists, on the types they are for', () => {
    const b = good();
    b.data.resources.WebVault!.Properties!.Tags = tags('because');
    expect(problems(b.all)).toEqual([
      'data.nested.template.json/WebVault: unknown exemption "because"',
    ]);
    // Tags as a map (some resource types) work too.
    b.data.resources.WebVault!.Properties!.Tags = { [ENCRYPTION_EXEMPTION_TAG]: 'public-content' };
    expect(problems(b.all)).toEqual([]);

    // public-content is for buckets only; amplify-deployment can't be claimed by tag.
    b.data.resources.Table!.Properties!.Tags = tags('public-content');
    b.fn.resources.identitylambda!.Properties!.Tags = tags('amplify-deployment');
    expect(problems(b.all)).toEqual([
      `data.nested.template.json/Table: exemption "public-content" doesn't apply to AWS::DynamoDB::Table`,
      `function.nested.template.json/identitylambda: exemption "amplify-deployment" doesn't apply to AWS::Lambda::Function`,
    ]);
  });

  it('still catches the logs key on an exempt resource', () => {
    const b = good();
    const sse = (
      b.data.resources.WebVault!.Properties!.BucketEncryption as {
        ServerSideEncryptionConfiguration: {
          ServerSideEncryptionByDefault: Record<string, unknown>;
        }[];
      }
    ).ServerSideEncryptionConfiguration[0]!.ServerSideEncryptionByDefault;
    sse.KMSMasterKeyID = logsKey;
    expect(problems(b.all)).toEqual([
      'data.nested.template.json/WebVault: uses the logs key outside a log group',
    ]);
  });

  it("exempts Amplify's branch linker only by its exact id, in the root stack", () => {
    const b = good();
    const linker =
      b.root.resources.AmplifyBranchLinkerCustomResourceProviderframeworkonEvent3B23F900!;
    b.root.resources.myAmplifyBranchLinkerCustomResourceLambda12345678 = structuredClone(linker);
    b.fn.resources.AmplifyBranchLinkerCustomResourceProviderframeworkonEvent3B23F900 =
      structuredClone(linker);
    expect(problems(b.all)).toEqual([
      'root.template.json/myAmplifyBranchLinkerCustomResourceLambda12345678: function environment is not encrypted with the data key',
      'function.nested.template.json/AmplifyBranchLinkerCustomResourceProviderframeworkonEvent3B23F900: function environment is not encrypted with the data key',
    ]);
  });

  it('checks same-named resources in different templates separately', () => {
    const b = good();
    b.root.resources.Table = { Type: 'AWS::DynamoDB::Table', Properties: {} };
    expect(problems(b.all)).toEqual([
      'root.template.json/Table: table is not encrypted with the data key',
    ]);
  });
});

const awsManaged = (): Template[] => [
  {
    name: 'stack.template.json',
    root: true,
    resources: {
      Table: {
        Type: 'AWS::DynamoDB::Table',
        Properties: { SSESpecification: { SSEEnabled: true } },
      },
      loggroup: { Type: 'AWS::Logs::LogGroup', Properties: {} },
      lambda: {
        Type: 'AWS::Lambda::Function',
        Properties: { Environment: { Variables: { A: 'b' } } },
      },
      SigningKey: {
        Type: 'AWS::KMS::Key',
        Properties: { KeySpec: 'RSA_2048', KeyUsage: 'SIGN_VERIFY' },
      },
    },
  },
];

describe('encryption guard, aws-managed', () => {
  it('accepts AWS managed keys and the asymmetric signing key', () => {
    expect(problems(awsManaged(), 'aws-managed')).toEqual([]);
  });

  it('rejects symmetric keys and anything left unencrypted', () => {
    const t = awsManaged();
    const r = t[0]!.resources;
    r.Table!.Properties = {};
    r.Bucket = { Type: 'AWS::S3::Bucket', Properties: {} };
    r.EmptyBucket = { Type: 'AWS::S3::Bucket', Properties: { BucketEncryption: {} } };
    r.Topic = { Type: 'AWS::SNS::Topic', Properties: {} };
    r.Key = { Type: 'AWS::KMS::Key', Properties: {} };
    r.Key2 = { Type: 'AWS::KMS::Key', Properties: { KeySpec: 'SYMMETRIC_DEFAULT' } };
    r.Stream = { Type: 'AWS::Kinesis::Stream', Properties: {} };
    expect(problems(t, 'aws-managed').map((p) => p.replace('stack.template.json/', ''))).toEqual([
      'Table: table does not use the AWS managed key',
      'Bucket: bucket has no default encryption',
      'EmptyBucket: bucket has no default encryption',
      'Topic: topic is not encrypted (use alias/aws/sns)',
      'Key: symmetric key created with aws-managed',
      'Key2: symmetric key created with aws-managed',
      'Stream: unclassified resource type AWS::Kinesis::Stream: add an encryption rule or list it as stateless',
    ]);
  });
});

describe('AMPWARDEN_ENCRYPTION_KEYS', () => {
  it('defaults to customer-managed and accepts the two values, case and spaces aside', () => {
    expect(encryptionKeysFromEnv({})).toBe('customer-managed');
    expect(encryptionKeysFromEnv({ AMPWARDEN_ENCRYPTION_KEYS: ' ' })).toBe('customer-managed');
    expect(encryptionKeysFromEnv({ AMPWARDEN_ENCRYPTION_KEYS: ' AWS-Managed ' })).toBe(
      'aws-managed',
    );
    expect(encryptionKeysFromEnv({ AMPWARDEN_ENCRYPTION_KEYS: 'customer-managed' })).toBe(
      'customer-managed',
    );
  });

  it('refuses anything else rather than guessing', () => {
    for (const value of ['none', 'cmk', 'aws_managed', 'false']) {
      expect(() => encryptionKeysFromEnv({ AMPWARDEN_ENCRYPTION_KEYS: value })).toThrow(
        'AMPWARDEN_ENCRYPTION_KEYS must be customer-managed or aws-managed.',
      );
    }
  });

  it('names log groups per deployment and function', () => {
    expect(logGroupName('amplify-ampwarden-dev-branch-1', 'api')).toBe(
      '/ampwarden/amplify-ampwarden-dev-branch-1/api',
    );
  });

  it('lists every exemption with a reason', () => {
    for (const reason of Object.values(ENCRYPTION_EXEMPTIONS)) {
      expect(reason.length).toBeGreaterThan(10);
    }
  });
});

describe('encryptFunctions', () => {
  it("fails the synth if Amplify's log group isn't where it is expected", () => {
    const stack = new Stack(new App(), 'test');
    const lambda = new LambdaFunction(stack, 'identity-lambda', {
      runtime: Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: Code.fromInline('exports.handler = async () => {}'),
    });
    const fn = {
      resources: { lambda, cfnResources: { cfnFunction: lambda.node.defaultChild as CfnFunction } },
    };
    expect(() => encryptFunctions({ identity: fn }, { setting: 'aws-managed' }, 'x')).toThrow(
      'No log group found for the identity function',
    );
  });
});
