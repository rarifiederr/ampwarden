import { defineFunction } from '@aws-amplify/backend';

/** Router Lambda for `/api/*` (see docs/ARCHITECTURE.md). */
export const api = defineFunction({
  name: 'api',
  entry: './handler.ts',
  // The newest defineFunction accepts; amplify/backend.ts raises it to Node 26.
  runtime: 24,
  memoryMB: 512,
  // Below the 30 s API Gateway HTTP API integration limit; /api/sync and imports get the most.
  timeoutSeconds: 29,
  logging: { format: 'json', level: 'info', retention: '1 month' },
});
