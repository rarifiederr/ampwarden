# Encryption at rest

Vault items are end-to-end encrypted by the Bitwarden clients before they reach Ampwarden. On top
of that, everything Ampwarden stores is encrypted at rest by AWS. [ADR 4](adr/0004-encryption-at-rest.md)
records the decision; this page is the reference for the setting.

## The setting: `AMPWARDEN_ENCRYPTION_KEYS`

| Value                        | Keys created                     | What encrypts the data at rest                       |
| ---------------------------- | -------------------------------- | ---------------------------------------------------- |
| `customer-managed` (default) | a data key and a logs key        | keys in your account, under key policies you control |
| `aws-managed`                | no symmetric keys                | each service's AWS managed key (`aws/dynamodb`, ...) |

Set it like the other `AMPWARDEN_*` settings: as an Amplify Hosting environment variable for each
branch, or in the shell that runs `npx ampx sandbox`. Unset means `customer-managed`. Any other
value fails the synth, so a typo never quietly picks one for you. It applies to the whole
deployment, not to individual vault users, because everyone on a server shares one table and one
bucket. The token signing key is always customer managed: KMS has asymmetric keys only as
customer managed keys.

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

What doesn't change: vault items are end-to-end encrypted by the Bitwarden clients either way. The
setting adds or removes the second layer, the encryption at rest under your own keys.

Choose before the first deploy. Switching later means migrating: the table changes encryption
keys, and S3 objects and backups have to be re-encrypted.
<!-- encryption-keys-tradeoff:end -->

## Key layout (`customer-managed`)

- **Data key** (`TableKey` in `amplify/custom/encryption.ts`; it is the table key from #8, kept
  under the same construct id so CloudFormation doesn't replace it). Encrypts the DynamoDB table
  and the Lambda environment variables today; S3 attachments and Send files (#30, #31),
  SecureString parameters (#50), TOTP secrets (#26), EventBridge Scheduler payloads (#46) and the
  AWS Backup vault (#52) will use it too. Its key policy denies every cryptographic operation that
  doesn't arrive through one of the services listed in `DATA_KEY_SERVICES` (today `dynamodb` and
  `lambda`), so a role that may read the table can't call `kms:Decrypt` directly. AWS services
  acting as themselves, such as DynamoDB's own grant for background work, aren't affected. A
  feature that brings a new service to the key adds it to that list; one that calls KMS directly
  (TOTP envelope encryption) adds a narrow exception for its role.
- **Logs key** (`LogsKey`). CloudWatch Logs only, so the broad `logs.<region>.amazonaws.com` grant
  never sits on the key that protects vault data. The key policy lets the Logs service use it only
  with an encryption context naming one of this deployment's log groups, and denies everyone else,
  the account's administrators included, any other use. Log groups are named
  `/ampwarden/<root stack name>/<function>` so the policy can name them. Each router role may
  write to its log group through Logs only.
- **Signing key** (#9). Asymmetric, so it is separate by necessity.

Both symmetric keys rotate yearly. Branch deployments retain them if the stack is deleted
(deleting a key makes its data and backups unreadable); sandboxes delete them.

## Exemptions

A resource is exempt only if ADR 4 lists the reason. The reasons are the keys of
`ENCRYPTION_EXEMPTIONS` in `amplify/custom/encryption.ts`:

- `public-content`: buckets holding only content CloudFront serves to anyone (the web vault build,
  #21, and the icon cache, #33). They keep SSE-S3. Mark the bucket with the tag
  `ampwarden:encryption-exemption=public-content`.
- `amplify-deployment`: Amplify's own deploy-time custom resource Lambdas (the branch linker).
  Their environment holds only another function's ARN.

## The guard

`test/encryption-guard.ts` reads the synthesized templates and fails the tests when a table,
bucket, log group, Lambda environment, backup vault, schedule, queue, topic, secret or SSM
parameter lacks its key (or, with `aws-managed`, when a symmetric key exists or something is left
unencrypted), when the logs key is used outside a log group, or when an exemption tag names a
reason ADR 4 doesn't list. `test/backend.synth.test.ts` runs it on the real backend for both
settings and for a branch deployment.

## Switching an existing deployment

Not automated. Roughly: export or back up the table; deploy with the new setting, which changes
the table's encryption (DynamoDB re-encrypts in the background); re-encrypt S3 objects by copying
them in place; make new backups and let the old ones expire; then, for a move to `aws-managed`,
schedule deletion of the old keys only after nothing references them. Before #52 lands there are
no backups or buckets to migrate.
