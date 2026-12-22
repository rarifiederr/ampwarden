/**
 * The single DynamoDB table's physical schema (ADR 2, docs/data-model.md).
 *
 * The CDK stack (`amplify/custom/data.ts`) and the DynamoDB Local test setup both build the
 * table from these constants, so tests run against the same keys and indexes that deploy.
 */

/** Partition key and sort key of the table: generic, overloaded string attributes. */
export const PK = 'pk';
export const SK = 'sk';

/**
 * Global secondary indexes. Both are overloaded and project all attributes (queries such as
 * refresh token revocation read non-key attributes from the index).
 */
export const GSI1 = { name: 'gsi1', pk: 'gsi1pk', sk: 'gsi1sk', projection: 'ALL' } as const;
export const GSI2 = { name: 'gsi2', pk: 'gsi2pk', sk: 'gsi2sk', projection: 'ALL' } as const;
export const GLOBAL_INDEXES = [GSI1, GSI2] as const;

/**
 * TTL attribute: epoch seconds after which DynamoDB may delete the item. Deletion can lag by
 * days, so readers must also check expiry themselves.
 */
export const TTL_ATTRIBUTE = 'ttl';

/** Environment variable that carries the table name into the Lambdas. */
export const TABLE_NAME_ENV = 'TABLE_NAME';

/** Attributes that belong to the storage layout, not to an entity. Stripped on read. */
export const STORAGE_ATTRIBUTES = [
  PK,
  SK,
  GSI1.pk,
  GSI1.sk,
  GSI2.pk,
  GSI2.sk,
  TTL_ATTRIBUTE,
  'entity',
] as const;
