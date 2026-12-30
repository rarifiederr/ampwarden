/**
 * A `/api/config` response as Vaultwarden returns it, for the contract test. Built from
 * Vaultwarden's `config()` handler in `src/api/core/mod.rs` with `DOMAIN` set to
 * `https://vault.example.test`, signups allowed and its default feature flags. Values differ
 * from Ampwarden's (name, version, flags); the contract test compares the shape: keys, nesting
 * and JSON types.
 */
export const VAULTWARDEN_CONFIG = {
  version: '2025.12.0',
  gitHash: 'f1a2b3c4',
  server: {
    name: 'Vaultwarden',
    url: 'https://github.com/dani-garcia/vaultwarden',
  },
  settings: {
    disableUserRegistration: false,
  },
  environment: {
    vault: 'https://vault.example.test',
    api: 'https://vault.example.test/api',
    identity: 'https://vault.example.test/identity',
    notifications: 'https://vault.example.test/notifications',
    sso: '',
    cloudRegion: null,
  },
  push: {
    pushTechnology: 0,
    vapidPublicKey: null,
  },
  featureStates: {
    'duo-redirect': true,
    'email-verification': true,
    'unauth-ui-refresh': true,
  },
  object: 'config',
} as const;
