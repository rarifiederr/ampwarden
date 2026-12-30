import { defineBackend } from '@aws-amplify/backend';
import { Runtime } from 'aws-cdk-lib/aws-lambda';
import { TABLE_NAME_ENV } from '../src/repositories/schema';
import { defineData } from './custom/data';
import { configureEmail, emailSettingsFromEnv } from './custom/email';
import { defineHttpApi } from './custom/http-api';
import { defineWebVault, resolveWebVaultSource, WEB_VAULT_DIR_ENV } from './custom/web-vault';
import { api } from './functions/api/resource';
import { icons } from './functions/icons/resource';
import { identity } from './functions/identity/resource';

/**
 * Ampwarden backend. Resources Amplify does not model (HTTP API, CloudFront, KMS signing key,
 * DynamoDB table) are added as CDK stacks in `amplify/custom/*.ts` with `backend.createStack()`.
 */
const backend = defineBackend({
  identity,
  api,
  icons,
});

// Lambda supports Node 26, but defineFunction only accepts up to 24. Once it accepts 26, set
// `runtime: 26` in the resource files and remove this.
for (const fn of [backend.identity, backend.api, backend.icons]) {
  fn.resources.cfnResources.cfnFunction.runtime = Runtime.NODEJS_26_X.name;
}

// The DynamoDB table (#8). Only sandboxes are disposable: any other deployment type, or a
// missing one, keeps its data if the stack is ever deleted.
const retain = backend.stack.node.tryGetContext('amplify-backend-type') !== 'sandbox';
const { table } = defineData(backend.createStack('data'), { retain });
// Not icons: it never touches vault data.
for (const fn of [backend.identity, backend.api]) {
  table.grantReadWriteData(fn.resources.lambda);
  fn.addEnvironment(TABLE_NAME_ENV, table.tableName);
}

// Transactional email through SES (#12). Both routers send mail: identity for registration,
// new-device and two-step login codes, api for account, organization and emergency access mail.
configureEmail([backend.identity, backend.api], emailSettingsFromEnv());

const httpApi = defineHttpApi(backend.createStack('http-api'), {
  identity: backend.identity.resources.lambda,
  api: backend.api.resources.lambda,
  icons: backend.icons.resources.lambda,
});

// The web vault (#21, ADR 5), unpacked into build/web-vault by `npm run web-vault:fetch`, which
// the Amplify build runs first. Branch deployments fail without it; a sandbox that hasn't
// fetched it gets an empty bucket. #22 serves the bucket through CloudFront.
defineWebVault(backend.createStack('web-vault'), {
  source: resolveWebVaultSource({
    overrideDir: process.env[WEB_VAULT_DIR_ENV] || undefined,
    root: process.cwd(),
    required: retain,
  }),
  retain,
});

// Written to amplify_outputs.json, so a sandbox user can point a Bitwarden client at it.
backend.addOutput({ custom: { apiUrl: httpApi.apiEndpoint } });
