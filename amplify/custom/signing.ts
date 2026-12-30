import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { AnyPrincipal, Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Key, KeySpec, KeyUsage } from 'aws-cdk-lib/aws-kms';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import { TOKEN_SIGNING_KEY_ENV } from '../../src/crypto/access-token';

interface TokenFunction {
  addEnvironment(key: string, value: string): void;
  resources: { lambda: IFunction };
}

export interface SigningOptions {
  /** The Lambda that issues tokens: the only principal allowed to call `kms:Sign`. */
  signer: TokenFunction;
  /** Lambdas that only verify tokens: `kms:GetPublicKey`. */
  verifiers: TokenFunction[];
  /** Keep the key if the stack is deleted (everything but a sandbox). */
  retain: boolean;
}

/**
 * The access token signing key (#9): asymmetric `RSA_2048` for `RSASSA_PKCS1_V1_5_SHA_256`
 * (JWT RS256), so the private key never leaves KMS. Asymmetric keys can't rotate automatically;
 * replacing the key only signs clients out until they refresh.
 *
 * The key lives in the signer's stack, because its policy names the signer's role and the
 * Lambdas name the key in their environment: a separate stack would make the two depend on each
 * other. Besides the IAM grants, the key policy denies `kms:Sign` to every principal but the
 * signer's role, so an over-broad IAM grant (`kms:*` on `*`) or a KMS grant can't let another
 * role mint tokens. It doesn't stop account administrators: the account-root statement lets
 * anyone with `kms:PutKeyPolicy` rewrite the policy, and whoever can change the identity Lambda's
 * code or deploy the stack can sign through it. Denying `PutKeyPolicy` would lock out deploys.
 */
export function defineSigningKey({ signer, verifiers, retain }: SigningOptions): Key {
  const signerRole = signer.resources.lambda.role;
  if (!signerRole) throw new Error('The token signing Lambda has no execution role.');
  const stack = Stack.of(signer.resources.lambda);

  const key = new Key(stack, 'TokenSigningKey', {
    description: 'Ampwarden access token signing (RS256)',
    keySpec: KeySpec.RSA_2048,
    keyUsage: KeyUsage.SIGN_VERIFY,
    removalPolicy: retain ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    // Shortest window: a deleted sandbox key has nothing worth recovering.
    ...(retain ? {} : { pendingWindow: Duration.days(7) }),
  });

  key.addToResourcePolicy(
    new PolicyStatement({
      sid: 'DenySignExceptTokenIssuer',
      effect: Effect.DENY,
      principals: [new AnyPrincipal()],
      actions: ['kms:Sign'],
      resources: ['*'],
      conditions: { ArnNotEquals: { 'aws:PrincipalArn': signerRole.roleArn } },
    }),
  );

  key.grant(signerRole, 'kms:Sign', 'kms:GetPublicKey');
  signer.addEnvironment(TOKEN_SIGNING_KEY_ENV, key.keyArn);
  for (const verifier of verifiers) {
    key.grant(verifier.resources.lambda, 'kms:GetPublicKey');
    verifier.addEnvironment(TOKEN_SIGNING_KEY_ENV, key.keyArn);
  }
  return key;
}
