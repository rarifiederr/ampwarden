import { defineBackend } from '@aws-amplify/backend';
import { api } from './functions/api/resource';
import { identity } from './functions/identity/resource';

/**
 * Ampwarden backend. Resources Amplify does not model (HTTP API, CloudFront, KMS signing key,
 * DynamoDB table) are added as CDK stacks in `amplify/custom/*.ts` with `backend.createStack()`.
 */
defineBackend({
  identity,
  api,
});
