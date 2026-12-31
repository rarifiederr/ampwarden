import { defineConfig } from 'vitest/config';

// The compatibility harness (#10, docs/testing.md). Run it through `npm run test:e2e`
// or `npm run test:contract`, which set the target server; `npm test` never runs it.
export default defineConfig({
  test: {
    include: ['e2e/**/*.e2e.ts'],
    environment: 'node',
    // The suites share one server and its rate limits, so files run one at a time.
    fileParallelism: false,
    // Real servers, key derivation and the bw CLI are slow next to unit tests.
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
