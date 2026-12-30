# 4. Encryption at rest: customer managed keys by default

Date: 2026-12-30 · Status: proposed · Issue: #78

## Context

Vault data is end-to-end encrypted by the clients, but Ampwarden also stores key material,
metadata, logs, settings and (later) files and backups. Left alone, S3, Parameter Store, Lambda
and CloudWatch Logs encrypt with AWS managed keys, which the deployment's owner can't restrict,
disable or delete. Ampwarden is meant to be installed by anyone in their own account, so the
choice and its cost have to be theirs.

## Options

- Customer managed keys everywhere, always.
- AWS managed keys everywhere (no monthly key fee).
- Customer managed by default, with a per-deployment option for AWS managed keys.
- Per-user choice. Not possible: every user on a server shares one table and one bucket.

## Decision

Customer managed keys by default, with the deploy-time setting
`AMPWARDEN_ENCRYPTION_KEYS=customer-managed|aws-managed` (decided 2026-12-29). The setting covers
the whole deployment. The token signing key (#9) is customer managed under both settings.

<!-- encryption-keys-tradeoff:start -->

**Choosing `AMPWARDEN_ENCRYPTION_KEYS`: cost versus control**

|                      | `customer-managed` (default)                                                                                                                                  | `aws-managed`                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Monthly key cost     | Two symmetric keys (data and logs) at about $1 to $3 a month each ($1 a month, plus $1 for each of the first two yearly rotations), so about $2 to $6 a month | No monthly key fee                                                                               |
| Request cost         | $0.03 per 10,000 requests after 20,000 free a month; DynamoDB and S3 cache data keys, so a household vault stays near the free tier                           | The same                                                                                         |
| Who controls the key | You: the key policies say which roles and services can decrypt, and only through which service                                                                | AWS sets the key policy; you can't restrict, disable or delete the key                           |
| Audit                | CloudTrail records every use of the key                                                                                                                       | CloudTrail records uses of the AWS managed key too, but you can't act on them through its policy |
| Cutting off access   | Disabling the key, or scheduling its deletion, makes the data and every backup of it unreadable at once                                                       | Not possible                                                                                     |
| Rotation             | Yours: yearly automatic rotation is on, and you can rotate on demand                                                                                          | AWS rotates the key yearly                                                                       |

The token signing key costs the same under both choices and is billed separately: about $1 a
month, plus its own request price.

What doesn't change: vault item contents are end-to-end encrypted by the Bitwarden clients
either way, and everything is encrypted at rest under both settings. What the setting decides is
whose key protects the rest: account and organization metadata (email addresses, names, KDF
settings, organization names, device details, two-step login secrets) isn't end-to-end
encrypted, so for it the at-rest key is the only layer.

Choose before the first deploy. Switching later means migrating: the table changes encryption
keys, and S3 objects and backups have to be re-encrypted.
<!-- encryption-keys-tradeoff:end -->

Key layout (decided 2026-12-29): two symmetric keys plus the signing key.

- **Data key:** the table key from #8, reused under the same construct id so it isn't replaced.
  It encrypts the table, Lambda environment variables, S3 attachments and Send files (SSE-KMS
  with S3 Bucket Keys, and a bucket policy refusing any other key), SecureString parameters, TOTP
  secret envelopes, EventBridge Scheduler payloads and the AWS Backup vault. Its key policy denies
  cryptographic use that doesn't arrive through one of the intended services (`kms:ViaService`),
  and grants that aren't for an AWS resource (`kms:GrantIsForAWSResource`). Narrowing it further
  by encryption context (this table's name, these functions' ARNs) is deferred: CloudFormation
  generates those names, and naming the table in its own key's policy is a circular dependency.
- **Logs key:** CloudWatch Logs only. Log groups are created explicitly, named per deployment,
  with a retention period; the key policy admits the Logs service only for exactly those log
  groups (by encryption context) and denies any other use, which guards against accidental
  grants (anyone who may change the key policy can still remove it).
- **Signing key:** asymmetric, separate by necessity.

Both symmetric keys rotate yearly. Branch deployments retain keys when the stack is deleted;
sandboxes delete them.

Exemptions (the keys of `ENCRYPTION_EXEMPTIONS` in `amplify/custom/encryption.ts`):

- `public-content`: buckets holding only content CloudFront serves publicly (the web vault build
  in #21, the icon cache in #33) keep SSE-S3. A customer managed key adds nothing to data anyone
  can download.
- `amplify-deployment`: Amplify's deploy-time custom resource Lambdas (the branch linker), whose
  environment holds only a function ARN, and their run-time `/aws/lambda/...` log groups. Amplify
  creates them; Ampwarden doesn't configure them. Recognized by exact logical id, never by tag.

A synth guard (`test/encryption-guard.ts`) enforces this for both settings. Details, the guard's
coverage and the migration outline are in [docs/encryption.md](../encryption.md).

## Consequences

- One new key a month (the logs key): about $1 to $3. The data key already existed.
- Every new kind of stored data must name its key, or CI fails.
- A feature that calls KMS directly with the data key (TOTP envelopes, #26) must add a condition
  to the data key's Deny, keyed on a principal tag on its role rather than the role's ARN (which
  would make the data stack depend on the function stack); one that brings a new service to the
  key adds it to `DATA_KEY_SERVICES`.
- A new resource type fails the guard until it has an encryption rule or is listed as stateless.
- If the data key is disabled, every route fails, including `/api/config`, with API Gateway's bare
  500 (Lambda can't decrypt the environments). See docs/encryption.md for what clients see.
- Reading the router logs needs `kms:Decrypt` on the logs key through Logs, which read-only roles
  don't have.
- Existing log groups were renamed to `/ampwarden/<stack>/<function>` when this landed, so
  CloudFormation replaced them and their earlier logs were deleted.
- Amplify Gen 2 `secret()` appears to offer no choice of key (to be confirmed in #50). If so,
  Ampwarden defines its secret parameters in CDK with the data key instead.
- Disabling or deleting a customer managed key makes the deployment's data and backups
  unreadable. Keys are retained, and deletion has KMS's 7 to 30 day waiting period.
