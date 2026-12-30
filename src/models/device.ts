/**
 * A client installation a user has logged in from. Follows Vaultwarden's `devices` table
 * (src/db/models/device.rs): the device is identified by the client-generated identifier the
 * client sends as `deviceIdentifier` at login, scoped to the user, and that identifier is the
 * `device` claim in access tokens.
 */

/** A Bitwarden `DeviceType` value (0 Android, 2 Chrome extension, 9 Chrome browser, ...). */
export type DeviceType = number;

export interface Device {
  /** Client-generated identifier (normally a UUID), unique per user. */
  identifier: string;
  userId: string;
  name: string;
  type: DeviceType;
  createdAt: string;
  /** Last time the device logged in or refreshed its token. */
  updatedAt: string;

  /** Push registration for mobile notifications (#50). */
  pushUuid?: string;
  pushToken?: string;
  /** Hash of the "remember me" token for two-step login on this device (#26). */
  twoFactorRememberHash?: string;
  /** Trusted-device keys, set by `PUT /api/devices/<id>/keys` (#29). Client-encrypted. */
  encryptedUserKey?: string;
  encryptedPublicKey?: string;
  encryptedPrivateKey?: string;
}

/** Fields `DeviceRepository.update` may change. */
export type DeviceUpdate = Partial<Omit<Device, 'identifier' | 'userId' | 'createdAt'>>;
