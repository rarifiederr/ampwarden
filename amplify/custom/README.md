# Custom CDK stacks

Resources that Amplify Gen 2 does not model directly (the API Gateway HTTP API, the
CloudFront distribution, the KMS signing key, the DynamoDB table) live here, one file per
stack, each created from `amplify/backend.ts` with `backend.createStack()`.

`encryption.ts` holds the symmetric KMS keys (data and logs) and the
encryption setting; see ADR 4 and `docs/encryption.md`.
