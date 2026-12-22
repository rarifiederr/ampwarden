import { createRouter, type RouterOptions } from '../../../src/http/index';

/**
 * Router for `/icons/*`. The icon service issue (#33) adds `/icons/<host>/icon.png`; until then
 * every path is a 404. Paths aren't logged here because they name the sites in a user's vault.
 */
export function createIconsApp(options: Omit<RouterOptions, 'basePath' | 'logPaths'> = {}) {
  return createRouter({ ...options, basePath: '/icons', logPaths: false });
}
