# Data model

Ampwarden keeps everything except files in one DynamoDB table ([ADR 2](adr/0002-data-store.md)).
This document lists the entities, the access patterns each feature needs, and the keys and
indexes derived from them. The key builders live in `src/repositories/keys.ts` and the
physical schema in `src/repositories/schema.ts`, which both the CDK stack
(`amplify/custom/data.ts`) and the DynamoDB Local tests use.

Status: the User, Device and RefreshToken repositories exist (#8). The other entities are the
plan their feature issues start from; a feature issue that changes a key updates this file in
the same PR.

## Table

| Setting    | Value                                                                       |
| ---------- | --------------------------------------------------------------------------- |
| Keys       | `pk` (partition), `sk` (sort), both strings                                 |
| GSI1       | `gsi1pk`, `gsi1sk`, all attributes projected                                |
| GSI2       | `gsi2pk`, `gsi2sk`, all attributes projected                                |
| Capacity   | on demand                                                                   |
| Backups    | point-in-time recovery                                                      |
| Encryption | customer managed KMS key with yearly rotation                               |
| TTL        | `ttl`, epoch seconds                                                        |
| Retention  | sandboxes: deleted with the stack; every other deployment: table and key retained, deletion protection |

Every item also has an `entity` attribute naming its type, for debugging and exports.
Repositories strip `pk`, `sk`, the GSI keys, `ttl` and `entity` before returning an entity.

### Conventions

- Key segments are joined with `#`. Ids are UUIDs, hex digests or client-supplied device
  identifiers; no segment may contain `#` or control characters, or exceed 128 characters.
  `src/repositories/keys.ts` enforces this, because device identifiers come from clients and a
  `#` in one could fall under another device's key prefix.
- Emails are stored trimmed and lowercased and compared that way (as Vaultwarden does).
  The guard key also refuses control characters and lone surrogates. Unicode normalization
  (NFC) is not applied here, because clients hash the address they typed as the KDF salt;
  registration (#13) decides whether to reject non-NFC addresses.
- Repositories refuse storage attributes (`pk`, `sk`, GSI keys, `ttl`, `entity`) in create and
  update payloads, so a parsed request body passed through can't move an item into another
  user's keys or schedule it for deletion.
- Encrypted client fields (EncStrings, keys, cipher data) are stored exactly as received. The
  server never parses them.
- Times are ISO 8601 strings in UTC. TTL attributes are epoch seconds. DynamoDB deletes
  expired items within days, not instantly, so readers check expiry themselves.
- Reads that must see a just-made write (logins, token rotation, read-after-write in handlers)
  use the base table with strongly consistent reads. GSIs are eventually consistent and are
  used only for listings and fan-outs that tolerate a short lag.
- **Revision date.** Clients poll `GET /api/accounts/revision-date` and sync when it moves.
  Every write to vault data a user can see (ciphers, folders, sends, collections, memberships)
  includes `UserRepository.revisionDateBump` for each affected user in the same
  `TransactWriteItems` call. Organization writes bump every member they affect. Changes to the
  user item itself (profile, keys, KDF, password, email, security stamp) also move it, because
  they appear in `/api/sync`; `UserRepository.update` and `changeEmail` do this. In
  Vaultwarden the revision date is the user's `updated_at`.
- **Transaction conflicts.** DynamoDB can cancel a transaction with `TransactionConflict` when
  another one is working on the same item, and the SDK does not retry that. Repositories retry
  such transactions a few times, after which the condition checks see the winner's write and
  map to the usual domain errors.
- **Optimistic concurrency.** Updates are conditional on the record existing and, where the
  client sends what it last saw (cipher `lastKnownRevisionDate`, account edits), on its
  `revisionDate` matching. A failed condition is a `ConflictError`.
- Transactions hold at most 100 items, which bounds key rotation (#24) and imports (#32):
  those split their writes into several transactions and bump the revision date last.

## Entities and keys

`<u>` is a user id, `<o>` an organization id, and so on.

| Entity             | `pk`                     | `sk`                                    | GSI1 (`gsi1pk` / `gsi1sk`)                 | GSI2 (`gsi2pk` / `gsi2sk`)         | TTL                 | Issue |
| ------------------ | ------------------------ | --------------------------------------- | ------------------------------------------ | ---------------------------------- | ------------------- | ----- |
| User               | `USER#<u>`               | `PROFILE`                               |                                            |                                    |                     | #8    |
| Email guard        | `EMAIL#<email>`          | `EMAIL`                                 |                                            |                                    |                     | #8    |
| Device             | `USER#<u>`               | `DEVICE#<identifier>`                   |                                            |                                    |                     | #8    |
| RefreshToken       | `TOKEN#<sha256>`         | `TOKEN`                                 | `USER#<u>` / `TOKEN#<identifier>#<sha256>` |                                    | expiry              | #8    |
| Folder             | `USER#<u>`               | `FOLDER#<f>`                            |                                            |                                    |                     | #17   |
| Cipher (personal)  | `USER#<u>`               | `CIPHER#<c>`                            | `CIPHER#<c>` / `CIPHER`                    |                                    |                     | #18   |
| Cipher (org)       | `ORG#<o>`                | `CIPHER#<c>`                            | `CIPHER#<c>` / `CIPHER`                    |                                    |                     | #40   |
| Attachment         | owner of the cipher      | `CIPHER#<c>#ATTACHMENT#<a>`             |                                            |                                    | pending uploads     | #30   |
| Send               | `USER#<u>`               | `SEND#<s>`                              | `SEND#<s>` / `SEND`                        |                                    | deletion date       | #31   |
| TwoFactor          | `USER#<u>`               | `TWOFACTOR#<type>`                      |                                            |                                    |                     | #26   |
| AuthRequest        | `AUTHREQ#<r>`            | `AUTHREQ`                               | `USER#<u>` / `AUTHREQ#<created>#<r>`       |                                    | 15 minutes          | #29   |
| EmergencyAccess    | `EA#<e>`                 | `EA`                                    | `USER#<grantor>` / `EA#GRANTOR#<e>`        | `USER#<grantee>` or `EMAIL#<email>` / `EA#GRANTEE#<e>` |  | #46   |
| Organization       | `ORG#<o>`                | `ORG`                                   |                                            |                                    |                     | #37   |
| Membership         | `ORG#<o>`                | `MEMBER#<m>`                            | `USER#<u>` or `EMAIL#<email>` / `MEMBER#<o>` |                                  |                     | #38   |
| Collection         | `ORG#<o>`                | `COLLECTION#<c>`                        |                                            |                                    |                     | #39   |
| Collection member  | `ORG#<o>`                | `ACCESS#<c>#MEMBER#<m>`                 |                                            | `MEMBER#<m>` / `COLLECTION#<c>`    |                     | #39   |
| Collection group   | `ORG#<o>`                | `ACCESS#<c>#GROUP#<g>`                  |                                            | `GROUP#<g>` / `COLLECTION#<c>`     |                     | #41   |
| Collection cipher  | `ORG#<o>`                | `ACCESS#<c>#CIPHER#<x>`                 |                                            | `CIPHER#<x>` / `COLLECTION#<c>`    |                     | #40   |
| Group              | `ORG#<o>`                | `GROUP#<g>`                             |                                            |                                    |                     | #41   |
| Group member       | `ORG#<o>`                | `GROUPMEMBER#<g>#<m>`                   |                                            | `MEMBER#<m>` / `GROUP#<g>`         |                     | #41   |
| Policy             | `ORG#<o>`                | `POLICY#<type>`                         |                                            |                                    |                     | #42   |
| Event              | `EVENTS#ORG#<o>`         | `<date>#<event id>`                     | `EVENTS#USER#<u>` / `<date>#<event id>`    | `EVENTS#CIPHER#<c>` / `<date>#<event id>` | retention    | #44   |
| LoginAttempt       | `ATTEMPT#<kind>#<value>` | `ATTEMPT`                               |                                            |                                    | window end          | #14   |

Notes on the less obvious rows:

- **Email guard.** DynamoDB cannot enforce a unique attribute, so each user's email also owns
  an item keyed by the email. Creating a user, changing an email and deleting a user write the
  user and the guard items in one transaction, so two accounts can never share an email.
- **Device.** Keyed by the client-generated identifier the client sends at login, scoped to the
  user, as Vaultwarden does (`src/db/models/device.rs`). The identifier is the access token's
  `device` claim. Push tokens and trusted-device keys are attributes on the item.
- **User fields planned elsewhere.** The 2FA recovery code lives on the `TWOFACTOR#` items
  (#26). A pending email change (new address and token) is a short-lived TTL item or a signed
  token (#25), as is email-verification throttling (#16, #25). The per-device exception to a
  security stamp change that key rotation needs (Vaultwarden's `stamp_exception`) is #24's.
- **RefreshToken.** Stored by the SHA-256 hash of the token, so a table read never yields a
  usable token. Each token records the user, device and the security stamp it was issued
  under. Rotation deletes the old token and writes the new one in one transaction,
  conditional on the old one existing, being unexpired, belonging to the same user and device
  and carrying the caller's current security stamp, and on the device still existing. So a
  token can be used once, and neither a deleted device nor a changed stamp can be outrun.
  Revocation per device or per user lists tokens through GSI1, which can miss a token issued a
  moment earlier; those checks are why that is safe. Whether rotation stays strictly
  single-use, gets a short grace window for clients that refresh concurrently, or detects
  reuse of a rotated token (and revokes the device) is decided with the token endpoint (#9,
  #14).
- **Ciphers.** The partition is the owner (a user or an organization) so a user's personal
  vault and an organization's ciphers each come back from one query. GSI1 finds a cipher by id
  when the owner is unknown (`/api/ciphers/<id>` on an organization item). A handler first tries
  the caller's own partition with a consistent read and falls back to GSI1. Moving a cipher into
  an organization deletes and re-creates it under the new partition in one transaction.
  Per-user state on shared ciphers (folder, favorite) is kept on the cipher as maps keyed by
  user id, as the Bitwarden server does.
- **Attachments** sort right after their cipher (`CIPHER#<c>#ATTACHMENT#<a>`), so the
  `begins_with(sk, 'CIPHER#')` query that loads ciphers for sync loads their attachments too.
- **Collection access** items live in the organization partition under `ACCESS#<c>#`, so "who
  can see this collection" is one query, and GSI2 answers "which collections can this member,
  group or cipher reach". They use their own prefix, not `COLLECTION#<c>#`, so listing
  collections with `begins_with(sk, 'COLLECTION#')` returns only collections; group members use
  `GROUPMEMBER#` for the same reason.
- **Events** are written to the organization's partition and indexed by acting user and cipher.
  If a busy organization turns its event partition hot, the partition key gains a month suffix.
- **LoginAttempt** items are counters incremented with `ADD`, one per email and one per source
  IP, that expire at the end of their window.

## Access patterns

Each pattern names the operation that serves it. "Get" is `GetItem`, "Query" is a `Query` on the
base table unless an index is named, and "Tx" is `TransactWriteItems`.

### Accounts and login (#8, #13, #14, #15, #16, #25)

| Pattern                                        | Operation                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| Get user by id (token verification, profile)   | Get `USER#<u>` / `PROFILE`, consistent                            |
| Get user by email (prelogin, login, invites)   | Get `EMAIL#<email>` / `EMAIL`, then get the user, both consistent |
| Register (email must be unused)                | Tx: put user and email guard, each `attribute_not_exists(pk)`     |
| Update profile, keys, password, stamp          | Update user, `attribute_exists(pk)` and optional revision check   |
| Change email                                   | Tx: update user, delete old guard (owned by user), put new guard  |
| Bump revision date                             | Update user, alone or inside the vault write's transaction        |
| Delete account                                 | Delete the user's other items, then Tx: delete user and guard     |
| Count failed logins per email and per IP       | Update `ATTEMPT#...` with `ADD`, TTL ends the window              |

### Devices and tokens (#8, #9, #14, #29)

| Pattern                                         | Operation                                                         |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| Get a user's device by identifier (login)       | Get `USER#<u>` / `DEVICE#<identifier>`, consistent                |
| List a user's devices                           | Query `USER#<u>`, `begins_with(sk, 'DEVICE#')`                     |
| Create, update, delete a device                 | Put / Update / Delete with existence conditions                   |
| Store a refresh token                           | Put `TOKEN#<sha256>`, `attribute_not_exists(pk)`                  |
| Find a refresh token                            | Get `TOKEN#<sha256>`, consistent, expiry checked in code          |
| Rotate a refresh token                          | Tx: conditional delete of old, device exists check, put of new    |
| Revoke a device's tokens                        | Query GSI1 `USER#<u>`, `begins_with(gsi1sk, 'TOKEN#<identifier>#')`, batch delete |
| Revoke all of a user's tokens                   | Query GSI1 `USER#<u>`, `begins_with(gsi1sk, 'TOKEN#')`, batch delete, plus a new security stamp |
| List pending auth requests for a user           | Query GSI1 `USER#<u>`, `begins_with(gsi1sk, 'AUTHREQ#')`           |
| Get an auth request by id                       | Get `AUTHREQ#<r>`                                                 |

### Personal vault (#17, #18, #20, #26, #30, #31)

| Pattern                                    | Operation                                                        |
| ------------------------------------------ | ---------------------------------------------------------------- |
| Sync: everything in a user's partition     | Query `USER#<u>`, paginated, keeping profile, folders, ciphers, attachments and sends (the partition also holds devices and 2FA items, which sync leaves out) |
| List folders / ciphers / sends             | Query `USER#<u>`, `begins_with(sk, 'FOLDER#' / 'CIPHER#' / 'SEND#')` |
| Get, update, delete one item               | Get / Update / Delete by key; writes include the revision bump   |
| Get a cipher by id when the owner is unknown | Query GSI1 `CIPHER#<c>`                                        |
| Access a Send by its access id             | Query GSI1 `SEND#<s>`                                            |
| Get a user's two-step methods              | Query `USER#<u>`, `begins_with(sk, 'TWOFACTOR#')`                 |

### Organizations (#36–#45)

| Pattern                                          | Operation                                                       |
| ------------------------------------------------ | --------------------------------------------------------------- |
| A user's memberships (sync, token org claims)    | Query GSI1 `USER#<u>`, `begins_with(gsi1sk, 'MEMBER#')`          |
| Invites waiting for an email                     | Query GSI1 `EMAIL#<email>`, `begins_with(gsi1sk, 'MEMBER#')`     |
| Organization details, members, collections, groups, policies | Query `ORG#<o>` with the matching `sk` prefix       |
| Organization ciphers                             | Query `ORG#<o>`, `begins_with(sk, 'CIPHER#')`                    |
| Collections a member can reach directly          | Query GSI2 `MEMBER#<m>`, `begins_with(gsi2sk, 'COLLECTION#')`    |
| Groups a member belongs to                       | Query GSI2 `MEMBER#<m>`, `begins_with(gsi2sk, 'GROUP#')`         |
| Collections a group can reach                    | Query GSI2 `GROUP#<g>`                                           |
| Collections a cipher is in                       | Query GSI2 `CIPHER#<c>`                                          |
| Ciphers in a collection                          | Query `ORG#<o>`, `begins_with(sk, 'ACCESS#<c>#CIPHER#')`         |
| Members of a collection                          | Query `ORG#<o>`, `begins_with(sk, 'ACCESS#<c>#MEMBER#')`         |
| Members of a group                               | Query `ORG#<o>`, `begins_with(sk, 'GROUPMEMBER#<g>#')`           |
| Event log for an organization, user or cipher    | Query the event partition or GSI1 / GSI2 with a date range       |

Permission checks (#36) combine the membership, the member's groups and the collection access
items into the set of collections a user can read or manage, computed per request and cached
for the invocation.

### Emergency access (#46)

| Pattern                         | Operation                                                        |
| ------------------------------- | ---------------------------------------------------------------- |
| Grants a user has given         | Query GSI1 `USER#<grantor>`, `begins_with(gsi1sk, 'EA#GRANTOR#')` |
| Grants a user has received      | Query GSI2 `USER#<grantee>`, `begins_with(gsi2sk, 'EA#GRANTEE#')` |
| Invites waiting for an email    | Query GSI2 `EMAIL#<email>`                                        |
