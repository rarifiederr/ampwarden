import { handle } from '@hono/aws-lambda';
import { createApiApp } from './app';

/** Lambda entry point for `/api/*` (API Gateway HTTP API, payload format 2.0). */
export const handler = handle(createApiApp());
