import { createRouter, type RouterOptions } from '../../../src/http/index';

/** Formats a date the way Bitwarden responses carry them: ISO 8601, UTC, microseconds. */
export function formatDate(date: Date): string {
  return date.toISOString().replace(/Z$/, '000Z');
}

/** Router for `/api/*`. Feature issues add their routes here. */
export function createApiApp(options: Omit<RouterOptions, 'basePath'> = {}) {
  const app = createRouter({ ...options, basePath: '/api' });

  // Health check. Like Vaultwarden and the Bitwarden server, it answers with the current time.
  app.get('/alive', (c) => c.json(formatDate(new Date())));

  return app;
}
