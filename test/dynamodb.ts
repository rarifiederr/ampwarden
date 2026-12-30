import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';
import { createDb, type Db } from '../src/repositories/client';
import { GLOBAL_INDEXES, PK, SK } from '../src/repositories/schema';

/** Fixed credentials for DynamoDB Local, which accepts any. */
const LOCAL_CLIENT = {
  region: 'us-west-2',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
} as const;

/** A mutable clock for tests that check expiry. */
export class TestClock {
  constructor(public current = new Date('2026-12-21T12:00:00.000Z')) {}
  now = () => new Date(this.current);
  advance(ms: number) {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export interface TestTable {
  db: Db;
  clock: TestClock;
  drop: () => Promise<void>;
}

/**
 * Creates a fresh table on DynamoDB Local with the deployed keys and indexes
 * (`src/repositories/schema.ts`). Each test file gets its own, so files can run in parallel.
 */
export async function createTestTable(): Promise<TestTable> {
  const endpoint = inject('dynamodbEndpoint');
  const tableName = `test-${randomUUID()}`;
  const client = new DynamoDBClient({ ...LOCAL_CLIENT, endpoint });
  await client.send(
    new CreateTableCommand({
      TableName: tableName,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [PK, SK, ...GLOBAL_INDEXES.flatMap((i) => [i.pk, i.sk])].map(
        (name) => ({ AttributeName: name, AttributeType: 'S' }),
      ),
      KeySchema: [
        { AttributeName: PK, KeyType: 'HASH' },
        { AttributeName: SK, KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: GLOBAL_INDEXES.map((index) => ({
        IndexName: index.name,
        KeySchema: [
          { AttributeName: index.pk, KeyType: 'HASH' },
          { AttributeName: index.sk, KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: index.projection },
      })),
    }),
  );
  const clock = new TestClock();
  const db = createDb({ tableName, client: { ...LOCAL_CLIENT, endpoint }, now: clock.now });
  return {
    db,
    clock,
    drop: async () => {
      await client.send(new DeleteTableCommand({ TableName: tableName }));
      client.destroy();
      db.doc.destroy();
    },
  };
}
