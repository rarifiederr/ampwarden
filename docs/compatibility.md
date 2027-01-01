# Client compatibility

Bitwarden clients read `GET /api/config` before anything else. Two parts of it change what they
do:

- **`version`** is the Bitwarden server version the client assumes it is talking to. Clients
  compare it with `semver` and turn on a feature only when the server reports at least the
  version that introduced it, and from then on expect the server to support that feature. A
  version that is too low hides features; one that is too high makes clients rely on endpoints or
  response fields Ampwarden doesn't have yet.
- **`featureStates`** holds feature flags. A flag that isn't listed takes the client's default
  (usually off).

Both are defined in `src/metadata/server-config.ts` (`BITWARDEN_SERVER_VERSION`, and the
`featureStates` built by `buildServerConfig`). `GET /api/version` reports the same version.

## Rules

- Raise the version or add a flag only in the PR that implements what it promises, and add a
  row to the history below in that PR.
- Start from what Vaultwarden reports for the same feature set (its `config()` in
  `src/api/core/mod.rs` lists the features behind each version it has reported).
- The version must be strict `MAJOR.MINOR.PATCH` without leading zeros (`2025.12.0`, never
  `2025.06.0`): clients parse it with `semver`, which rejects anything else. A test enforces this.
- Bitwarden supports clients roughly two major versions either side of the server. When a new
  client release needs a newer server version, check what changed in the clients' handling of
  `/api/config` and in the Bitwarden server and Vaultwarden release notes before raising it.

## Other fields

| Field                             | Value                                                    | Why                                                                                  |
| --------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `gitHash`                         | the deployed commit, or `null`                           | Amplify Hosting's `AWS_COMMIT_ID`, passed to the api Lambda as `GIT_HASH` at synth   |
| `server`                          | `Ampwarden` and the repository URL                       | clients show it as the third-party server they are connected to                     |
| `settings.disableUserRegistration` | `true` until registration (#13) exists                  | so clients don't offer a sign-up that can't succeed                                  |
| `environment`                     | `VAULT_ORIGIN`, plus `/api`, `/identity`, `/notifications` | one public origin (ADR 3); without a usable `VAULT_ORIGIN` (https, or http on a loopback host), the origin the request came in on |
| `environment.sso`                 | `""`                                                     | SSO is out of scope                                                                  |
| `environment.fillAssistRules`      | left out                                                 | server-provided Fill Assist rules stay off; Vaultwarden 1.38.0 sends a configurable URL |
| `settings.enableEmailVerification` | left out                                               | clients then treat email verification at registration as off, as with Vaultwarden; registration (#13) must support that flow |
| `communication`                   | left out                                                 | SSO cookie bootstrap, out of scope; clients accept it missing                         |
| `push`                            | `pushTechnology: 0` (SignalR), no VAPID key              | as for every self-hosted server                                                      |

## History

| Date       | Version     | Flags | Change                                                                                       |
| ---------- | ----------- | ----- | -------------------------------------------------------------------------------------------- |
| 2026-12-29 | `2025.12.0` | none  | First `/api/config` (#11). The version Vaultwarden 1.35.0–1.36.0 report (1.37.0 and later report `2026.6.0`; Ampwarden stays lower until login and sync exist). MVP login and sync (#13–#19) must meet what it implies, including the master password unlock data that clients since 2025.8.0 expect. |
