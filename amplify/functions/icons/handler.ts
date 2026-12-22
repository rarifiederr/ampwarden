import { handle } from '@hono/aws-lambda';
import { createIconsApp } from './app';

/** Lambda entry point for `/icons/*` (API Gateway HTTP API, payload format 2.0). */
export const handler = handle(createIconsApp());
