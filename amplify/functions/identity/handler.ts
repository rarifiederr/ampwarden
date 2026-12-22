import { handle } from '@hono/aws-lambda';
import { createIdentityApp } from './app';

/** Lambda entry point for `/identity/*` (API Gateway HTTP API, payload format 2.0). */
export const handler = handle(createIdentityApp());
