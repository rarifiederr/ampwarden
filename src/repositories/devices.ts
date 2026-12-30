import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { Device, DeviceUpdate } from '../models/device';
import { assertNoStorageAttributes, isConditionFailure, stripStorage, type Db } from './client';
import { ConflictError } from './errors';
import { deviceKey, devicePrefix, userKey } from './keys';

const IMMUTABLE_FIELDS = new Set(['identifier', 'userId', 'createdAt']);

/** A user's devices, stored under the user's partition (docs/data-model.md, "Device"). */
export class DeviceRepository {
  constructor(private readonly db: Db) {}

  async get(userId: string, identifier: string): Promise<Device | undefined> {
    const { Item } = await this.db.doc.send(
      new GetCommand({
        TableName: this.db.tableName,
        Key: deviceKey(userId, identifier),
        ConsistentRead: true,
      }),
    );
    return Item ? stripStorage<Device>(Item) : undefined;
  }

  /** All of a user's devices, in identifier order. */
  async listByUser(userId: string): Promise<Device[]> {
    const devices: Device[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.doc.send(
        new QueryCommand({
          TableName: this.db.tableName,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': userKey(userId).pk, ':prefix': devicePrefix },
          ConsistentRead: true,
          ExclusiveStartKey,
        }),
      );
      devices.push(...(page.Items ?? []).map((item) => stripStorage<Device>(item)));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return devices;
  }

  /**
   * Creates a device.
   * @throws ConflictError if the user already has a device with this identifier.
   */
  async create(device: Device): Promise<Device> {
    assertNoStorageAttributes(device, 'DeviceRepository.create');
    try {
      await this.db.doc.send(
        new PutCommand({
          TableName: this.db.tableName,
          Item: { ...device, ...deviceKey(device.userId, device.identifier), entity: 'Device' },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    } catch (error) {
      if (isConditionFailure(error)) throw new ConflictError('device');
      throw error;
    }
    return device;
  }

  /**
   * Changes device fields and sets `updatedAt` (also the way to record a login). A field set
   * to `undefined` is removed.
   * @throws ConflictError if the device does not exist.
   */
  async update(userId: string, identifier: string, changes: DeviceUpdate): Promise<Device> {
    assertNoStorageAttributes(changes, 'DeviceRepository.update');
    const names: Record<string, string> = { '#updatedAt': 'updatedAt' };
    const values: Record<string, unknown> = {
      ':updatedAt': changes.updatedAt ?? this.db.now().toISOString(),
    };
    const sets = ['#updatedAt = :updatedAt'];
    const removes: string[] = [];
    let index = 0;
    for (const [field, value] of Object.entries(changes)) {
      if (field === 'updatedAt') continue;
      if (IMMUTABLE_FIELDS.has(field)) {
        throw new TypeError(`DeviceRepository.update cannot change ${field}`);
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
    try {
      const { Attributes } = await this.db.doc.send(
        new UpdateCommand({
          TableName: this.db.tableName,
          Key: deviceKey(userId, identifier),
          UpdateExpression:
            `SET ${sets.join(', ')}` + (removes.length ? ` REMOVE ${removes.join(', ')}` : ''),
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return stripStorage<Device>(Attributes ?? {});
    } catch (error) {
      if (isConditionFailure(error)) throw new ConflictError('device');
      throw error;
    }
  }

  /**
   * Deletes a device. Returns whether it existed. Callers also revoke the device's refresh
   * tokens (`RefreshTokenRepository.revokeDevice`). A token that revocation misses still
   * stops working, because rotation requires the device to exist.
   */
  async delete(userId: string, identifier: string): Promise<boolean> {
    const { Attributes } = await this.db.doc.send(
      new DeleteCommand({
        TableName: this.db.tableName,
        Key: deviceKey(userId, identifier),
        ReturnValues: 'ALL_OLD',
      }),
    );
    return Attributes !== undefined;
  }
}
