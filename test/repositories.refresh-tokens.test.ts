import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashRefreshToken, newRefreshToken } from '../src/crypto/refresh-token';
import type { RefreshToken } from '../src/models';
import {
  ConflictError,
  InvalidRefreshTokenError,
  RefreshTokenRepository,
} from '../src/repositories';
import { createTestTable, type TestTable } from './dynamodb';

const DAY = 24 * 60 * 60 * 1000;

let table: TestTable;
let tokens: RefreshTokenRepository;

beforeAll(async () => {
  table = await createTestTable();
  tokens = new RefreshTokenRepository(table.db);
});

afterAll(async () => {
  await table?.drop();
});

function makeToken(overrides: Partial<RefreshToken> = {}): RefreshToken {
  const now = table.clock.now();
  return {
    tokenHash: newRefreshToken().tokenHash,
    userId: randomUUID(),
    deviceIdentifier: randomUUID(),
    securityStamp: randomUUID(),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 30 * DAY).toISOString(),
    ...overrides,
  };
}

describe('refresh token helpers', () => {
  it('generates high-entropy tokens and hashes them as SHA-256 hex', () => {
    const { token, tokenHash } = newRefreshToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRefreshToken(token)).toBe(tokenHash);
    expect(newRefreshToken().token).not.toBe(token);
  });
});

describe('RefreshTokenRepository', () => {
  it('stores a token by hash with a TTL and finds it', async () => {
    const token = makeToken();
    await tokens.create(token);
    await expect(tokens.find(token.tokenHash)).resolves.toEqual(token);

    const { Item } = await table.db.doc.send(
      new GetCommand({
        TableName: table.db.tableName,
        Key: { pk: `TOKEN#${token.tokenHash}`, sk: 'TOKEN' },
      }),
    );
    expect(Item?.ttl).toBe(Math.floor(new Date(token.expiresAt).getTime() / 1000));
  });

  it('never stores the token itself', async () => {
    const { token, tokenHash } = newRefreshToken();
    await tokens.create(makeToken({ tokenHash }));
    const { Item } = await table.db.doc.send(
      new GetCommand({
        TableName: table.db.tableName,
        Key: { pk: `TOKEN#${tokenHash}`, sk: 'TOKEN' },
      }),
    );
    expect(JSON.stringify(Item)).not.toContain(token);
  });

  it('refuses a duplicate hash', async () => {
    const token = makeToken();
    await tokens.create(token);
    await expect(tokens.create(token)).rejects.toBeInstanceOf(ConflictError);
  });

  it('treats expired tokens as absent before TTL deletes them', async () => {
    const token = makeToken({
      expiresAt: new Date(table.clock.now().getTime() + 1000).toISOString(),
    });
    await tokens.create(token);
    await expect(tokens.find(token.tokenHash)).resolves.toBeDefined();
    table.clock.advance(1000);
    await expect(tokens.find(token.tokenHash)).resolves.toBeUndefined();
  });

  it('returns undefined for an unknown hash', async () => {
    await expect(tokens.find(newRefreshToken().tokenHash)).resolves.toBeUndefined();
  });
});

describe('RefreshTokenRepository.rotate', () => {
  it('replaces the old token with the new one', async () => {
    const old = makeToken();
    await tokens.create(old);
    const next = makeToken({ userId: old.userId, deviceIdentifier: old.deviceIdentifier });
    await expect(tokens.rotate(old.tokenHash, next)).resolves.toEqual(next);
    await expect(tokens.find(old.tokenHash)).resolves.toBeUndefined();
    await expect(tokens.find(next.tokenHash)).resolves.toEqual(next);
  });

  it('refuses to reuse a token that was already rotated', async () => {
    const old = makeToken();
    await tokens.create(old);
    const same = { userId: old.userId, deviceIdentifier: old.deviceIdentifier };
    await tokens.rotate(old.tokenHash, makeToken(same));
    const replay = makeToken(same);
    await expect(tokens.rotate(old.tokenHash, replay)).rejects.toBeInstanceOf(
      InvalidRefreshTokenError,
    );
    await expect(tokens.find(replay.tokenHash)).resolves.toBeUndefined();
  });

  it('lets only one of two concurrent rotations of one token succeed', async () => {
    const old = makeToken();
    await tokens.create(old);
    const same = { userId: old.userId, deviceIdentifier: old.deviceIdentifier };
    const a = makeToken(same);
    const b = makeToken(same);
    const results = await Promise.allSettled([
      tokens.rotate(old.tokenHash, a),
      tokens.rotate(old.tokenHash, b),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const stored = await Promise.all([tokens.find(a.tokenHash), tokens.find(b.tokenHash)]);
    expect(stored.filter(Boolean)).toHaveLength(1);
  });

  it('refuses an expired token', async () => {
    const old = makeToken({
      expiresAt: new Date(table.clock.now().getTime() + 1000).toISOString(),
    });
    await tokens.create(old);
    table.clock.advance(2000);
    await expect(
      tokens.rotate(
        old.tokenHash,
        makeToken({ userId: old.userId, deviceIdentifier: old.deviceIdentifier }),
      ),
    ).rejects.toBeInstanceOf(InvalidRefreshTokenError);
  });

  it('refuses a token presented for another user or device, and keeps it', async () => {
    const old = makeToken();
    await tokens.create(old);
    await expect(
      tokens.rotate(old.tokenHash, makeToken({ deviceIdentifier: old.deviceIdentifier })),
    ).rejects.toBeInstanceOf(InvalidRefreshTokenError);
    await expect(
      tokens.rotate(old.tokenHash, makeToken({ userId: old.userId })),
    ).rejects.toBeInstanceOf(InvalidRefreshTokenError);
    await expect(tokens.find(old.tokenHash)).resolves.toEqual(old);
  });

  it('refuses an unknown token', async () => {
    await expect(tokens.rotate(newRefreshToken().tokenHash, makeToken())).rejects.toBeInstanceOf(
      InvalidRefreshTokenError,
    );
  });
});

describe('RefreshTokenRepository revocation', () => {
  it('revoke deletes one token and reports whether it existed', async () => {
    const token = makeToken();
    await tokens.create(token);
    await expect(tokens.revoke(token.tokenHash)).resolves.toBe(true);
    await expect(tokens.find(token.tokenHash)).resolves.toBeUndefined();
    await expect(tokens.revoke(token.tokenHash)).resolves.toBe(false);
  });

  it('revokeDevice deletes only that device’s tokens', async () => {
    const userId = randomUUID();
    const device = randomUUID();
    const other = randomUUID();
    const deviceTokens = await Promise.all(
      [1, 2].map(() => tokens.create(makeToken({ userId, deviceIdentifier: device }))),
    );
    const kept = await tokens.create(makeToken({ userId, deviceIdentifier: other }));

    await expect(tokens.revokeDevice(userId, device)).resolves.toBe(2);
    for (const token of deviceTokens) {
      await expect(tokens.find(token.tokenHash)).resolves.toBeUndefined();
    }
    await expect(tokens.find(kept.tokenHash)).resolves.toEqual(kept);
  });

  it('revokeDevice does not match a device whose identifier extends another', async () => {
    const userId = randomUUID();
    const kept = await tokens.create(makeToken({ userId, deviceIdentifier: 'abc-longer' }));
    await tokens.create(makeToken({ userId, deviceIdentifier: 'abc' }));
    await expect(tokens.revokeDevice(userId, 'abc')).resolves.toBe(1);
    await expect(tokens.find(kept.tokenHash)).resolves.toEqual(kept);
  });

  it('revokeAllForUser deletes every token of the user, in batches, and no others', async () => {
    const userId = randomUUID();
    // More than one BatchWriteItem (25 items) worth.
    const mine = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        tokens.create(makeToken({ userId, deviceIdentifier: `device-${i % 3}` })),
      ),
    );
    const someoneElse = await tokens.create(makeToken());

    await expect(tokens.revokeAllForUser(userId)).resolves.toBe(30);
    const remaining = await Promise.all(mine.map((t) => tokens.find(t.tokenHash)));
    expect(remaining.filter(Boolean)).toHaveLength(0);
    await expect(tokens.find(someoneElse.tokenHash)).resolves.toEqual(someoneElse);
    await expect(tokens.revokeAllForUser(userId)).resolves.toBe(0);
  });
});
