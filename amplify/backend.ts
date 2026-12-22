import { defineBackend } from '@aws-amplify/backend';
import { Runtime } from 'aws-cdk-lib/aws-lambda';
import { TABLE_NAME_ENV } from '../src/repositories/schema';
import { defineData } from './custom/data';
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

// The DynamoDB table (#8). Only sandboxes are disposable: any other deployment type, or a
// missing one, keeps its data if the stack is ever deleted.
const { table } = defineData(backend.createStack('data'), {
  retain: backend.stack.node.tryGetContext('amplify-backend-type') !== 'sandbox',
});
for (const fn of [backend.identity, backend.api]) {
  table.grantReadWriteData(fn.resources.lambda);
  fn.addEnvironment(TABLE_NAME_ENV, table.tableName);
}
