// Checks a deployed token signing key (#9) with your own AWS credentials, read-only:
//
// - the key is an enabled RSA_2048 SIGN_VERIFY key that supports RSASSA_PKCS1_V1_5_SHA_256;
// - its public key loads the way the Lambdas load it (`JwtVerifier`);
// - its key policy carries the statement that denies kms:Sign to all but the identity role;
// - kms:Sign as you is refused. Run it with admin (`kms:*`) credentials: only then does the
//   refusal show the key policy's deny, rather than a missing IAM grant.
//
// The output includes the identity role's ARN, which contains the account ID. Don't paste it
// into issues or pull requests: the repository is public.
//
// Usage:
//   npx tsx scripts/check-signing-key.ts <key-arn>
//
// The key ARN is the identity Lambda's TOKEN_SIGNING_KEY_ID environment variable. AWS_PROFILE and
// AWS_REGION choose the account and region. Nothing is created or changed; the refused Sign call
// shows up in CloudTrail as an AccessDenied event.
import { createHash } from 'node:crypto';
import { DescribeKeyCommand, GetKeyPolicyCommand, KMSClient } from '@aws-sdk/client-kms';
import {
  InvalidTokenError,
  JwtVerifier,
  KMS_KEY_SPEC,
  KMS_SIGNING_ALGORITHM,
  kmsSigningKeyClient,
} from '../src/crypto/jwt';

const [keyId] = process.argv.slice(2);
if (!keyId) {
  process.stderr.write('usage: npx tsx scripts/check-signing-key.ts <key-arn>\n');
  process.exit(2);
}

const kms = new KMSClient({});
const client = kmsSigningKeyClient(kms);
let failures = 0;
const report = (ok: boolean, what: string) => {
  if (!ok) failures++;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`);
};

const { KeyMetadata: meta } = await kms.send(new DescribeKeyCommand({ KeyId: keyId }));
report(meta?.KeyState === 'Enabled', `key state is Enabled (${meta?.KeyState})`);
report(meta?.KeySpec === KMS_KEY_SPEC, `key spec is ${KMS_KEY_SPEC} (${meta?.KeySpec})`);
report(meta?.KeyUsage === 'SIGN_VERIFY', `key usage is SIGN_VERIFY (${meta?.KeyUsage})`);
report(
  meta?.SigningAlgorithms?.includes(KMS_SIGNING_ALGORITHM) ?? false,
  `supports ${KMS_SIGNING_ALGORITHM}`,
);

// A token that is well formed but signed by no one: the verifier must load the public key and
// then reject the signature.
const fake = ['{"alg":"RS256","typ":"JWT"}', '{}']
  .map((part) => Buffer.from(part).toString('base64url'))
  .join('.');
try {
  await new JwtVerifier(keyId, client).verify(`${fake}.${Buffer.alloc(256).toString('base64url')}`);
  report(false, 'public key loads and rejects an unsigned token');
} catch (error) {
  report(error instanceof InvalidTokenError, 'public key loads and rejects an unsigned token');
  if (!(error instanceof InvalidTokenError)) process.stderr.write(`${String(error)}\n`);
}

const { Policy } = await kms.send(new GetKeyPolicyCommand({ KeyId: keyId, PolicyName: 'default' }));
const statements = (JSON.parse(Policy ?? '{}') as { Statement?: Record<string, unknown>[] })
  .Statement;
const deny = statements?.find((st) => st.Sid === 'DenySignExceptTokenIssuer');
report(
  deny?.Effect === 'Deny' && deny.Action === 'kms:Sign',
  'key policy denies kms:Sign outside the identity role',
);
process.stdout.write(`     allowed signer: ${JSON.stringify(deny?.Condition ?? null)}\n`);

try {
  await client.sign(keyId, createHash('sha256').update('ampwarden-check').digest());
  report(false, 'kms:Sign as you is refused (it succeeded: the deny is not in effect)');
} catch (error) {
  const { name, message } = error as { name?: string; message?: string };
  const explicit = /explicit deny/i.test(message ?? '');
  report(
    name === 'AccessDeniedException',
    `kms:Sign as you is refused (${name}${explicit ? ', explicit deny in the key policy' : ''})`,
  );
}

process.exit(failures === 0 ? 0 : 1);
