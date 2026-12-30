import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'src/**/*.test.ts', 'amplify/**/*.test.ts'],
    environment: 'node',
    // One DynamoDB Local for the repository tests (needs Java 17+, or DYNAMODB_ENDPOINT).
    globalSetup: ['test/dynamodb-local.global.ts'],
  },
});
