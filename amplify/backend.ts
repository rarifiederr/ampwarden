import { defineBackend } from '@aws-amplify/backend';
import { Runtime } from 'aws-cdk-lib/aws-lambda';
import { gitHashFrom } from '../src/metadata/server-config';
import { TABLE_NAME_ENV } from '../src/repositories/schema';
import { defineData } from './custom/data';
import {
  defineKeys,
  encryptFunctions,
  encryptionKeysFromEnv,
  logGroupName,
  rootStackName,
} from './custom/encryption';
import { configureEmail, emailSettingsFromEnv } from './custom/email';
import { defineHttpApi } from './custom/http-api';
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
const dataStack = backend.createStack('data');

// Encryption at rest (#78, ADR 4): the data key and the logs key, or AWS managed keys if the
// deployment sets AMPWARDEN_ENCRYPTION_KEYS=aws-managed.
const routers = { identity: backend.identity, api: backend.api, icons: backend.icons };
const stackName = rootStackName(backend.stack);
const keys = defineKeys(dataStack, {
  setting: encryptionKeysFromEnv(),
  retain,
  logGroupNames: Object.keys(routers).map((name) => logGroupName(stackName, name)),
});
encryptFunctions(routers, keys, stackName);

const { table } = defineData(dataStack, { retain, keys });
// Not icons: it never touches vault data.
for (const fn of [backend.identity, backend.api]) {
  table.grantReadWriteData(fn.resources.lambda);
  fn.addEnvironment(TABLE_NAME_ENV, table.tableName);
}

// `/api/config` reports the commit a deployment was built from. Amplify Hosting sets
// AWS_COMMIT_ID in branch builds; sandboxes have none and report null. It changes with every
// commit, so each deployment updates the api Lambda's configuration (and restarts its instances).
const gitHash = gitHashFrom(process.env.AWS_COMMIT_ID);
if (gitHash) backend.api.addEnvironment('GIT_HASH', gitHash);

// Transactional email through SES (#12). Both routers send mail: identity for registration,
// new-device and two-step login codes, api for account, organization and emergency access mail.
configureEmail([backend.identity, backend.api], emailSettingsFromEnv());

const httpApi = defineHttpApi(backend.createStack('http-api'), {
  identity: backend.identity.resources.lambda,
  api: backend.api.resources.lambda,
  icons: backend.icons.resources.lambda,
});

// Written to amplify_outputs.json, so a sandbox user can point a Bitwarden client at it.
backend.addOutput({ custom: { apiUrl: httpApi.apiEndpoint } });
