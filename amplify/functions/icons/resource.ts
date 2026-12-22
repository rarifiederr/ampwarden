import { defineFunction } from '@aws-amplify/backend';

/** Router Lambda for `/icons/*` (see docs/ARCHITECTURE.md). */
export const icons = defineFunction({
  name: 'icons',
  entry: './handler.ts',
  // The newest defineFunction accepts; amplify/backend.ts raises it to Node 26.
  runtime: 24,
  memoryMB: 256,
  // Icon fetches must give up well before the 30 s API Gateway HTTP API integration limit.
  timeoutSeconds: 10,
  logging: { format: 'json', level: 'info', retention: '1 month' },
});
