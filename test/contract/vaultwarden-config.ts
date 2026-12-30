/**
 * A `/api/config` response as Vaultwarden 1.36.0 returns it, for the contract test. Built from
 * the `config()` handler in Vaultwarden's `src/api/core/mod.rs` at tag 1.36.0, with `DOMAIN` set
 * to `https://vault.example.test`, signups allowed and its default feature flags.
 *
 * Vaultwarden's unreleased `main` already reports `2026.6.0` and adds
 * `settings.suppressOnboardingInterstitials`, `environment.fillAssistRules` and
 * `communication: null`. Update this fixture to the release that ships them, and decide then
 * whether Ampwarden follows (docs/compatibility.md).
 *
 * Values differ from Ampwarden's (name, flags); the contract test compares the shape: keys,
 * nesting and JSON types.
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
    'pm-19148-innovation-archive': true,
  },
  object: 'config',
} as const;
