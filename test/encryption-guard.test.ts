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
  encryptFunctions,
  encryptionKeysFromEnv,
  logGroupPrefix,
} from '../amplify/custom/encryption';
import { encryptionViolations, type Resource } from './encryption-guard';

// References as the synthesized templates write them: a GetAtt in the data stack, a
// cross-stack parameter named after the key elsewhere.
const dataKey = { 'Fn::GetAtt': ['TableKeyF581D96F', 'Arn'] };
const dataKeyParam = { Ref: 'referencetodataTableKey0261CAD1Arn' };
const logsKey = { Ref: 'referencetodataLogsKeyE93236DEArn' };

const keys: Record<string, Resource> = {
  TableKeyF581D96F: { Type: 'AWS::KMS::Key', Properties: { EnableKeyRotation: true } },
  LogsKeyA6AB43B2: { Type: 'AWS::KMS::Key', Properties: { EnableKeyRotation: true } },
};

/** A backend the guard accepts with the default setting. */
const good = (): Record<string, Resource> => ({
  ...keys,
  Table: {
    Type: 'AWS::DynamoDB::Table',
    Properties: { SSESpecification: { SSEEnabled: true, SSEType: 'KMS', KMSMasterKeyId: dataKey } },
  },
  identityloggroup: { Type: 'AWS::Logs::LogGroup', Properties: { KmsKeyId: logsKey } },
  identitylambda: {
    Type: 'AWS::Lambda::Function',
    Properties: { Environment: { Variables: { TABLE_NAME: 't' } }, KmsKeyArn: dataKeyParam },
  },
  noEnvLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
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
  AmplifyBranchLinkerCustomResourceProviderframeworkonEvent3B23F900: {
    Type: 'AWS::Lambda::Function',
    Properties: { Environment: { Variables: { USER_ON_EVENT_FUNCTION_ARN: 'arn' } } },
  },
  Vault: { Type: 'AWS::Backup::BackupVault', Properties: { EncryptionKeyArn: dataKeyParam } },
  identityPolicy: {
    Type: 'AWS::IAM::Policy',
    Properties: {
      PolicyDocument: {
        Statement: [
          {
            Action: ['kms:Encrypt', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
            Resource: logsKey,
            Condition: {
              StringEquals: {
                'kms:ViaService': { 'Fn::Join': ['', ['logs.', { Ref: 'AWS::Region' }, '.x']] },
              },
            },
          },
        ],
      },
    },
  },
  functionStack: { Type: 'AWS::CloudFormation::Stack', Properties: { Parameters: { a: logsKey } } },
});

const problems = (resources: Record<string, Resource>, setting = 'customer-managed' as const) =>
  encryptionViolations(resources, setting).map((v) => `${v.id}: ${v.problem}`);

describe('encryption guard, customer-managed', () => {
  it('accepts a backend that follows ADR 4', () => {
    expect(problems(good())).toEqual([]);
  });

  it('rejects a table on the AWS managed key, or on the logs key', () => {
    const r = good();
    r.Table!.Properties = { SSESpecification: { SSEEnabled: true } };
    expect(problems(r)).toEqual(['Table: table is not encrypted with the data key']);
    r.Table!.Properties = {
      SSESpecification: { SSEEnabled: true, SSEType: 'KMS', KMSMasterKeyId: logsKey },
    };
    expect(problems(r)).toEqual([
      'Table: table is not encrypted with the data key',
      'Table: uses the logs key outside a log group',
    ]);
  });

  it('rejects a new bucket without the data key or without a bucket key', () => {
    const r = good();
    r.Attachments = { Type: 'AWS::S3::Bucket', Properties: {} };
    const files = structuredClone(r.Files!);
    (
      files.Properties!.BucketEncryption as {
        ServerSideEncryptionConfiguration: { BucketKeyEnabled?: boolean }[];
      }
    ).ServerSideEncryptionConfiguration[0]!.BucketKeyEnabled = false;
    r.Files = files;
    expect(problems(r)).toEqual([
      'Files: bucket is not SSE-KMS with the data key and a bucket key',
      'Attachments: bucket is not SSE-KMS with the data key and a bucket key',
    ]);
  });

  it('rejects a log group without the logs key, including one on the data key', () => {
    const r = good();
    r.apiloggroup = { Type: 'AWS::Logs::LogGroup', Properties: { RetentionInDays: 30 } };
    r.iconsloggroup = { Type: 'AWS::Logs::LogGroup', Properties: { KmsKeyId: dataKeyParam } };
    expect(problems(r)).toEqual([
      'apiloggroup: log group lacks the logs key',
      'iconsloggroup: log group lacks the logs key',
    ]);
  });

  it('rejects a function whose environment is not on the data key', () => {
    const r = good();
    r.newlambda = {
      Type: 'AWS::Lambda::Function',
      Properties: { Environment: { Variables: { A: 'b' } } },
    };
    expect(problems(r)).toEqual([
      'newlambda: function environment is not encrypted with the data key',
    ]);
  });

  it('rejects plain parameters, backup vaults, schedules, queues, topics and secrets without the data key', () => {
    const r = good();
    for (const type of [
      'AWS::SSM::Parameter',
      'AWS::Backup::BackupVault',
      'AWS::Scheduler::Schedule',
      'AWS::SQS::Queue',
      'AWS::SNS::Topic',
      'AWS::SecretsManager::Secret',
      'AWS::DynamoDB::GlobalTable',
    ]) {
      r[type] = { Type: type, Properties: {} };
    }
    expect(problems(r)).toHaveLength(7);
  });

  it('rejects the logs key used anywhere but a log group, even in an IAM grant', () => {
    const r = good();
    r.Queue = { Type: 'AWS::SQS::Queue', Properties: { KmsMasterKeyId: logsKey } };
    r.directPolicy = {
      Type: 'AWS::IAM::Policy',
      Properties: {
        PolicyDocument: { Statement: [{ Action: 'kms:Decrypt', Resource: logsKey }] },
      },
    };
    expect(problems(r)).toEqual([
      'Queue: queue lacks the data key',
      'Queue: uses the logs key outside a log group',
      'directPolicy: uses the logs key outside a log group',
    ]);
  });

  it('accepts only the exemptions ADR 4 lists', () => {
    const r = good();
    r.WebVault!.Properties!.Tags = [{ Key: ENCRYPTION_EXEMPTION_TAG, Value: 'because' }];
    expect(problems(r)).toEqual(['WebVault: unknown exemption "because"']);
    // Tags as a map (some resource types) work too.
    r.WebVault!.Properties!.Tags = { [ENCRYPTION_EXEMPTION_TAG]: 'public-content' };
    expect(problems(r)).toEqual([]);
    // The branch linker exemption is for Amplify's own function, not anything named like it.
    r.myAmplifyBranchLinker = {
      Type: 'AWS::Lambda::Function',
      Properties: { Environment: { Variables: { A: 'b' } } },
    };
    expect(problems(r)).toHaveLength(1);
  });
});

const awsManaged = (): Record<string, Resource> => ({
  Table: { Type: 'AWS::DynamoDB::Table', Properties: { SSESpecification: { SSEEnabled: true } } },
  loggroup: { Type: 'AWS::Logs::LogGroup', Properties: {} },
  lambda: {
    Type: 'AWS::Lambda::Function',
    Properties: { Environment: { Variables: { A: 'b' } } },
  },
  SigningKey: {
    Type: 'AWS::KMS::Key',
    Properties: { KeySpec: 'RSA_2048', KeyUsage: 'SIGN_VERIFY' },
  },
});

describe('encryption guard, aws-managed', () => {
  it('accepts AWS managed keys and the asymmetric signing key', () => {
    expect(problems(awsManaged(), 'aws-managed' as never)).toEqual([]);
  });

  it('rejects symmetric keys, an unencrypted table and a bucket without default encryption', () => {
    const r = awsManaged();
    r.Table!.Properties = {};
    r.Bucket = { Type: 'AWS::S3::Bucket', Properties: {} };
    r.Key = { Type: 'AWS::KMS::Key', Properties: {} };
    r.Key2 = { Type: 'AWS::KMS::Key', Properties: { KeySpec: 'SYMMETRIC_DEFAULT' } };
    expect(problems(r, 'aws-managed' as never)).toEqual([
      'Table: table does not use the AWS managed key',
      'Bucket: bucket has no default encryption',
      'Key: symmetric key created with aws-managed',
      'Key2: symmetric key created with aws-managed',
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

  it('names log groups under one prefix per deployment', () => {
    expect(logGroupPrefix('amplify-ampwarden-dev-branch-1')).toBe(
      '/ampwarden/amplify-ampwarden-dev-branch-1/',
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
    expect(() =>
      encryptFunctions({ identity: fn }, { setting: 'aws-managed' }, '/ampwarden/x/'),
    ).toThrow('No log group found for the identity function');
  });
});
