# Bitwarden client API surface

Endpoint inventory derived from the route attributes in Vaultwarden (commit `d181d2a2c5dc`), which tracks what the official clients call. This lists paths only; request and response shapes come from the Bitwarden server and clients sources. Path segments in angle brackets are parameters.

Each group names the roadmap phase (milestone) that implements it.

Total routes listed: 280. Admin console routes (`/admin/*`) are Vaultwarden-specific and not listed; Ampwarden has its own admin issue.

## Identity

Phase: MVP (prelogin, register, token); SSO and WebAuthn login are out of scope or Extras

| Method | Path |
|---|---|
| POST | `/identity/connect/token` |
| POST | `/identity/accounts/prelogin` |
| POST | `/identity/accounts/prelogin/password` |
| POST | `/identity/accounts/register/send-verification-email` |
| POST | `/identity/accounts/register/verification-email-clicked` |
| POST | `/identity/accounts/register/finish` |
| GET | `/identity/accounts/webauthn/assertion-options` |
| GET | `/identity/sso/prevalidate` |
| GET | `/identity/connect/oidc-signin?<code>&<state>` |
| GET | `/identity/connect/oidc-signin?<state>&<error>&<error_description>` |
| GET | `/identity/connect/authorize?<data..>` |

## Server metadata and settings

Phase: MVP (config, alive, now, version, domains); HIBP is Extras

| Method | Path |
|---|---|
| GET | `/api/settings/domains` |
| POST | `/api/settings/domains` |
| PUT | `/api/settings/domains` |
| GET | `/api/hibp/breach?<username>` |
| GET | `/api/alive` |
| GET | `/api/now` |
| GET | `/api/version` |
| GET | `/api/config` |

## Accounts, devices, auth requests

Phase: MVP: profile, keys, revision-date, verify-password, knowndevice. Full vault: password/KDF/key rotation, email, delete, API key, devices, auth requests. SSO routes out of scope

| Method | Path |
|---|---|
| POST | `/api/accounts/set-password` |
| POST | `/api/sso-jit-provision-finish/password` |
| GET | `/api/accounts/profile` |
| PUT | `/api/accounts/profile` |
| POST | `/api/accounts/profile` |
| PUT | `/api/accounts/avatar` |
| GET | `/api/users/<user_id>/public-key` |
| GET | `/api/users/<user_id>/keys` |
| GET | `/api/accounts/keys` |
| POST | `/api/accounts/keys` |
| POST | `/api/accounts/password` |
| POST | `/api/accounts/kdf` |
| GET | `/api/accounts/key-management/key-rotation-data` |
| POST | `/api/accounts/key-management/rotate-user-account-keys` |
| POST | `/api/accounts/key-management/rotate-user-keys` |
| POST | `/api/accounts/key-management/user-key-id` |
| POST | `/api/accounts/security-stamp` |
| POST | `/api/accounts/email-token` |
| POST | `/api/accounts/email` |
| POST | `/api/accounts/verify-email` |
| POST | `/api/accounts/verify-email-token` |
| POST | `/api/accounts/delete-recover` |
| POST | `/api/accounts/delete-recover-token` |
| POST | `/api/accounts/delete` |
| DELETE | `/api/accounts` |
| GET | `/api/accounts/revision-date` |
| POST | `/api/accounts/password-hint` |
| POST | `/api/accounts/verify-password` |
| POST | `/api/accounts/api-key` |
| POST | `/api/accounts/rotate-api-key` |
| GET | `/api/devices/knowndevice` |
| GET | `/api/devices` |
| POST | `/api/devices/lost-trust` |
| POST | `/api/devices/untrust` |
| GET | `/api/devices/identifier/<device_id>` |
| POST | `/api/devices/identifier/<device_id>/token` |
| PUT | `/api/devices/identifier/<device_id>/token` |
| PUT | `/api/devices/identifier/<device_id>/clear-token` |
| POST | `/api/devices/identifier/<device_id>/clear-token` |
| PUT | `/api/devices/<device_id>/keys` |
| GET | `/api/tasks` |
| POST | `/api/auth-requests` |
| GET | `/api/auth-requests/<auth_request_id>` |
| PUT | `/api/auth-requests/<auth_request_id>` |
| GET | `/api/auth-requests/<auth_request_id>/response?<code>` |
| GET | `/api/auth-requests` |
| GET | `/api/auth-requests/pending` |

## Folders

Phase: MVP

| Method | Path |
|---|---|
| GET | `/api/folders` |
| GET | `/api/folders/<folder_id>` |
| POST | `/api/folders` |
| POST | `/api/folders/<folder_id>` |
| PUT | `/api/folders/<folder_id>` |
| POST | `/api/folders/<folder_id>/delete` |
| DELETE | `/api/folders/<folder_id>` |

## Sync and ciphers

Phase: MVP: sync, CRUD, trash, move, purge, import, archive. Full vault: attachments. Organizations: share, collections, admin variants

| Method | Path |
|---|---|
| GET | `/api/sync?<data..>` |
| GET | `/api/ciphers` |
| GET | `/api/ciphers/<cipher_id>` |
| GET | `/api/ciphers/<cipher_id>/admin` |
| GET | `/api/ciphers/<cipher_id>/details` |
| POST | `/api/ciphers/admin` |
| POST | `/api/ciphers/create` |
| POST | `/api/ciphers` |
| POST | `/api/ciphers/import` |
| PUT | `/api/ciphers/<cipher_id>/admin` |
| POST | `/api/ciphers/<cipher_id>/admin` |
| POST | `/api/ciphers/<cipher_id>` |
| PUT | `/api/ciphers/<cipher_id>` |
| POST | `/api/ciphers/<cipher_id>/partial` |
| PUT | `/api/ciphers/<cipher_id>/partial` |
| PUT | `/api/ciphers/<cipher_id>/collections_v2` |
| POST | `/api/ciphers/<cipher_id>/collections_v2` |
| PUT | `/api/ciphers/<cipher_id>/collections` |
| POST | `/api/ciphers/<cipher_id>/collections` |
| PUT | `/api/ciphers/<cipher_id>/collections-admin` |
| POST | `/api/ciphers/<cipher_id>/collections-admin` |
| PUT | `/api/ciphers/<cipher_id>/shared-folders_v2` |
| PUT | `/api/ciphers/<cipher_id>/shared-folders` |
| PUT | `/api/ciphers/<cipher_id>/shared-folders-admin` |
| POST | `/api/ciphers/<cipher_id>/share` |
| PUT | `/api/ciphers/<cipher_id>/share` |
| PUT | `/api/ciphers/share` |
| GET | `/api/ciphers/<cipher_id>/attachment/<attachment_id>` |
| GET | `/api/ciphers/<cipher_id>/attachment/<attachment_id>/admin` |
| POST | `/api/ciphers/<cipher_id>/attachment/v2` |
| POST | `/api/ciphers/<cipher_id>/attachment/<attachment_id>` |
| POST | `/api/ciphers/<cipher_id>/attachment` |
| POST | `/api/ciphers/<cipher_id>/attachment-admin` |
| POST | `/api/ciphers/<cipher_id>/attachment/<attachment_id>/share` |
| POST | `/api/ciphers/<cipher_id>/attachment/<attachment_id>/delete-admin` |
| POST | `/api/ciphers/<cipher_id>/attachment/<attachment_id>/delete` |
| DELETE | `/api/ciphers/<cipher_id>/attachment/<attachment_id>` |
| DELETE | `/api/ciphers/<cipher_id>/attachment/<attachment_id>/admin` |
| POST | `/api/ciphers/<cipher_id>/delete` |
| POST | `/api/ciphers/<cipher_id>/delete-admin` |
| PUT | `/api/ciphers/<cipher_id>/delete` |
| PUT | `/api/ciphers/<cipher_id>/delete-admin` |
| DELETE | `/api/ciphers/<cipher_id>` |
| DELETE | `/api/ciphers/<cipher_id>/admin` |
| DELETE | `/api/ciphers` |
| POST | `/api/ciphers/delete` |
| PUT | `/api/ciphers/delete` |
| DELETE | `/api/ciphers/admin` |
| POST | `/api/ciphers/delete-admin` |
| PUT | `/api/ciphers/delete-admin` |
| PUT | `/api/ciphers/<cipher_id>/restore` |
| PUT | `/api/ciphers/<cipher_id>/restore-admin` |
| PUT | `/api/ciphers/restore-admin` |
| PUT | `/api/ciphers/restore` |
| POST | `/api/ciphers/move` |
| PUT | `/api/ciphers/move` |
| POST | `/api/ciphers/purge?<organization..>` |
| POST | `/api/ciphers/purge` |
| PUT | `/api/ciphers/<cipher_id>/archive` |
| PUT | `/api/ciphers/archive` |
| PUT | `/api/ciphers/<cipher_id>/unarchive` |
| PUT | `/api/ciphers/unarchive` |

## Two-step login

Phase: Full vault

| Method | Path |
|---|---|
| POST | `/api/two-factor/get-authenticator` |
| POST | `/api/two-factor/authenticator` |
| PUT | `/api/two-factor/authenticator` |
| DELETE | `/api/two-factor/authenticator` |
| POST | `/api/two-factor/get-duo` |
| POST | `/api/two-factor/duo` |
| PUT | `/api/two-factor/duo` |
| DELETE | `/api/two-factor/duo` |
| POST | `/api/two-factor/send-email-login` |
| POST | `/api/two-factor/get-email` |
| POST | `/api/two-factor/send-email` |
| PUT | `/api/two-factor/email` |
| DELETE | `/api/two-factor/email` |
| GET | `/api/two-factor` |
| POST | `/api/two-factor/get-recover` |
| GET | `/api/two-factor/get-device-verification-settings` |
| POST | `/api/accounts/request-otp` |
| POST | `/api/accounts/verify-otp` |
| POST | `/api/two-factor/get-webauthn` |
| POST | `/api/two-factor/get-webauthn-challenge` |
| POST | `/api/two-factor/webauthn` |
| PUT | `/api/two-factor/webauthn` |
| DELETE | `/api/two-factor/webauthn` |
| DELETE | `/api/two-factor/webauthn/all` |
| POST | `/api/two-factor/get-yubikey` |
| POST | `/api/two-factor/yubikey` |
| PUT | `/api/two-factor/yubikey` |
| DELETE | `/api/two-factor/yubikey` |

## Sends

Phase: Full vault

| Method | Path |
|---|---|
| GET | `/api/sends` |
| GET | `/api/sends/<send_id>` |
| POST | `/api/sends` |
| POST | `/api/sends/file/v2` |
| POST | `/api/sends/<send_id>/file/<file_id>` |
| POST | `/api/sends/access` |
| POST | `/api/sends/access/file/<file_id>` |
| GET | `/api/sends/<send_id>/<file_id>?<t>` |
| PUT | `/api/sends/<send_id>` |
| DELETE | `/api/sends/<send_id>` |
| PUT | `/api/sends/<send_id>/remove-password` |

## Organizations, collections, groups, policies

Phase: Organizations phase; billing endpoints are stubs

| Method | Path |
|---|---|
| POST | `/api/organizations` |
| DELETE | `/api/organizations/<org_id>` |
| POST | `/api/organizations/<org_id>/leave` |
| GET | `/api/organizations/<org_id>` |
| PUT | `/api/organizations/<org_id>` |
| GET | `/api/collections` |
| GET | `/api/organizations/<identifier>/auto-enroll-status` |
| GET | `/api/organizations/<org_id>/collections` |
| GET | `/api/organizations/<org_id>/collections/details` |
| POST | `/api/organizations/<org_id>/collections` |
| POST | `/api/organizations/<org_id>/collections/bulk-access` |
| PUT | `/api/organizations/<org_id>/collections/<col_id>` |
| DELETE | `/api/organizations/<org_id>/collections/<col_id>` |
| DELETE | `/api/organizations/<org_id>/collections` |
| GET | `/api/organizations/<org_id>/collections/<col_id>/details` |
| GET | `/api/organizations/<org_id>/collections/<col_id>/users` |
| GET | `/api/ciphers/organization-details?<data..>` |
| GET | `/api/ciphers/organization-details/assigned?<data..>` |
| POST | `/api/organizations/domain/sso/verified` |
| GET | `/api/organizations/<org_id>/users?<data..>` |
| POST | `/api/organizations/<org_id>/keys` |
| POST | `/api/organizations/<org_id>/users/invite` |
| POST | `/api/organizations/<org_id>/users/reinvite` |
| POST | `/api/organizations/<org_id>/users/<member_id>/reinvite` |
| POST | `/api/organizations/<org_id>/users/<member_id>/accept` |
| POST | `/api/organizations/<org_id>/users/confirm` |
| POST | `/api/organizations/<org_id>/users/<member_id>/confirm` |
| GET | `/api/organizations/<org_id>/users/mini-details` |
| GET | `/api/organizations/<org_id>/users/<member_id>?<data..>` |
| PUT | `/api/organizations/<org_id>/users/<member_id>` |
| DELETE | `/api/organizations/<org_id>/users` |
| DELETE | `/api/organizations/<org_id>/users/<member_id>` |
| POST | `/api/organizations/<org_id>/users/public-keys` |
| POST | `/api/ciphers/import-organization?<query..>` |
| POST | `/api/ciphers/bulk-collections` |
| POST | `/api/ciphers/bulk-shared-folders` |
| GET | `/api/organizations/<org_id>/policies` |
| GET | `/api/organizations/<org_id>/policies/token?<token>` |
| GET | `/api/organizations/00000000-01DC-01DC-01DC-000000000000/policies/master-password` |
| GET | `/api/organizations/<org_id>/policies/master-password` |
| GET | `/api/organizations/<org_id>/policies/<pol_type>` |
| PUT | `/api/organizations/<org_id>/policies/<pol_type>` |
| GET | `/api/plans` |
| GET | `/api/organizations/<_org_id>/billing/vnext/warnings` |
| GET | `/api/organizations/<_org_id>/billing/vnext/self-host/metadata` |
| PUT | `/api/organizations/<org_id>/users/<member_id>/revoke` |
| PUT | `/api/organizations/<org_id>/users/revoke-self` |
| PUT | `/api/organizations/<org_id>/users/revoke` |
| PUT | `/api/organizations/<org_id>/users/<member_id>/restore/vnext` |
| PUT | `/api/organizations/<org_id>/users/<member_id>/restore` |
| PUT | `/api/organizations/<org_id>/users/restore` |
| GET | `/api/organizations/<org_id>/groups` |
| GET | `/api/organizations/<org_id>/groups/details` |
| POST | `/api/organizations/<org_id>/groups` |
| PUT | `/api/organizations/<org_id>/groups/<group_id>` |
| GET | `/api/organizations/<org_id>/groups/<group_id>/details` |
| DELETE | `/api/organizations/<org_id>/groups/<group_id>` |
| DELETE | `/api/organizations/<org_id>/groups` |
| GET | `/api/organizations/<org_id>/groups/<group_id>` |
| GET | `/api/organizations/<org_id>/groups/<group_id>/users` |
| GET | `/api/organizations/<org_id>/public-key` |
| GET | `/api/organizations/<org_id>/keys` |
| PUT | `/api/organizations/<org_id>/users/<member_id>/recover-account` |
| GET | `/api/organizations/<org_id>/users/keys/pending-v2-upgrades?<query..>` |
| POST | `/api/organizations/<org_id>/users/keys/v2-upgrades` |
| GET | `/api/organizations/<org_id>/private-key` |
| POST | `/api/organizations/<org_id>/keys/organization-key-id` |
| GET | `/api/organizations/<org_id>/users/<member_id>/reset-password-details` |
| PUT | `/api/organizations/<org_id>/users/<user_id>/reset-password-enrollment` |
| GET | `/api/organizations/<org_id>/export` |
| POST | `/api/organizations/<org_id>/api-key` |
| POST | `/api/organizations/<org_id>/rotate-api-key` |

## Emergency access

Phase: Organizations and sharing phase

| Method | Path |
|---|---|
| GET | `/api/emergency-access/trusted` |
| GET | `/api/emergency-access/granted` |
| GET | `/api/emergency-access/<emer_id>` |
| PUT | `/api/emergency-access/<emer_id>` |
| POST | `/api/emergency-access/<emer_id>` |
| DELETE | `/api/emergency-access/<emer_id>` |
| POST | `/api/emergency-access/<emer_id>/delete` |
| POST | `/api/emergency-access/invite` |
| POST | `/api/emergency-access/<emer_id>/reinvite` |
| POST | `/api/emergency-access/<emer_id>/accept` |
| POST | `/api/emergency-access/<emer_id>/confirm` |
| POST | `/api/emergency-access/<emer_id>/initiate` |
| POST | `/api/emergency-access/<emer_id>/approve` |
| POST | `/api/emergency-access/<emer_id>/reject` |
| POST | `/api/emergency-access/<emer_id>/view` |
| GET | `/api/emergency-access/<emer_id>/<cipher_id>/attachment/<attachment_id>` |
| POST | `/api/emergency-access/<emer_id>/takeover` |
| POST | `/api/emergency-access/<emer_id>/password` |
| GET | `/api/emergency-access/<emer_id>/policies` |

## Events

Phase: Organizations phase (optional)

| Method | Path |
|---|---|
| GET | `/api/organizations/<org_id>/events?<data..>` |
| GET | `/api/ciphers/<cipher_id>/events?<data..>` |
| GET | `/api/organizations/<org_id>/sends/<send_id>/events?<data..>` |
| GET | `/api/organizations/<org_id>/users/<member_id>/events?<data..>` |
| POST | `/api/collect` |

## Public API (directory import)

Phase: Organizations phase (optional)

| Method | Path |
|---|---|
| POST | `/api/public/organization/import` |

## WebAuthn (passkey) login

Phase: Extras

| Method | Path |
|---|---|
| GET | `/api/webauthn` |
| POST | `/api/webauthn/attestation-options` |
| POST | `/api/webauthn/assertion-options` |
| POST | `/api/webauthn` |
| PUT | `/api/webauthn` |
| POST | `/api/webauthn/<id>/delete` |

## Notifications hub

Phase: Extras

| Method | Path |
|---|---|
| GET | `/notifications/hub?<data..>` |
| GET | `/notifications/anonymous-hub?<token..>` |

## Icons

Phase: Full vault

| Method | Path |
|---|---|
| GET | `/icons/<host>/icon.png` |

