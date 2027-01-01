# Encryption at rest

Vault items are end-to-end encrypted by the Bitwarden clients before they reach Ampwarden. On top
of that, everything Ampwarden stores is encrypted at rest by AWS. [ADR 4](adr/0004-encryption-at-rest.md)
records the decision; this page is the reference for the setting.

## The setting: `AMPWARDEN_ENCRYPTION_KEYS`

| Value                        | Keys created                     | What encrypts the data at rest                       |
| ---------------------------- | -------------------------------- | ---------------------------------------------------- |
| `customer-managed` (default) | a data key and a logs key        | keys in your account, under key policies you control |
| `aws-managed`                | no symmetric keys                | each service's AWS managed key (`aws/dynamodb`, `aws/lambda`), or the service's own default encryption where it has none (CloudWatch Logs) |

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

What doesn't change: vault item contents are end-to-end encrypted by the Bitwarden clients
either way, and everything is encrypted at rest under both settings. What the setting decides is
whose key protects the rest: account and organization metadata (email addresses, names, KDF
settings, organization names, device details, two-step login secrets) isn't end-to-end
encrypted, so for it the at-rest key is the only layer.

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
  acting as themselves, such as DynamoDB's own grant for background work, aren't affected.
  `kms:CreateGrant` is denied unless the grant is for an AWS resource
  (`kms:GrantIsForAWSResource`), so nobody can hand the key to another principal or account
  with a grant. A feature that brings a new service to the key adds it to that list. One that
  calls KMS directly (TOTP envelope encryption, #26) can't do it with an Allow, because the
  explicit Deny wins, and can't name its role in the key policy, because the data stack would
  then depend on the function stack, which already depends on it. It adds a condition to the
  Deny instead, keyed on a principal tag set on its role (for example
  `aws:PrincipalTag/ampwarden:kms-direct`) and on an encryption context of its own.
- **Not yet narrowed by encryption context.** The Deny doesn't also require
  `aws:dynamodb:tableName` to be this table or `aws:lambda:FunctionArn` to be one of these
  functions. CloudFormation generates both names, and the table's name comes from a resource
  that references this key, so naming it in the key policy would be a circular dependency.
  Today any principal in the account with KMS rights and DynamoDB or Lambda access could use the
  data key for a table or function of its own. Doing better needs fixed names chosen at synth
  time; that is left for the hardening review (#54).
- **Logs key** (`LogsKey`). CloudWatch Logs only, so the broad `logs.<region>.amazonaws.com` grant
  never sits on the key that protects vault data. The key policy lets the Logs service use it only
  with an encryption context naming exactly one of this deployment's log groups, and denies any
  other use. That guards against accidental IAM grants; an administrator who may change the key
  policy can still remove it. Log groups are named `/ampwarden/<root stack name>/<function>` so
  the policy can name them. Each router role may use the key through Logs only, for its own log
  group, with the actions the Logs docs list for `PutLogEvents`.
- **Reading the logs** (console, `FilterLogEvents`, Logs Insights) needs `kms:Decrypt` on the
  logs key through Logs. Administrator roles get it from the key policy's account statement plus
  their IAM policy. Roles with only `CloudWatchLogsReadOnlyAccess` or `ReadOnlyAccess` can no
  longer read the router logs.
- **Signing key** (#9). Asymmetric, so it is separate by necessity.

Both symmetric keys rotate yearly. Branch deployments retain them if the stack is deleted
(deleting a key makes its data and backups unreadable); sandboxes delete them. A retained key
can outlive a failed first deploy: after a rollback, look for orphaned keys described as
`Ampwarden CloudWatch Logs encryption` and schedule their deletion, since each costs about $1 a
month.

## Effect on clients and latency

Nothing on the wire changes. There are no per-request KMS calls: Lambda decrypts a function's
environment once per cold start, and DynamoDB caches its table keys.

If the data key is disabled, deleted or denied:

- DynamoDB requests fail inside the handler, and clients get the usual Bitwarden-shaped 500.
- Lambda can't decrypt the routers' environments, so the functions fail before any code runs.
  Every route, `/api/config`, `/api/alive` and `/icons/*` included, gets API Gateway's bare 500
  with no CORS headers. The web vault and browser extensions report that as a connection error,
  and a client can't even validate the server URL. The icons function is included on purpose,
  so that every environment follows the same rule, which means icons stop loading too.

If the logs key is disabled, the functions keep running but their logs aren't delivered.

## Exemptions

A resource is exempt only if ADR 4 lists the reason. The reasons are the keys of
`ENCRYPTION_EXEMPTIONS` in `amplify/custom/encryption.ts`:

- `public-content`: buckets holding only content CloudFront serves to anyone (the web vault build,
  #21, and the icon cache, #33). They keep SSE-S3. Mark the bucket with the tag
  `ampwarden:encryption-exemption=public-content`.
- `amplify-deployment`: Amplify's own deploy-time custom resource Lambdas (the branch linker),
  recognized by their exact logical ids in the root stack, never by tag. Their environment holds
  only another function's ARN. They log to `/aws/lambda/...` log groups that Lambda creates at
  run time, with the default Logs encryption and no retention; the guard can't see those.

## The guard

`test/encryption-guard.ts` reads the synthesized templates and fails the tests when:

- a table, bucket, log group, Lambda environment, backup vault, schedule, queue, topic, secret or
  SSM parameter lacks its key (with `aws-managed`: when a symmetric key exists or something is
  left unencrypted);
- a function logs to an implicit log group instead of an explicit, encrypted one;
- the logs key is used outside a log group, or an IAM policy grants KMS actions on every key;
- an exemption tag names a reason ADR 4 doesn't list, or is on a type the reason isn't for;
- a resource type is neither covered by a rule nor listed as stateless, so a new kind of storage
  must be classified before it can deploy.

Key references must be an exact `Ref` or `Fn::GetAtt` to the key, or to the parameter CDK names
after it. `test/backend.synth.test.ts` runs it on the real backend for both
settings and for a branch deployment.

## Switching an existing deployment

Not automated. Roughly: export or back up the table; deploy with the new setting, which changes
the table's encryption (DynamoDB re-encrypts in the background) and the functions' environment
key; re-encrypt S3 objects by copying them in place; make new backups and let the old ones
expire; then, for a move to `aws-managed`, schedule deletion of the old keys only after nothing
references them. Keep the old data key enabled until that deploy has finished, since running
functions decrypt their environment with it until they are updated. Before #52 lands there are
no backups or buckets to migrate.
