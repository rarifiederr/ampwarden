import { createRouter, defaultVaultOrigin, type RouterOptions } from '../../../src/http/index';
import {
  BITWARDEN_SERVER_VERSION,
  buildServerConfig,
  gitHashFrom,
  publicOrigin,
} from '../../../src/metadata/server-config';

/** Formats a date the way Bitwarden responses carry them: ISO 8601, UTC, microseconds. */
export function formatDate(date: Date): string {
  return date.toISOString().replace(/Z$/, '000Z');
}

export interface ApiAppOptions extends Omit<RouterOptions, 'basePath'> {
  /** The deployment's commit hash. Defaults to the `GIT_HASH` environment variable. */
  gitHash?: () => string | undefined;
  /**
   * Whether `/api/config` tells clients that registration is open. Off until registration
   * (#13) exists, so clients don't offer a sign-up that can't succeed.
   */
  registrationEnabled?: () => boolean;
}

/** Router for `/api/*`. Feature issues add their routes here. */
export function createApiApp(options: ApiAppOptions = {}) {
  const { gitHash, registrationEnabled, ...routerOptions } = options;
  const app = createRouter({ ...routerOptions, basePath: '/api' });
  // The same origin CORS allows, so the two can't disagree.
  const vaultOrigin = options.vaultOrigin ?? defaultVaultOrigin;
  const readGitHash = gitHash ?? (() => process.env.GIT_HASH);

  // Health checks. Like Vaultwarden and the Bitwarden server, both answer with the current time
  // (Vaultwarden: `alive` and `now` in src/api/core/mod.rs).
  app.get('/alive', (c) => c.json(formatDate(new Date())));
  app.get('/now', (c) => c.json(formatDate(new Date())));

  // The Bitwarden server answers with its own version (`InfoController.GetVersion`); Ampwarden
  // answers with the Bitwarden version it is compatible with, the same one `/config` reports.
  app.get('/version', (c) => c.json(BITWARDEN_SERVER_VERSION));

  // Read by every client before login, unauthenticated (Vaultwarden: `config` in
  // src/api/core/mod.rs).
  app.get('/config', (c) =>
    c.json(
      buildServerConfig({
        origin: publicOrigin(vaultOrigin(), c.req.url),
        gitHash: gitHashFrom(readGitHash()),
        registrationEnabled: registrationEnabled?.() ?? false,
      }),
    ),
  );

  return app;
}
