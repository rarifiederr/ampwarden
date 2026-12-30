import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../src/models';
import {
  ConflictError,
  EmailTakenError,
  InvalidKeyError,
  UserRepository,
} from '../src/repositories';
import { createTestTable, type TestTable } from './dynamodb';

let table: TestTable;
let users: UserRepository;

beforeAll(async () => {
  table = await createTestTable();
  users = new UserRepository(table.db);
});

afterAll(async () => {
  await table?.drop();
});

function makeUser(overrides: Partial<User> = {}): User {
  const now = table.clock.now().toISOString();
  return {
    id: randomUUID(),
    email: `${randomUUID()}@example.test`,
    name: 'Test User',
    enabled: true,
    passwordHash: 'c2VydmVyLWhhc2g=',
    passwordSalt: 'c2FsdA==',
    passwordIterations: 600_000,
    kdf: { type: 0, iterations: 600_000 },
    key: '2.aGVsbG8=|d29ybGQ=|bWFj',
    securityStamp: randomUUID(),
    revisionDate: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('UserRepository.create', () => {
  it('stores a user that reads back unchanged by id and by email', async () => {
    const user = makeUser({
      publicKey: 'cHVibGlj',
      privateKey: '2.cHJpdmF0ZQ==|aXY=|bWFj',
      kdf: { type: 1, iterations: 3, memory: 64, parallelism: 4 },
    });
    await users.create(user);
    await expect(users.getById(user.id)).resolves.toEqual(user);
    await expect(users.getByEmail(user.email)).resolves.toEqual(user);
  });

  it('normalizes the email and finds it case-insensitively', async () => {
    const local = randomUUID();
    const user = makeUser({ email: `  ${local.toUpperCase()}@Example.TEST ` });
    const stored = await users.create(user);
    expect(stored.email).toBe(`${local}@example.test`);
    await expect(users.getByEmail(`${local.toUpperCase()}@EXAMPLE.test`)).resolves.toMatchObject({
      id: user.id,
    });
  });

  it('refuses a second account with the same email, whatever its case', async () => {
    const first = makeUser();
    await users.create(first);
    const second = makeUser({ email: first.email.toUpperCase() });
    await expect(users.create(second)).rejects.toBeInstanceOf(EmailTakenError);
    await expect(users.getById(second.id)).resolves.toBeUndefined();
  });

  it('lets exactly one of two concurrent sign-ups with one email win', async () => {
    const email = `${randomUUID()}@example.test`;
    const results = await Promise.allSettled([
      users.create(makeUser({ email })),
      users.create(makeUser({ email })),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toBeInstanceOf(EmailTakenError);
  });

  it('refuses a duplicate id and leaves the new email unclaimed', async () => {
    const user = makeUser();
    await users.create(user);
    const duplicate = makeUser({ id: user.id });
    await expect(users.create(duplicate)).rejects.toBeInstanceOf(ConflictError);
    await expect(users.getByEmail(duplicate.email)).resolves.toBeUndefined();
  });

  it('keeps storage attributes out of the returned entity', async () => {
    const user = makeUser();
    await users.create(user);
    const read = (await users.getById(user.id)) as unknown as Record<string, unknown>;
    for (const attribute of ['pk', 'sk', 'entity', 'gsi1pk', 'ttl']) {
      expect(read).not.toHaveProperty(attribute);
    }
  });

  it('rejects emails that are too long, contain control characters or are not valid UTF-16', async () => {
    for (const email of [
      `${'a'.repeat(308)}@example.test`,
      'a\n@example.test',
      'a\u0000@example.test',
      'a\uD800@example.test',
    ]) {
      await expect(users.create(makeUser({ email }))).rejects.toBeInstanceOf(InvalidKeyError);
    }
    // 320 characters is the longest accepted address.
    await expect(
      users.create(makeUser({ email: `${'a'.repeat(307)}@example.test` })),
    ).resolves.toBeDefined();
  });

  it('rejects ids that would break key segments', async () => {
    await expect(users.create(makeUser({ id: 'a#b' }))).rejects.toBeInstanceOf(InvalidKeyError);
    await expect(users.getById('')).rejects.toBeInstanceOf(InvalidKeyError);
  });
});

describe('UserRepository lookups', () => {
  it('returns undefined for unknown ids and emails', async () => {
    await expect(users.getById(randomUUID())).resolves.toBeUndefined();
    await expect(users.getByEmail('nobody@example.test')).resolves.toBeUndefined();
  });

  it('ignores a stale guard whose user now has another email', async () => {
    const user = makeUser();
    await users.create(user);
    const stale = `${randomUUID()}@example.test`;
    await table.db.doc.send(
      new PutCommand({
        TableName: table.db.tableName,
        Item: { pk: `EMAIL#${stale}`, sk: 'EMAIL', entity: 'EmailGuard', userId: user.id },
      }),
    );
    await expect(users.getByEmail(stale)).resolves.toBeUndefined();
  });
});

describe('UserRepository.update', () => {
  it('moves the revision date, so other devices resync profile and key changes', async () => {
    const user = makeUser();
    await users.create(user);
    table.clock.advance(1000);
    const updated = await users.update(user.id, { avatarColor: '#aabbcc' });
    expect(updated.revisionDate).toBe(table.clock.now().toISOString());
    expect(updated.revisionDate).not.toBe(user.revisionDate);
  });

  it('refuses storage attributes, which would move the item or schedule its deletion', async () => {
    const user = makeUser();
    await users.create(user);
    for (const field of ['gsi1pk', 'gsi1sk', 'gsi2pk', 'ttl', 'entity', 'pk']) {
      await expect(users.update(user.id, { [field]: 'x' } as never)).rejects.toThrow(TypeError);
    }
    await expect(
      users.create({ ...makeUser(), gsi1pk: 'USER#victim' } as unknown as User),
    ).rejects.toThrow(TypeError);
  });

  it('changes fields, removes undefined ones and sets updatedAt', async () => {
    const user = makeUser({ passwordHint: 'hint' });
    await users.create(user);
    table.clock.advance(1000);
    const updated = await users.update(user.id, {
      name: 'Renamed',
      securityStamp: 'new-stamp',
      passwordHint: undefined,
    });
    expect(updated).toMatchObject({ name: 'Renamed', securityStamp: 'new-stamp' });
    expect(updated).not.toHaveProperty('passwordHint');
    expect(updated.updatedAt).toBe(table.clock.now().toISOString());
    await expect(users.getById(user.id)).resolves.toEqual(updated);
  });

  it('applies only while the revision date matches', async () => {
    const user = makeUser();
    await users.create(user);
    await expect(
      users.update(user.id, { name: 'ok' }, { ifRevisionDate: user.revisionDate }),
    ).resolves.toMatchObject({ name: 'ok' });

    table.clock.advance(1000);
    await users.bumpRevisionDate(user.id);
    await expect(
      users.update(user.id, { name: 'stale' }, { ifRevisionDate: user.revisionDate }),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(users.getById(user.id)).resolves.toMatchObject({ name: 'ok' });
  });

  it('fails for a missing user instead of creating one', async () => {
    const id = randomUUID();
    await expect(users.update(id, { name: 'ghost' })).rejects.toBeInstanceOf(ConflictError);
    await expect(users.getById(id)).resolves.toBeUndefined();
  });

  it('refuses fields that have dedicated methods', async () => {
    const user = makeUser();
    await users.create(user);
    for (const field of ['email', 'id', 'revisionDate', 'createdAt', 'updatedAt']) {
      await expect(users.update(user.id, { [field]: 'x' } as never)).rejects.toThrow(TypeError);
    }
  });
});

describe('UserRepository.changeEmail', () => {
  it('moves the user and the uniqueness guard to the new email', async () => {
    const user = makeUser();
    await users.create(user);
    const next = `${randomUUID()}@EXAMPLE.test`;
    await users.changeEmail(user.id, user.email, next);

    await expect(users.getByEmail(next)).resolves.toMatchObject({
      id: user.id,
      email: next.toLowerCase(),
    });
    await expect(users.getByEmail(user.email)).resolves.toBeUndefined();
    // The old address is free for someone else.
    await expect(users.create(makeUser({ email: user.email }))).resolves.toBeDefined();
  });

  it('refuses an email another user holds and changes nothing', async () => {
    const a = makeUser();
    const b = makeUser();
    await users.create(a);
    await users.create(b);
    await expect(users.changeEmail(a.id, a.email, b.email)).rejects.toBeInstanceOf(EmailTakenError);
    await expect(users.getByEmail(a.email)).resolves.toMatchObject({ id: a.id });
    await expect(users.getByEmail(b.email)).resolves.toMatchObject({ id: b.id });
  });

  it('treats a change to the same email in another case as a no-op', async () => {
    const user = makeUser();
    await users.create(user);
    await expect(
      users.changeEmail(user.id, user.email, user.email.toUpperCase()),
    ).resolves.toBeUndefined();
    await expect(users.getByEmail(user.email)).resolves.toEqual(user);
  });

  it('moves the revision date', async () => {
    const user = makeUser();
    await users.create(user);
    table.clock.advance(1000);
    const next = `${randomUUID()}@example.test`;
    await users.changeEmail(user.id, user.email, next);
    await expect(users.getById(user.id)).resolves.toMatchObject({
      revisionDate: table.clock.now().toISOString(),
    });
  });

  it('fails if the current email is stale', async () => {
    const user = makeUser();
    await users.create(user);
    await expect(
      users.changeEmail(user.id, 'old@example.test', `${randomUUID()}@example.test`),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('cannot release a guard that belongs to another user', async () => {
    const a = makeUser();
    const b = makeUser();
    await users.create(a);
    await users.create(b);
    // b claims to currently hold a's email.
    await expect(
      users.changeEmail(b.id, a.email, `${randomUUID()}@example.test`),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(users.getByEmail(a.email)).resolves.toMatchObject({ id: a.id });
  });
});

describe('UserRepository revision date', () => {
  it('bumpRevisionDate sets and returns the current time', async () => {
    const user = makeUser();
    await users.create(user);
    table.clock.advance(5000);
    const revisionDate = await users.bumpRevisionDate(user.id);
    expect(revisionDate).toBe(table.clock.now().toISOString());
    await expect(users.getById(user.id)).resolves.toMatchObject({ revisionDate });
  });

  it('bumpRevisionDate fails for a missing user', async () => {
    await expect(users.bumpRevisionDate(randomUUID())).rejects.toBeInstanceOf(ConflictError);
  });

  it('revisionDateBump works inside a transaction and fails it for a missing user', async () => {
    const user = makeUser();
    await users.create(user);
    const send = (id: string) =>
      table.db.doc.send(
        new TransactWriteCommand({
          TransactItems: [users.revisionDateBump(id, '2027-06-01T00:00:00.000Z')],
        }),
      );
    await send(user.id);
    await expect(users.getById(user.id)).resolves.toMatchObject({
      revisionDate: '2027-06-01T00:00:00.000Z',
    });
    await expect(send(randomUUID())).rejects.toMatchObject({
      name: 'TransactionCanceledException',
    });
  });
});

describe('UserRepository.delete', () => {
  it('removes the user and frees the email', async () => {
    const user = makeUser();
    await users.create(user);
    await users.delete(user.id, user.email);
    await expect(users.getById(user.id)).resolves.toBeUndefined();
    const { Item } = await table.db.doc.send(
      new GetCommand({
        TableName: table.db.tableName,
        Key: { pk: `EMAIL#${user.email}`, sk: 'EMAIL' },
      }),
    );
    expect(Item).toBeUndefined();
  });

  it('fails without deleting anything if the email does not match', async () => {
    const user = makeUser();
    await users.create(user);
    await expect(users.delete(user.id, 'other@example.test')).rejects.toBeInstanceOf(ConflictError);
    await expect(users.getById(user.id)).resolves.toBeDefined();
  });
});
