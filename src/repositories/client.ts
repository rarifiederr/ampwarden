import { DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { STORAGE_ATTRIBUTES, TABLE_NAME_ENV } from './schema';

/** What every repository needs: a document client, the table name and a clock. */
export interface Db {
  doc: DynamoDBDocumentClient;
  tableName: string;
  /** Current time; injectable so tests can control expiry. */
  now: () => Date;
}

export interface CreateDbOptions {
  tableName?: string;
  client?: DynamoDBClientConfig;
  now?: () => Date;
}

/**
 * Builds the repositories' DynamoDB access. In a Lambda the table name comes from the
 * `TABLE_NAME` environment variable; call this once per container, outside the handler.
 */
export function createDb(options: CreateDbOptions = {}): Db {
  const tableName = options.tableName ?? process.env[TABLE_NAME_ENV];
  if (!tableName) {
    throw new Error(`${TABLE_NAME_ENV} is not set`);
  }
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient(options.client ?? {}), {
    marshallOptions: { removeUndefinedValues: true },
  });
  return { doc, tableName, now: options.now ?? (() => new Date()) };
}

/** Removes the storage layout attributes (keys, index keys, TTL) from a stored item. */
export function stripStorage<T>(item: Record<string, unknown>): T {
  const entity: Record<string, unknown> = { ...item };
  for (const attribute of STORAGE_ATTRIBUTES) {
    delete entity[attribute];
  }
  return entity as T;
}

/** Epoch seconds, the unit DynamoDB TTL uses. */
export const epochSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** A single transaction item, as `TransactWriteCommand` takes them. */
export type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/**
 * Returns the cancellation reason codes of a failed transaction, in item order (`'None'` for
 * items that did not fail), or `undefined` if `error` is not a cancelled transaction.
 */
export function cancellationReasons(error: unknown): string[] | undefined {
  // Matched by name rather than instanceof, so a second bundled copy of the SDK still matches.
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') {
    return undefined;
  }
  const reasons = (error as Error & { CancellationReasons?: { Code?: string }[] })
    .CancellationReasons;
  return (reasons ?? []).map((reason) => reason.Code ?? 'None');
}

/** True if `error` is a failed condition on a single-item write. */
export function isConditionFailure(error: unknown): boolean {
  return error instanceof Error && error.name === 'ConditionalCheckFailedException';
}
