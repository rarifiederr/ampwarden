import { RemovalPolicy, type Stack } from 'aws-cdk-lib';
import {
  AttributeType,
  BillingMode,
  ProjectionType,
  Table,
  TableEncryption,
} from 'aws-cdk-lib/aws-dynamodb';
import { Key } from 'aws-cdk-lib/aws-kms';
import { GLOBAL_INDEXES, PK, SK, TTL_ATTRIBUTE } from '../../src/repositories/schema';

export interface DataOptions {
  /**
   * True for everything but a sandbox (branch deployments `main` and `dev`). The table and key
   * are then retained if the stack is deleted, and the table has deletion protection.
   * Sandboxes are torn down fully.
   */
  retain: boolean;
}

export interface Data {
  table: Table;
  key: Key;
}

/**
 * The single DynamoDB table (ADR 2, docs/data-model.md): on-demand capacity, point-in-time
 * recovery, a customer managed KMS key, and TTL on `ttl`. Keys and indexes come from
 * `src/repositories/schema.ts`, the same constants the DynamoDB Local tests use.
 */
export function defineData(stack: Stack, { retain }: DataOptions): Data {
  const removalPolicy = retain ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

  const key = new Key(stack, 'TableKey', {
    description: 'Ampwarden DynamoDB table encryption',
    enableKeyRotation: true,
    removalPolicy,
  });

  // `Table`, not `TableV2`: TableV2 with a customer managed key needs a region-specific stack,
  // and Amplify's stacks are region-agnostic.
  const table = new Table(stack, 'Table', {
    partitionKey: { name: PK, type: AttributeType.STRING },
    sortKey: { name: SK, type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    encryption: TableEncryption.CUSTOMER_MANAGED,
    encryptionKey: key,
    timeToLiveAttribute: TTL_ATTRIBUTE,
    deletionProtection: retain,
    removalPolicy,
  });
  for (const index of GLOBAL_INDEXES) {
    table.addGlobalSecondaryIndex({
      indexName: index.name,
      partitionKey: { name: index.pk, type: AttributeType.STRING },
      sortKey: { name: index.sk, type: AttributeType.STRING },
      projectionType: ProjectionType[index.projection],
    });
  }

  return { table, key };
}
