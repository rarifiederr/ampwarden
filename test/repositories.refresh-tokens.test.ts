import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashRefreshToken, newRefreshToken } from '../src/crypto/refresh-token';
import type { RefreshToken } from '../src/models';
import {
  ConflictError,
  DeviceRepository,
  InvalidRefreshTokenError,
  RefreshTokenRepository,
} from '../src/repositories';
import { createTestTable, type TestTable } from './dynamodb';

const DAY = 24 * 60 * 60 * 1000;

let table: TestTable;
let tokens: RefreshTokenRepository;
let devices: DeviceRepository;

beforeAll(async () => {
  table = await createTestTable();
  tokens = new RefreshTokenRepository(table.db);
  devices = new DeviceRepository(table.db);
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

/** Stores a token for a device that exists, as login does. */
async function issue(overrides: Partial<RefreshToken> = {}): Promise<RefreshToken> {
  const token = makeToken(overrides);
  if (!(await devices.get(token.userId, token.deviceIdentifier))) {
    const now = table.clock.now().toISOString();
    await devices.create({
      identifier: token.deviceIdentifier,
      userId: token.userId,
      name: 'cli',
      type: 8,
      createdAt: now,
      updatedAt: now,
    });
  }
  return tokens.create(token);
}

/** The token a refresh of `old` would issue: same user, device and stamp. */
const successor = (old: RefreshToken, overrides: Partial<RefreshToken> = {}) =>
  makeToken({
    userId: old.userId,
    deviceIdentifier: old.deviceIdentifier,
    securityStamp: old.securityStamp,
    ...overrides,
  });

const rawItem = async (tokenHash: string) =>
  (
    await table.db.doc.send(
      new GetCommand({
        TableName: table.db.tableName,
        Key: { pk: `TOKEN#${tokenHash}`, sk: 'TOKEN' },
      }),
    )
  ).Item;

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
    const token = await issue();
    await expect(tokens.find(token.tokenHash)).resolves.toEqual(token);
    expect((await rawItem(token.tokenHash))?.ttl).toBe(
      Math.floor(new Date(token.expiresAt).getTime() / 1000),
    );
  });

  it('never stores the token itself', async () => {
    const { token, tokenHash } = newRefreshToken();
    await issue({ tokenHash });
    expect(JSON.stringify(await rawItem(tokenHash))).not.toContain(token);
  });

  it('refuses a duplicate hash', async () => {
    const token = await issue();
    await expect(tokens.create(token)).rejects.toBeInstanceOf(ConflictError);
  });

  it('refuses storage attributes in the token, so keys cannot be redirected', async () => {
    const token = { ...makeToken(), gsi1pk: 'USER#victim' } as RefreshToken;
    await expect(tokens.create(token)).rejects.toThrow(TypeError);
    await expect(tokens.find(token.tokenHash)).resolves.toBeUndefined();
  });

  it('treats expired tokens as absent before TTL deletes them', async () => {
    const token = await issue({
      expiresAt: new Date(table.clock.now().getTime() + 1000).toISOString(),
    });
    await expect(tokens.find(token.tokenHash)).resolves.toBeDefined();
    table.clock.advance(1000);
    await expect(tokens.find(token.tokenHash)).resolves.toBeUndefined();
  });

  it('agrees with rotate on expiry within the last second', async () => {
    // Expires 500 ms into a second; now is 300 ms before that, in the same second.
    table.clock.current = new Date('2027-01-01T00:00:10.200Z');
    const token = await issue({ expiresAt: '2027-01-01T00:00:10.500Z' });
    const found = await tokens.find(token.tokenHash);
    const rotated = await tokens.rotate(token.tokenHash, successor(token)).then(
      () => true,
      () => false,
    );
    expect(found !== undefined).toBe(rotated);
  });

  it('returns undefined for an unknown hash', async () => {
    await expect(tokens.find(newRefreshToken().tokenHash)).resolves.toBeUndefined();
  });
});

describe('RefreshTokenRepository.rotate', () => {
  it('replaces the old token with the new one', async () => {
    const old = await issue();
    const next = successor(old);
    await expect(tokens.rotate(old.tokenHash, next)).resolves.toEqual(next);
    await expect(tokens.find(old.tokenHash)).resolves.toBeUndefined();
    await expect(tokens.find(next.tokenHash)).resolves.toEqual(next);
  });

  it('refuses to reuse a token that was already rotated', async () => {
    const old = await issue();
    await tokens.rotate(old.tokenHash, successor(old));
    const replay = successor(old);
    await expect(tokens.rotate(old.tokenHash, replay)).rejects.toBeInstanceOf(
      InvalidRefreshTokenError,
    );
    await expect(tokens.find(replay.tokenHash)).resolves.toBeUndefined();
  });

  it('lets only one of two concurrent rotations of one token succeed', async () => {
    const old = await issue();
    const a = successor(old);
    const b = successor(old);
    const results = await Promise.allSettled([
      tokens.rotate(old.tokenHash, a),
      tokens.rotate(old.tokenHash, b),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(InvalidRefreshTokenError);
    const stored = await Promise.all([tokens.find(a.tokenHash), tokens.find(b.tokenHash)]);
    expect(stored.filter(Boolean)).toHaveLength(1);
  });

  it('refuses an expired token', async () => {
    const old = await issue({
      expiresAt: new Date(table.clock.now().getTime() + 1000).toISOString(),
    });
    table.clock.advance(2000);
    await expect(tokens.rotate(old.tokenHash, successor(old))).rejects.toBeInstanceOf(
      InvalidRefreshTokenError,
    );
  });

  it('refuses a token presented for another user or device, and keeps it', async () => {
    const old = await issue();
    const other = await issue();
    for (const next of [
      successor(old, { userId: other.userId, deviceIdentifier: other.deviceIdentifier }),
      successor(old, { deviceIdentifier: randomUUID() }),
    ]) {
      await expect(tokens.rotate(old.tokenHash, next)).rejects.toBeInstanceOf(
        InvalidRefreshTokenError,
      );
    }
    await expect(tokens.find(old.tokenHash)).resolves.toEqual(old);
  });

  it('refuses a token issued under an older security stamp', async () => {
    const old = await issue();
    await expect(
      tokens.rotate(old.tokenHash, successor(old, { securityStamp: randomUUID() })),
    ).rejects.toBeInstanceOf(InvalidRefreshTokenError);
    await expect(tokens.find(old.tokenHash)).resolves.toEqual(old);
  });

  it('refuses a token whose device was deleted, even if revocation missed it', async () => {
    const old = await issue();
    await devices.delete(old.userId, old.deviceIdentifier);
    const next = successor(old);
    await expect(tokens.rotate(old.tokenHash, next)).rejects.toBeInstanceOf(
      InvalidRefreshTokenError,
    );
    await expect(tokens.find(next.tokenHash)).resolves.toBeUndefined();
  });

  it('reports a colliding successor hash and keeps the old token', async () => {
    const old = await issue();
    const existing = await issue({ userId: old.userId, deviceIdentifier: old.deviceIdentifier });
    await expect(
      tokens.rotate(old.tokenHash, successor(old, { tokenHash: existing.tokenHash })),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(tokens.find(old.tokenHash)).resolves.toEqual(old);
  });

  it('refuses an unknown token', async () => {
    const known = await issue();
    await expect(
      tokens.rotate(newRefreshToken().tokenHash, successor(known)),
    ).rejects.toBeInstanceOf(InvalidRefreshTokenError);
  });
});

describe('RefreshTokenRepository revocation', () => {
  it('revoke deletes one token and reports whether it existed', async () => {
    const token = await issue();
    await expect(tokens.revoke(token.tokenHash)).resolves.toBe(true);
    await expect(tokens.find(token.tokenHash)).resolves.toBeUndefined();
    await expect(tokens.revoke(token.tokenHash)).resolves.toBe(false);
  });

  it('revokeDevice deletes only that device’s tokens', async () => {
    const userId = randomUUID();
    const device = randomUUID();
    const deviceTokens = [
      await issue({ userId, deviceIdentifier: device }),
      await issue({ userId, deviceIdentifier: device }),
    ];
    const kept = await issue({ userId, deviceIdentifier: randomUUID() });

    await expect(tokens.revokeDevice(userId, device)).resolves.toBe(2);
    for (const token of deviceTokens) {
      await expect(tokens.find(token.tokenHash)).resolves.toBeUndefined();
    }
    await expect(tokens.find(kept.tokenHash)).resolves.toEqual(kept);
  });

  it('revokeDevice does not match a device whose identifier extends another', async () => {
    const userId = randomUUID();
    const kept = await issue({ userId, deviceIdentifier: 'abc-longer' });
    await issue({ userId, deviceIdentifier: 'abc' });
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
    const someoneElse = await issue();

    await expect(tokens.revokeAllForUser(userId)).resolves.toBe(30);
    const remaining = await Promise.all(mine.map((t) => tokens.find(t.tokenHash)));
    expect(remaining.filter(Boolean)).toHaveLength(0);
    await expect(tokens.find(someoneElse.tokenHash)).resolves.toEqual(someoneElse);
    await expect(tokens.revokeAllForUser(userId)).resolves.toBe(0);
  });

  it('revokeAllForUser pages through more than 1 MB of index results', async () => {
    const userId = randomUUID();
    // Query pages are limited by the data read before projection, so padding forces paging.
    const padding = 'x'.repeat(300_000);
    const hashes = Array.from({ length: 5 }, () => newRefreshToken().tokenHash);
    for (const tokenHash of hashes) {
      const token = makeToken({ userId, deviceIdentifier: 'padded', tokenHash });
      await table.db.doc.send(
        new PutCommand({
          TableName: table.db.tableName,
          Item: {
            ...token,
            pk: `TOKEN#${tokenHash}`,
            sk: 'TOKEN',
            gsi1pk: `USER#${userId}`,
            gsi1sk: `TOKEN#padded#${tokenHash}`,
            entity: 'RefreshToken',
            ttl: Math.floor(new Date(token.expiresAt).getTime() / 1000),
            padding,
          },
        }),
      );
    }
    await expect(tokens.revokeAllForUser(userId)).resolves.toBe(5);
    for (const tokenHash of hashes) {
      await expect(tokens.find(tokenHash)).resolves.toBeUndefined();
    }
  });

  it('ignores items under the token prefix that are not refresh tokens', async () => {
    const userId = randomUUID();
    await table.db.doc.send(
      new PutCommand({
        TableName: table.db.tableName,
        Item: {
          pk: `USER#${userId}`,
          sk: 'DEVICE#planted',
          gsi1pk: `USER#${userId}`,
          gsi1sk: 'TOKEN#zz',
          entity: 'Device',
        },
      }),
    );
    const real = await issue({ userId });
    await expect(tokens.revokeAllForUser(userId)).resolves.toBe(1);
    await expect(tokens.find(real.tokenHash)).resolves.toBeUndefined();
  });
});
