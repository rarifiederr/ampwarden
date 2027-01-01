import { normalizeOrigin } from '../http/cors';

/**
 * The Bitwarden server version Ampwarden reports in `/api/config` and `/api/version`.
 *
 * Clients gate features on this value: a client turns a feature on only when the server reports
 * at least the version that introduced it, and then expects the server to support it. So it must
 * match what Ampwarden implements, and is raised deliberately, one feature at a time. Every
 * change is recorded in docs/compatibility.md.
 *
 * Clients parse it with `semver` (`ConfigService.checkServerMeetsVersionRequirement$` in
 * bitwarden/clients), which throws on anything but `MAJOR.MINOR.PATCH` without leading zeros.
 */
export const BITWARDEN_SERVER_VERSION = '2025.12.0';

/** Shown by clients as the third-party server they are connected to. */
export const SERVER_NAME = 'Ampwarden';
export const SERVER_URL = 'https://github.com/rarifiederr/ampwarden';

/** Push technology values from the Bitwarden server's `PushTechnologyType`. 0 is SignalR. */
export const PUSH_TECHNOLOGY_SIGNALR = 0;

/** The `/api/config` response, as the Bitwarden server's `ConfigResponseModel` names it. */
export interface ServerConfigResponse {
  version: string;
  gitHash: string | null;
  server: { name: string; url: string };
  settings: { disableUserRegistration: boolean };
  environment: {
    vault: string;
    api: string;
    identity: string;
    notifications: string;
    sso: string;
    cloudRegion: null;
  };
  push: { pushTechnology: number; vapidPublicKey: null };
  featureStates: Record<string, boolean | string | number>;
  object: 'config';
}

export interface ServerConfigOptions {
  /** The public origin clients use: the web vault's, which also serves `/api` and `/identity`. */
  origin: string;
  /** The commit this deployment was built from, or null when unknown (sandboxes). */
  gitHash: string | null;
  /** Whether new accounts may register. */
  registrationEnabled: boolean;
}

/**
 * Builds the `/api/config` body. The shape follows Vaultwarden's `config()` in
 * `src/api/core/mod.rs`: every URL is on the one public origin (ADR 3), SSO is off (empty
 * string), there is no cloud region, and push is SignalR with no VAPID key, as for any
 * self-hosted server.
 *
 * `featureStates` is empty, so every client feature flag takes its default. Feature issues add
 * flags here when they implement the server side of one, and record it in docs/compatibility.md.
 */
export function buildServerConfig(options: ServerConfigOptions): ServerConfigResponse {
  const origin = options.origin;
  return {
    version: BITWARDEN_SERVER_VERSION,
    gitHash: options.gitHash,
    server: { name: SERVER_NAME, url: SERVER_URL },
    settings: { disableUserRegistration: !options.registrationEnabled },
    environment: {
      vault: origin,
      api: `${origin}/api`,
      identity: `${origin}/identity`,
      notifications: `${origin}/notifications`,
      sso: '',
      cloudRegion: null,
    },
    push: { pushTechnology: PUSH_TECHNOLOGY_SIGNALR, vapidPublicKey: null },
    featureStates: {},
    object: 'config',
  };
}

/**
 * The public origin for `environment` URLs: the configured web vault origin (`VAULT_ORIGIN`,
 * which the CloudFront issue sets), or else the origin the request arrived on. The fallback is
 * the API Gateway URL in a sandbox without CloudFront, which is also the URL a client is given
 * there. Behind CloudFront the request's host is the API Gateway origin rather than the vault
 * hostname, which is why the configured origin wins. A configured `http:` origin is used only on a
 * loopback host. (#22 should fail the synth when a branch deployment's `VAULT_ORIGIN` is missing or
 * invalid; until then a bad value falls back silently, like CORS.)
 */
export function publicOrigin(configured: string | undefined, requestUrl: string): string {
  const origin = normalizeOrigin(configured);
  return origin && isSecureOrigin(origin) ? origin : new URL(requestUrl).origin;
}

/**
 * Whether clients may be sent to `origin`: https, or plain http only on a loopback host for local
 * development. A misconfigured `http:` vault origin must not tell clients to send logins and vault
 * data in the clear.
 */
function isSecureOrigin(origin: string): boolean {
  const url = new URL(origin);
  return url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/** A full or abbreviated lowercase commit hash. */
const GIT_HASH = /^[0-9a-f]{7,40}$/;

/** The deployment's commit hash from `GIT_HASH`, or null when it is missing or malformed. */
export function gitHashFrom(value: string | undefined): string | null {
  return value && GIT_HASH.test(value) ? value : null;
}
