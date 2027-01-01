# Ampwarden architecture

Status: accepted direction. Decided so far: AGPL-3.0-only license
([ADR 1](adr/0001-license.md)), DynamoDB ([ADR 2](adr/0002-data-store.md)),
one CloudFront distribution at `vault.rarifiederr.com`
([ADR 3](adr/0003-edge.md)).

## 1. What a Bitwarden-compatible server has to do

Bitwarden clients do all vault cryptography locally. The server:

- stores per-user key material it cannot read: the protected symmetric key
  (`key`), the RSA key pair (`publicKey`, `encryptedPrivateKey`) and KDF
  settings;
- authenticates logins with a *master password hash* that the client derives
  (PBKDF2-SHA256 or Argon2id, then one more PBKDF2 round). The server re-hashes
  that value with its own salt and iterations before storing it;
- stores ciphers, folders, sends, collections and attachments as opaque
  encrypted strings and files, plus plaintext metadata (ids, types, dates,
  ownership, permissions);
- enforces who can see and change what (users, organizations, collections,
  groups, policies);
- sends email (verification, new device, 2FA codes, invites);
- optionally pushes "something changed" notifications so clients resync.

So the hard parts are protocol fidelity (exact JSON shapes and status codes the
clients expect), authorization rules for organizations, and keeping up with
client releases. Crypto on the server is limited to password re-hashing, JWT
signing, TOTP/WebAuthn verification and Send access passwords.

## 2. Clients and the version contract

- Clients call `GET /api/config` and read `version`. They gate features on it,
  so the reported version must match what Ampwarden actually implements
  (Vaultwarden reports a pinned version and bumps it deliberately).
- Bitwarden supports client/server combinations within roughly two major
  versions either way. Ampwarden must track client releases; a scheduled CI job
  runs the compatibility suite against the latest `bw` CLI.
- Clients send `Device-Type`, `Bitwarden-Client-Name` and
  `Bitwarden-Client-Version` headers; log them (not bodies) to see who calls
  what.

## 3. AWS layout

```
                       Route 53  vault.rarifiederr.com
                              |
                         CloudFront  (ACM cert, security headers, optional WAF)
     /               /api/*  /identity/*        /icons/*        /notifications/*
     |                    |                         |                  |
 S3 web vault   HTTP API (API Gateway v2)    icons Lambda     hub (see section 8)
 (static)                 |                  + S3 cache
               +----------+-----------+
               |                      |
         identity Lambda          api Lambda   (Hono routers, TypeScript, Node 26)
               |                      |
               +---- DynamoDB --------+---- S3 (attachments, send files)
               |   (single table, PITR, KMS CMK)
               +---- KMS (RS256 signing key, data key)
               +---- SES (email)    +---- SSM Parameter Store (settings, secrets)
               +---- EventBridge Scheduler (emergency access timers, cleanup)
```

### Why Amplify Gen 2

Amplify Gen 2 gives a TypeScript-first backend definition (`amplify/backend.ts`),
per-developer cloud sandboxes (`npx ampx sandbox`), branch deployments and a
hosting pipeline. Everything Bitwarden needs that Amplify doesn't model directly
(HTTP API, CloudFront, KMS signing key, DynamoDB table design) is added as CDK
constructs through `backend.createStack()`. Lambdas are declared with
`defineFunction` so they get bundling, environment and secrets wiring.

We deliberately do **not** use Amplify Data (AppSync GraphQL) or Amplify Auth
(Cognito) for the client-facing API. Bitwarden clients expect a fixed REST
surface and a fixed token endpoint; neither maps onto AppSync or Cognito
without a translation layer that would be larger than the endpoints themselves.

### Edge and routing (decided, ADR 3)

Web vault and API must share an origin (the web vault calls `/api` and
`/identity` relative to itself). One CloudFront distribution per environment,
owned by the backend stack: the web vault in S3 is the default behavior, with
path behaviors for `/api/*`, `/identity/*`, `/icons/*` and `/notifications/*`.
Production is `vault.rarifiederr.com`; staging is `vault-dev.rarifiederr.com`. Amplify
Hosting runs the CI/CD pipeline (backend deploy per branch) and can host the
admin console. Proxying the API through Amplify Hosting rewrites was
considered and rejected.

### API Gateway HTTP API + Lambda

- HTTP API (v2) rather than REST API: cheaper, lower latency, JWT not needed at
  the gateway (Lambdas verify tokens themselves because Bitwarden token claims
  and security-stamp checks are custom).
- Two main router Lambdas (`identity`, `api`) using Hono, plus small ones for
  icons and scheduled jobs. Fewer, larger functions mean fewer cold starts and
  shared middleware; split later if profiling says so.
- Limits that shape the design:
  - Lambda synchronous payload limit is 6 MB in each direction. `/api/sync`
    responses for big vaults and `/api/ciphers/import` requests can approach
    that; responses are gzip-compressed when the client accepts it, and the MVP
    acceptance test includes a 5,000-item vault.
  - Attachment uploads go through the server (`fileUploadType: 0`, "Direct"),
    so a Lambda upload handler caps attachment size near 5 MB until the large
    upload spike lands. Downloads use presigned URLs, so they have no cap.

### Identity and tokens

- Login is Bitwarden's own protocol, not Cognito: `POST /identity/accounts/prelogin`
  returns KDF settings; `POST /identity/connect/token` (form-encoded) accepts
  `password`, `refresh_token` and later `client_credentials` grants.
- Stored password verifier: the client's master password hash re-hashed with
  PBKDF2-SHA256 (600,000 iterations, per-user random salt), matching Vaultwarden.
  Argon2id is an option if bundling a WASM build is acceptable.
- Access tokens: RS256 JWTs signed with an **asymmetric KMS key** (`RSA_2048`,
  `RSASSA_PKCS1_V1_5_SHA_256`; the private key never leaves KMS), valid for one
  hour. `kms:Sign` receives only the SHA-256 digest of the token. Lambdas cache
  the public key per container for verification. Claims follow Vaultwarden's
  `LoginJwtClaims` (`nbf`, `exp`, `iss`, `sub`, `email`, `email_verified`,
  `name`, `premium`, `sstamp`, `device`, `scope`, `amr`, org role claims), with
  `iss` set to `<vault origin>|login` and `premium` always true. Verification
  accepts only `RS256`, allows 30 seconds of clock skew, and checks `sstamp`
  against the user record, so changing the security stamp signs out every
  device. Code: `src/crypto/`, `src/http/auth.ts`, `amplify/custom/signing.ts`.
- The signing key lives in the router Lambdas' stack. The identity role may call
  `kms:Sign` and `kms:GetPublicKey`, the api role only `kms:GetPublicKey`, and
  the key policy denies `kms:Sign` to every other principal, which stops
  over-broad IAM or KMS grants (not account administrators, who can rewrite the
  key policy, or the deploy role). `scripts/check-signing-key.ts` checks a
  deployed key. Clients log out on a 401, so changing the vault origin (the
  `iss` claim) or the key signs everyone out.
- Refresh tokens: random opaque values, stored hashed per device, rotated on
  use. Changing the password or security stamp revokes them.
- Login protection: per-email and per-IP attempt counters with TTL in DynamoDB,
  plus an optional WAF rate rule on `/identity/*`.
- Cognito still has a place for the **admin console** (federated with Google
  Workspace), which is not a Bitwarden client surface.

### Data (decided, ADR 2)

DynamoDB, one table, on-demand capacity, point-in-time recovery,
encrypted with a customer managed KMS key. Access patterns are almost all "by
user" or "by organization", which fits partition keys like `USER#<id>` and
`ORG#<id>`, with GSIs for email lookup, org membership by user and cipher by
collection. Organization permission checks become read-heavy fan-outs that we
compute per request and keep small by caching per invocation.

Rejected alternative: Aurora Serverless v2 PostgreSQL (can scale to zero). It mirrors
Vaultwarden's relational schema and makes org permissions simple SQL, at the
cost of VPC networking for Lambdas, cold resume latency and a higher floor.

### Files

S3 bucket, private, SSE-KMS, versioning on, lifecycle rules for orphaned
uploads and expired Sends. Downloads return short-lived presigned URLs
(through CloudFront signed URLs if we want them on the vault domain).

### Email

SES in us-west-2 with the existing verified `rarifiederr.com` domain identity
and the bounce/complaint SNS setup already used for Graupel. Templates for
verification, new-device login, 2FA codes, invites, emergency access and
password hints.

### Web vault

Two options: Vaultwarden's prebuilt, patched web vault (`bw_web_builds`,
GPL-3.0) or a build of `bitwarden/clients` `apps/web` with the self-hosted
configuration. Either way the version is pinned and upgraded deliberately,
together with the `/api/config` version.

## 4. Live notifications

Clients connect to `wss://<host>/notifications/hub?access_token=...` and speak
ASP.NET SignalR with the MessagePack protocol. API Gateway WebSocket APIs reject
binary frames from clients (close code 1003), and SignalR MessagePack sends
binary frames after the handshake, so API Gateway is likely not usable as-is.
Options: a tiny always-on hub on ECS Fargate or App Runner fed by an event bus,
or skipping live notifications (clients still sync on start, unlock, focus and
on a timer). This is a spike in the Extras phase. Mobile push uses Bitwarden's
push relay with an installation id and key from bitwarden.com/host.

## 5. Security notes

- Never log request or response bodies; they contain key material and
  encrypted vault data.
- Least-privilege IAM per Lambda; KMS key policies restrict `Sign` to the
  identity Lambda.
- Settings and secrets (signup allowlist, SES sender settings, push
  installation key) in SSM Parameter Store, SecureString where secret.
- Security headers and a strict CSP for the web vault.
- Icon fetching is an SSRF risk: block private and link-local addresses,
  limit redirects, size and time.

## 6. Cost sketch (to be verified)

For a household (a few users, a few thousand items) the variable cost is
dominated by fixed monthly items: KMS keys (about $1 each per month), Route 53
hosted zone, and CloudFront/API Gateway/Lambda/DynamoDB usage that rounds to
cents. An always-on notification hub, if built, would be the largest line
item. The cost issue produces a real estimate per 1, 10 and 100 users.

## 7. Testing against real clients

- Unit tests with Vitest; DynamoDB Local for repository tests.
- Contract tests: the same scripted requests run against a local Vaultwarden
  container and an Ampwarden sandbox; responses are diffed by shape.
- End-to-end: the `bw` CLI scripted against a sandbox in CI.
- Manual matrix per phase: web vault, Chrome and Firefox extensions, desktop
  app, iOS and Android.
