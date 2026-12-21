import { defineFunction } from '@aws-amplify/backend';

/** Router Lambda for `/identity/*` (see docs/ARCHITECTURE.md). */
export const identity = defineFunction({
  name: 'identity',
  entry: './handler.ts',
  // The newest defineFunction accepts; amplify/backend.ts raises it to Node 26.
  runtime: 24,
  memoryMB: 512,
  // Below the 30 s API Gateway HTTP API integration limit, so the client never waits on a
  // Lambda that API Gateway has already given up on.
  timeoutSeconds: 15,
  logging: { format: 'json', level: 'info', retention: '1 month' },
});
