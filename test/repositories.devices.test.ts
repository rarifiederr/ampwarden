import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Device } from '../src/models';
import {
  ConflictError,
  DeviceRepository,
  InvalidKeyError,
  UserRepository,
} from '../src/repositories';
import { createTestTable, type TestTable } from './dynamodb';

let table: TestTable;
let devices: DeviceRepository;

beforeAll(async () => {
  table = await createTestTable();
  devices = new DeviceRepository(table.db);
});

afterAll(async () => {
  await table?.drop();
});

function makeDevice(overrides: Partial<Device> = {}): Device {
  const now = table.clock.now().toISOString();
  return {
    identifier: randomUUID(),
    userId: randomUUID(),
    name: 'chrome',
    type: 2,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('DeviceRepository', () => {
  it('creates a device and reads it back unchanged', async () => {
    const device = makeDevice({ pushToken: 'push' });
    await devices.create(device);
    await expect(devices.get(device.userId, device.identifier)).resolves.toEqual(device);
  });

  it('scopes identifiers to the user', async () => {
    const identifier = randomUUID();
    const a = makeDevice({ identifier });
    const b = makeDevice({ identifier, name: 'other user' });
    await devices.create(a);
    await devices.create(b);
    await expect(devices.get(a.userId, identifier)).resolves.toEqual(a);
    await expect(devices.get(b.userId, identifier)).resolves.toEqual(b);
  });

  it('refuses a second device with the same identifier for one user', async () => {
    const device = makeDevice();
    await devices.create(device);
    await expect(devices.create({ ...device, name: 'again' })).rejects.toBeInstanceOf(
      ConflictError,
    );
  });

  it('lists only the user’s devices, past one page of results', async () => {
    const userId = randomUUID();
    // Large items force DynamoDB's 1 MB query pages, exercising pagination.
    const padding = 'x'.repeat(300_000);
    const mine = await Promise.all(
      Array.from({ length: 5 }, () =>
        devices.create(makeDevice({ userId, encryptedPrivateKey: padding })),
      ),
    );
    await devices.create(makeDevice());
    // The user's profile shares the partition and must not be listed.
    const now = table.clock.now().toISOString();
    await new UserRepository(table.db).create({
      id: userId,
      email: `${userId}@example.test`,
      enabled: true,
      passwordHash: 'h',
      passwordSalt: 's',
      passwordIterations: 600_000,
      kdf: { type: 0, iterations: 600_000 },
      key: 'k',
      securityStamp: 's',
      revisionDate: now,
      createdAt: now,
      updatedAt: now,
    });
    const listed = await devices.listByUser(userId);
    expect(listed.map((d) => d.identifier).toSorted()).toEqual(
      mine.map((d) => d.identifier).toSorted(),
    );
  });

  it('lists nothing for a user with no devices', async () => {
    await expect(devices.listByUser(randomUUID())).resolves.toEqual([]);
  });

  it('updates fields, removes undefined ones and records the time', async () => {
    const device = makeDevice({ pushToken: 'old' });
    await devices.create(device);
    table.clock.advance(60_000);
    const updated = await devices.update(device.userId, device.identifier, {
      name: 'renamed',
      pushToken: undefined,
    });
    expect(updated).toMatchObject({ name: 'renamed', createdAt: device.createdAt });
    expect(updated).not.toHaveProperty('pushToken');
    expect(updated.updatedAt).toBe(table.clock.now().toISOString());
    await expect(devices.get(device.userId, device.identifier)).resolves.toEqual(updated);
  });

  it('fails to update a missing device instead of creating one', async () => {
    const device = makeDevice();
    await expect(
      devices.update(device.userId, device.identifier, { name: 'ghost' }),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(devices.get(device.userId, device.identifier)).resolves.toBeUndefined();
  });

  it('refuses to change key fields', async () => {
    const device = makeDevice();
    await devices.create(device);
    for (const field of ['identifier', 'userId', 'createdAt']) {
      await expect(
        devices.update(device.userId, device.identifier, { [field]: 'x' } as never),
      ).rejects.toThrow(TypeError);
    }
  });

  it('refuses storage attributes in creates and updates', async () => {
    const device = makeDevice();
    await devices.create(device);
    for (const field of ['gsi1pk', 'gsi1sk', 'ttl', 'entity', 'pk', 'sk']) {
      await expect(
        devices.update(device.userId, device.identifier, { [field]: 'x' } as never),
      ).rejects.toThrow(TypeError);
    }
    const planted = { ...makeDevice(), pk: 'USER#victim', sk: 'DEVICE#planted' } as Device;
    await expect(devices.create(planted)).rejects.toThrow(TypeError);
    await expect(devices.listByUser('victim')).resolves.toEqual([]);
  });

  it('stores an explicit updatedAt, such as the login time', async () => {
    const device = makeDevice();
    await devices.create(device);
    const updated = await devices.update(device.userId, device.identifier, {
      updatedAt: '2027-02-02T02:02:02.000Z',
    });
    expect(updated.updatedAt).toBe('2027-02-02T02:02:02.000Z');
  });

  it('deletes a device and reports whether it existed', async () => {
    const device = makeDevice();
    await devices.create(device);
    await expect(devices.delete(device.userId, device.identifier)).resolves.toBe(true);
    await expect(devices.get(device.userId, device.identifier)).resolves.toBeUndefined();
    await expect(devices.delete(device.userId, device.identifier)).resolves.toBe(false);
  });

  it('rejects client identifiers that would break key segments', async () => {
    await expect(devices.create(makeDevice({ identifier: 'a#b' }))).rejects.toBeInstanceOf(
      InvalidKeyError,
    );
    for (const identifier of ['x'.repeat(129), 'a\u0000b', 'a\nb', '']) {
      await expect(devices.get(randomUUID(), identifier)).rejects.toBeInstanceOf(InvalidKeyError);
    }
    await expect(devices.get(randomUUID(), 'x'.repeat(128))).resolves.toBeUndefined();
  });
});
