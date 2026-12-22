import { defineBackend } from '@aws-amplify/backend';
import { Runtime } from 'aws-cdk-lib/aws-lambda';
import { configureEmail, emailSettingsFromEnv } from './custom/email';
import { api } from './functions/api/resource';
import { identity } from './functions/identity/resource';

/**
 * Ampwarden backend. Resources Amplify does not model (HTTP API, CloudFront, KMS signing key,
 * DynamoDB table) are added as CDK stacks in `amplify/custom/*.ts` with `backend.createStack()`.
 */
const backend = defineBackend({
  identity,
  api,
});

// Lambda supports Node 26, but defineFunction only accepts up to 24. Once it accepts 26, set
// `runtime: 26` in the resource files and remove this.
for (const fn of [backend.identity, backend.api]) {
  fn.resources.cfnResources.cfnFunction.runtime = Runtime.NODEJS_26_X.name;
}

// Transactional email through SES (#12). Both routers send mail: identity for registration,
// new-device and two-step login codes, api for account, organization and emergency access mail.
configureEmail([backend.identity, backend.api], emailSettingsFromEnv());
