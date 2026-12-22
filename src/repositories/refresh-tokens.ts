import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import type { RefreshToken } from '../models/refresh-token';
import {
  cancellationReasons,
  epochSeconds,
  isConditionFailure,
  stripStorage,
  type Db,
} from './client';
import { ConflictError, InvalidRefreshTokenError } from './errors';
import {
  refreshTokenDevicePrefix,
  refreshTokenGsi1,
  refreshTokenKey,
  refreshTokenPrefix,
  userKey,
} from './keys';
import { GSI1 } from './schema';

/** DynamoDB's BatchWriteItem limit. */
const BATCH_SIZE = 25;
const MAX_BATCH_ATTEMPTS = 5;

/**
 * Refresh tokens, stored by the SHA-256 hash of the token (docs/data-model.md,
 * "RefreshToken"). GSI1 lists them per user and device for revocation.
 *
 * Revocation through GSI1 is eventually consistent, so a token issued a moment before a
 * revocation can survive it. That is why every token also records the security stamp it was
 * issued under: `find` and `rotate` callers compare it with the user's current stamp, and
 * changing the stamp revokes every token at once.
 */
export class RefreshTokenRepository {
  constructor(private readonly db: Db) {}

  private item(token: RefreshToken) {
    return {
      ...refreshTokenKey(token.tokenHash),
      ...refreshTokenGsi1(token.userId, token.deviceIdentifier, token.tokenHash),
      entity: 'RefreshToken',
      ttl: epochSeconds(new Date(token.expiresAt)),
      ...token,
    };
  }

  /**
   * Stores a newly issued token.
   * @throws ConflictError if the hash is already stored (a broken token generator).
   */
  async create(token: RefreshToken): Promise<RefreshToken> {
    try {
      await this.db.doc.send(
        new PutCommand({
          TableName: this.db.tableName,
          Item: this.item(token),
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    } catch (error) {
      if (isConditionFailure(error)) throw new ConflictError('refresh token');
      throw error;
    }
    return token;
  }

  /** Finds an unexpired token by hash. Expired tokens read as absent even before TTL runs. */
  async find(tokenHash: string): Promise<RefreshToken | undefined> {
    const { Item } = await this.db.doc.send(
      new GetCommand({
        TableName: this.db.tableName,
        Key: refreshTokenKey(tokenHash),
        ConsistentRead: true,
      }),
    );
    if (!Item) return undefined;
    const token = stripStorage<RefreshToken>(Item);
    return new Date(token.expiresAt) > this.db.now() ? token : undefined;
  }

  /**
   * Replaces a token with its successor atomically. The old token must still exist, be
   * unexpired and belong to the successor's user and device, so of two concurrent refreshes
   * with the same token only one succeeds.
   * @throws InvalidRefreshTokenError if the old token fails those checks.
   */
  async rotate(oldTokenHash: string, next: RefreshToken): Promise<RefreshToken> {
    try {
      await this.db.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: this.db.tableName,
                Key: refreshTokenKey(oldTokenHash),
                ConditionExpression:
                  'attribute_exists(pk) AND #ttl > :now AND userId = :userId AND deviceIdentifier = :device',
                ExpressionAttributeNames: { '#ttl': 'ttl' },
                ExpressionAttributeValues: {
                  ':now': epochSeconds(this.db.now()),
                  ':userId': next.userId,
                  ':device': next.deviceIdentifier,
                },
              },
            },
            {
              Put: {
                TableName: this.db.tableName,
                Item: this.item(next),
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
          ],
        }),
      );
    } catch (error) {
      const reasons = cancellationReasons(error);
      if (reasons?.[0] === 'ConditionalCheckFailed') throw new InvalidRefreshTokenError();
      if (reasons?.[1] === 'ConditionalCheckFailed') throw new ConflictError('refresh token');
      throw error;
    }
    return next;
  }

  /** Deletes one token, for logout. Returns whether it existed. */
  async revoke(tokenHash: string): Promise<boolean> {
    const { Item } = await this.db.doc.send(
      new GetCommand({ TableName: this.db.tableName, Key: refreshTokenKey(tokenHash) }),
    );
    if (!Item) return false;
    await this.deleteAll([tokenHash]);
    return true;
  }

  /** Deletes every token issued to one of the user's devices. Returns how many. */
  async revokeDevice(userId: string, deviceIdentifier: string): Promise<number> {
    return this.revokeByPrefix(userId, refreshTokenDevicePrefix(deviceIdentifier));
  }

  /** Deletes every token the user holds. Returns how many. */
  async revokeAllForUser(userId: string): Promise<number> {
    return this.revokeByPrefix(userId, refreshTokenPrefix);
  }

  private async revokeByPrefix(userId: string, prefix: string): Promise<number> {
    const hashes: string[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.doc.send(
        new QueryCommand({
          TableName: this.db.tableName,
          IndexName: GSI1.name,
          KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
          ExpressionAttributeNames: { '#pk': GSI1.pk, '#sk': GSI1.sk },
          ExpressionAttributeValues: { ':pk': userKey(userId).pk, ':prefix': prefix },
          ProjectionExpression: 'tokenHash',
          ExclusiveStartKey,
        }),
      );
      hashes.push(...(page.Items ?? []).map((item) => item.tokenHash as string));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    await this.deleteAll(hashes);
    return hashes.length;
  }

  private async deleteAll(tokenHashes: string[]): Promise<void> {
    for (let start = 0; start < tokenHashes.length; start += BATCH_SIZE) {
      let requests = tokenHashes
        .slice(start, start + BATCH_SIZE)
        .map((hash) => ({ DeleteRequest: { Key: refreshTokenKey(hash) } }));
      for (let attempt = 1; requests.length > 0; attempt += 1) {
        if (attempt > MAX_BATCH_ATTEMPTS) {
          throw new Error('could not delete all refresh tokens: DynamoDB kept throttling');
        }
        const { UnprocessedItems } = await this.db.doc.send(
          new BatchWriteCommand({ RequestItems: { [this.db.tableName]: requests } }),
        );
        requests = (UnprocessedItems?.[this.db.tableName] ?? []) as typeof requests;
        if (requests.length > 0) {
          await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
        }
      }
    }
  }
}
