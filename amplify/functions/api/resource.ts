import { defineFunction } from '@aws-amplify/backend';

/** Router Lambda for `/api/*` (see docs/ARCHITECTURE.md). */
export const api = defineFunction({
  name: 'api',
  entry: './handler.ts',
  runtime: 22,
  memoryMB: 512,
  timeoutSeconds: 30,
});
