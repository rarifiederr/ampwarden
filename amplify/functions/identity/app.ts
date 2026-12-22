import { createRouter, type RouterOptions } from '../../../src/http/index';

/**
 * Router for `/identity/*`. The login issues add prelogin, registration and
 * `/connect/token`; until then every path is a Bitwarden-shaped 404.
 */
export function createIdentityApp(options: Omit<RouterOptions, 'basePath'> = {}) {
  return createRouter({ ...options, basePath: '/identity' });
}
