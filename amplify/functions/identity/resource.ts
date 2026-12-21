import { defineFunction } from '@aws-amplify/backend';

/** Router Lambda for `/identity/*` (see docs/ARCHITECTURE.md). */
export const identity = defineFunction({
  name: 'identity',
  entry: './handler.ts',
  runtime: 22,
  memoryMB: 512,
  timeoutSeconds: 30,
});
