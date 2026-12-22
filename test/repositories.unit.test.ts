import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/repositories/client';
import {
  ConflictError,
  EmailTakenError,
  InvalidRefreshTokenError,
  RefreshTokenRepository,
  UserRepository,
  retryTransactionConflicts,
} from '../src/repositories';

// Failure paths DynamoDB Local can't produce: it runs transactions one at a time and never
// throttles. These drive the repositories with a fake client.

function fakeDb(send: (command: unknown) => Promise<unknown>): Db {
  return {
    doc: { send: vi.fn<(command: unknown) => Promise<unknown>>(send) } as unknown as Db['doc'],
    tableName: 'fake',
    now: () => new Date('2026-12-21T12:00:00.000Z'),
  };
}

function cancelled(...codes: string[]) {
  return Object.assign(new Error('Transaction cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
}

const user = {
  id: 'u1',
  email: 'a@example.test',
  enabled: true,
  passwordHash: 'h',
  passwordSalt: 's',
  passwordIterations: 600_000,
  kdf: { type: 0 as const, iterations: 600_000 },
  key: 'k',
  securityStamp: 'stamp',
  revisionDate: '2026-12-21T12:00:00.000Z',
  createdAt: '2026-12-21T12:00:00.000Z',
  updatedAt: '2026-12-21T12:00:00.000Z',
};

const token = {
  tokenHash: 'a'.repeat(64),
  userId: 'u1',
  deviceIdentifier: 'd1',
  securityStamp: 'stamp',
  createdAt: '2026-12-21T12:00:00.000Z',
  expiresAt: '2027-01-21T12:00:00.000Z',
};

describe('retryTransactionConflicts', () => {
  it('retries a TransactionConflict and returns the later result', async () => {
    const write = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(cancelled('TransactionConflict', 'None'))
      .mockResolvedValueOnce('ok');
    await expect(retryTransactionConflicts(write)).resolves.toBe('ok');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('gives up after three attempts and rethrows the conflict', async () => {
    const error = cancelled('TransactionConflict');
    const write = vi.fn<() => Promise<string>>().mockRejectedValue(error);
    await expect(retryTransactionConflicts(write)).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('does not retry condition failures or other errors', async () => {
    for (const error of [
      cancelled('ConditionalCheckFailed', 'TransactionConflict'),
      new Error('x'),
    ]) {
      const write = vi.fn<() => Promise<string>>().mockRejectedValue(error);
      await expect(retryTransactionConflicts(write)).rejects.toBe(error);
      expect(write).toHaveBeenCalledTimes(1);
    }
  });
});

describe('repositories under transaction conflicts', () => {
  it('a sign-up that loses a conflict retries and then reports the taken email', async () => {
    const send = vi
      .fn<(command: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(cancelled('None', 'TransactionConflict'))
      .mockRejectedValueOnce(cancelled('None', 'ConditionalCheckFailed'));
    const users = new UserRepository(fakeDb(send));
    await expect(users.create(user)).rejects.toBeInstanceOf(EmailTakenError);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a refresh that loses a conflict retries and then reports the used token', async () => {
    const send = vi
      .fn<(command: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(cancelled('TransactionConflict', 'None', 'None'))
      .mockRejectedValueOnce(cancelled('ConditionalCheckFailed', 'None', 'None'));
    const tokens = new RefreshTokenRepository(fakeDb(send));
    await expect(tokens.rotate('b'.repeat(64), token)).rejects.toBeInstanceOf(
      InvalidRefreshTokenError,
    );
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('maps a failed device check during rotation to an invalid token', async () => {
    const send = vi
      .fn<(command: unknown) => Promise<unknown>>()
      .mockRejectedValue(cancelled('None', 'ConditionalCheckFailed', 'None'));
    const tokens = new RefreshTokenRepository(fakeDb(send));
    await expect(tokens.rotate('b'.repeat(64), token)).rejects.toBeInstanceOf(
      InvalidRefreshTokenError,
    );
  });

  it('maps a changeEmail conflict on the user to ConflictError after retries', async () => {
    const send = vi
      .fn<(command: unknown) => Promise<unknown>>()
      .mockRejectedValue(cancelled('ConditionalCheckFailed', 'None', 'None'));
    const users = new UserRepository(fakeDb(send));
    await expect(
      users.changeEmail('u1', 'a@example.test', 'b@example.test'),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

function revocationDb(batchResults: unknown[]) {
  const batches: unknown[] = [];
  const db = fakeDb(async (command) => {
    const name = (command as object).constructor.name;
    if (name === 'QueryCommand') {
      return { Items: [{ tokenHash: 'a'.repeat(64) }, { tokenHash: 'b'.repeat(64) }] };
    }
    batches.push(command);
    return batchResults.shift() ?? {};
  });
  return { db, batches };
}

describe('RefreshTokenRepository batch deletes', () => {
  it('retries unprocessed items until they are deleted', async () => {
    const unprocessed = {
      UnprocessedItems: {
        fake: [{ DeleteRequest: { Key: { pk: `TOKEN#${'b'.repeat(64)}`, sk: 'TOKEN' } } }],
      },
    };
    const { db, batches } = revocationDb([unprocessed, {}]);
    await expect(new RefreshTokenRepository(db).revokeAllForUser('u1')).resolves.toBe(2);
    expect(batches).toHaveLength(2);
    const retried = (batches[1] as { input: { RequestItems: Record<string, unknown[]> } }).input;
    expect(retried.RequestItems.fake).toEqual(unprocessed.UnprocessedItems.fake);
  });

  it('throws if DynamoDB keeps returning unprocessed items', async () => {
    const unprocessed = {
      UnprocessedItems: {
        fake: [{ DeleteRequest: { Key: { pk: `TOKEN#${'b'.repeat(64)}`, sk: 'TOKEN' } } }],
      },
    };
    const { db, batches } = revocationDb(Array.from({ length: 10 }, () => unprocessed));
    await expect(new RefreshTokenRepository(db).revokeAllForUser('u1')).rejects.toThrow(
      /throttling/,
    );
    expect(batches).toHaveLength(5);
  }, 10_000);
});
