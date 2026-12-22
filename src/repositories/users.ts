import { GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { User, UserUpdate } from '../models/user';
import {
  assertNoStorageAttributes,
  cancellationReasons,
  isConditionFailure,
  retryTransactionConflicts,
  stripStorage,
  type Db,
  type TransactItem,
} from './client';
import { ConflictError, EmailTakenError } from './errors';
import { emailKey, normalizeEmail, userKey } from './keys';

/** The email guard item: `EMAIL#<email>` -> user id. */
interface EmailGuard {
  userId: string;
}

/** Fields `update` refuses, because they have dedicated methods or are keys. */
const MANAGED_FIELDS = new Set(['id', 'email', 'createdAt', 'updatedAt', 'revisionDate']);

/**
 * Users and their email uniqueness guards (docs/data-model.md, "User").
 *
 * Every write that changes a user's email writes the user item and the guard items in one
 * transaction, so two accounts can never share an email.
 */
export class UserRepository {
  constructor(private readonly db: Db) {}

  /**
   * Creates a user. `email` is normalized before storing.
   * @throws EmailTakenError if another user has the email.
   * @throws ConflictError if a user with this id already exists.
   */
  async create(user: User): Promise<User> {
    assertNoStorageAttributes(user, 'UserRepository.create');
    const stored: User = { ...user, email: normalizeEmail(user.email) };
    try {
      await retryTransactionConflicts(() =>
        this.db.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: this.db.tableName,
                  Item: { ...stored, ...userKey(stored.id), entity: 'User' },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Put: {
                  TableName: this.db.tableName,
                  Item: { ...emailKey(stored.email), entity: 'EmailGuard', userId: stored.id },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
            ],
          }),
        ),
      );
    } catch (error) {
      const reasons = cancellationReasons(error);
      if (reasons?.[1] === 'ConditionalCheckFailed') throw new EmailTakenError();
      if (reasons?.[0] === 'ConditionalCheckFailed') throw new ConflictError('user');
      throw error;
    }
    return stored;
  }

  async getById(id: string): Promise<User | undefined> {
    const { Item } = await this.db.doc.send(
      new GetCommand({ TableName: this.db.tableName, Key: userKey(id), ConsistentRead: true }),
    );
    return Item ? stripStorage<User>(Item) : undefined;
  }

  /** Looks a user up by email, case-insensitively. Two strongly consistent reads. */
  async getByEmail(email: string): Promise<User | undefined> {
    const { Item } = await this.db.doc.send(
      new GetCommand({ TableName: this.db.tableName, Key: emailKey(email), ConsistentRead: true }),
    );
    if (!Item) return undefined;
    const user = await this.getById((Item as EmailGuard).userId);
    // A guard whose user is gone or has moved to another email is treated as absent.
    return user && user.email === normalizeEmail(email) ? user : undefined;
  }

  /**
   * Changes profile, key or password fields and sets `updatedAt` and `revisionDate`. Profile,
   * key and KDF changes are in `/api/sync`, so other devices must see the account move (as in
   * Vaultwarden, where `/api/accounts/revision-date` is the user's `updated_at`). Pass
   * `ifRevisionDate` to fail if the revision date moved since the caller read it.
   * @throws ConflictError if the user is missing or the revision date moved.
   */
  async update(id: string, changes: UserUpdate, options: { ifRevisionDate?: string } = {}) {
    assertNoStorageAttributes(changes, 'UserRepository.update');
    const now = this.db.now().toISOString();
    const names: Record<string, string> = {
      '#updatedAt': 'updatedAt',
      '#revisionDate': 'revisionDate',
    };
    const values: Record<string, unknown> = { ':now': now };
    const sets = ['#updatedAt = :now', '#revisionDate = :now'];
    const removes: string[] = [];
    let index = 0;
    for (const [field, value] of Object.entries(changes)) {
      if (MANAGED_FIELDS.has(field)) {
        throw new TypeError(`UserRepository.update cannot change ${field}`);
      }
      const name = `#f${index}`;
      names[name] = field;
      if (value === undefined) {
        removes.push(name);
      } else {
        values[`:v${index}`] = value;
        sets.push(`${name} = :v${index}`);
      }
      index += 1;
    }

    let condition = 'attribute_exists(pk)';
    if (options.ifRevisionDate !== undefined) {
      values[':expectedRevisionDate'] = options.ifRevisionDate;
      condition += ' AND #revisionDate = :expectedRevisionDate';
    }

    try {
      const { Attributes } = await this.db.doc.send(
        new UpdateCommand({
          TableName: this.db.tableName,
          Key: userKey(id),
          UpdateExpression:
            `SET ${sets.join(', ')}` + (removes.length ? ` REMOVE ${removes.join(', ')}` : ''),
          ConditionExpression: condition,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return stripStorage<User>(Attributes ?? {});
    } catch (error) {
      if (isConditionFailure(error)) throw new ConflictError('user');
      throw error;
    }
  }

  /**
   * Moves a user to a new email: releases the old guard, claims the new one and updates the
   * user, atomically. Callers also rotate the security stamp (#25).
   * @throws EmailTakenError if another user has the new email.
   * @throws ConflictError if the user is missing or no longer has `currentEmail`.
   */
  async changeEmail(id: string, currentEmail: string, newEmail: string): Promise<void> {
    const current = normalizeEmail(currentEmail);
    const next = normalizeEmail(newEmail);
    if (current === next) return;
    const now = this.db.now().toISOString();
    try {
      await retryTransactionConflicts(() =>
        this.db.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.db.tableName,
                  Key: userKey(id),
                  UpdateExpression: 'SET #email = :next, #updatedAt = :now, #revisionDate = :now',
                  ConditionExpression: 'attribute_exists(pk) AND #email = :current',
                  ExpressionAttributeNames: {
                    '#email': 'email',
                    '#updatedAt': 'updatedAt',
                    '#revisionDate': 'revisionDate',
                  },
                  ExpressionAttributeValues: { ':next': next, ':current': current, ':now': now },
                },
              },
              {
                Delete: {
                  TableName: this.db.tableName,
                  Key: emailKey(current),
                  ConditionExpression: 'userId = :id',
                  ExpressionAttributeValues: { ':id': id },
                },
              },
              {
                Put: {
                  TableName: this.db.tableName,
                  Item: { ...emailKey(next), entity: 'EmailGuard', userId: id },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
            ],
          }),
        ),
      );
    } catch (error) {
      const reasons = cancellationReasons(error);
      if (reasons?.[2] === 'ConditionalCheckFailed') throw new EmailTakenError();
      if (reasons?.some((code) => code === 'ConditionalCheckFailed')) {
        throw new ConflictError('user');
      }
      throw error;
    }
  }

  /**
   * The transaction item that bumps a user's revision date. Every vault write (ciphers,
   * folders, sends, ...) includes it in the same transaction, so clients see the change.
   */
  revisionDateBump(id: string, revisionDate: string): TransactItem {
    return {
      Update: {
        TableName: this.db.tableName,
        Key: userKey(id),
        UpdateExpression: 'SET #revisionDate = :revisionDate',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#revisionDate': 'revisionDate' },
        ExpressionAttributeValues: { ':revisionDate': revisionDate },
      },
    };
  }

  /**
   * Sets the revision date on its own, for changes that touch no other item. Returns it.
   * @throws ConflictError if the user is missing.
   */
  async bumpRevisionDate(id: string): Promise<string> {
    const revisionDate = this.db.now().toISOString();
    const { Update } = this.revisionDateBump(id, revisionDate);
    try {
      await this.db.doc.send(new UpdateCommand(Update!));
    } catch (error) {
      if (isConditionFailure(error)) throw new ConflictError('user');
      throw error;
    }
    return revisionDate;
  }

  /**
   * Deletes the user item and its email guard. Account deletion (#25) removes the user's
   * other items first.
   * @throws ConflictError if the user is missing or no longer has `email`.
   */
  async delete(id: string, email: string): Promise<void> {
    try {
      await retryTransactionConflicts(() =>
        this.db.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName: this.db.tableName,
                  Key: userKey(id),
                  ConditionExpression: '#email = :email',
                  ExpressionAttributeNames: { '#email': 'email' },
                  ExpressionAttributeValues: { ':email': normalizeEmail(email) },
                },
              },
              {
                Delete: {
                  TableName: this.db.tableName,
                  Key: emailKey(email),
                  ConditionExpression: 'userId = :id',
                  ExpressionAttributeValues: { ':id': id },
                },
              },
            ],
          }),
        ),
      );
    } catch (error) {
      if (cancellationReasons(error)?.includes('ConditionalCheckFailed')) {
        throw new ConflictError('user');
      }
      throw error;
    }
  }
}
