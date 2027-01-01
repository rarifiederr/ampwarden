import { defineBackend } from '@aws-amplify/backend';
import { Runtime } from 'aws-cdk-lib/aws-lambda';
import { gitHashFrom } from '../src/metadata/server-config';
import { GLOBAL_INDEXES, TABLE_NAME_ENV } from '../src/repositories/schema';
import { defineData } from './custom/data';
import { configureEmail, emailSettingsFromEnv } from './custom/email';
import { defineHttpApi } from './custom/http-api';
import { alertRecipients, defineMonitoring, monitoringSettingsFromEnv } from './custom/monitoring';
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
const { table } = defineData(backend.createStack('data'), {
  retain: backend.stack.node.tryGetContext('amplify-backend-type') !== 'sandbox',
});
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
const emailSettings = emailSettingsFromEnv();
configureEmail([backend.identity, backend.api], emailSettings);

const httpApi = defineHttpApi(backend.createStack('http-api'), {
  identity: backend.identity.resources.lambda,
  api: backend.api.resources.lambda,
  icons: backend.icons.resources.lambda,
});

// Alarms, a dashboard and an optional budget, notifying AMPWARDEN_ALERT_EMAIL (#53).
const monitoringSettings = monitoringSettingsFromEnv();
const monitoring = defineMonitoring(
  backend.createStack('monitoring'),
  {
    functions: {
      identity: backend.identity.resources.lambda,
      api: backend.api.resources.lambda,
      icons: backend.icons.resources.lambda,
    },
    httpApi,
    table,
    tableIndexes: GLOBAL_INDEXES.map((index) => index.name),
    email: emailSettings.from !== undefined,
  },
  monitoringSettings,
);

// Written to amplify_outputs.json, so a sandbox user can point a Bitwarden client at it, and
// can see whether anyone gets this deployment's alerts.
backend.addOutput({
  custom: {
    apiUrl: httpApi.apiEndpoint,
    alerts: {
      topicArn: monitoring.topic.topicArn,
      notifies: alertRecipients(monitoringSettings),
    },
  },
});
