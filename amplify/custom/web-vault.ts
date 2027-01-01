// The web vault (#21, ADR 5): a private S3 bucket holding Vaultwarden's prebuilt web vault,
// unpacked by `scripts/fetch-web-vault.ts`, and the response headers CloudFront serves it with.
// The CloudFront distribution that serves the bucket on the vault hostname comes in #22.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Annotations, Duration, RemovalPolicy, Size, type Stack } from 'aws-cdk-lib';
import {
  HeadersFrameOption,
  HeadersReferrerPolicy,
  ResponseHeadersPolicy,
  type ResponseHeadersPolicyProps,
} from 'aws-cdk-lib/aws-cloudfront';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, CacheControl, Source } from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';
import { buildPaths, isCurrent } from '../../src/web-vault/fetch';
import { isHashedAsset, listFiles } from '../../src/web-vault/files';
import { PIN_FILE } from '../../src/web-vault/pin';

/** Deploy-time setting: deploy this folder instead of the pinned release (docs/web-vault.md). */
export const WEB_VAULT_DIR_ENV = 'AMPWARDEN_WEB_VAULT_DIR';

/**
 * Must also be `true` for a branch deployment to use AMPWARDEN_WEB_VAULT_DIR, so one stray
 * console variable can't swap production's web vault for an unpinned folder.
 */
export const WEB_VAULT_UNPINNED_ENV = 'AMPWARDEN_WEB_VAULT_UNPINNED';

/** Where the web vault loads Vaultwarden's extra stylesheet from (see vaultwarden.css). */
export const VAULTWARDEN_CSS_PATH = 'css/vaultwarden.css';

export class WebVaultSourceError extends Error {
  override name = 'WebVaultSourceError';
}

export interface WebVaultSource {
  /** The folder to deploy: the web vault's `index.html` and everything beside it. */
  dir: string;
  /** True for the release pinned in web-vault.sha256, false for an AMPWARDEN_WEB_VAULT_DIR. */
  pinned: boolean;
}

export interface ResolveOptions {
  /** AMPWARDEN_WEB_VAULT_DIR, if set. */
  overrideDir?: string;
  /** The repository root, where web-vault.sha256 and build/ are. */
  root: string;
  /** True for branch deployments, which must never deploy without a web vault. */
  required: boolean;
  /** AMPWARDEN_WEB_VAULT_UNPINNED is `true`: lets a branch deployment use `overrideDir`. */
  allowUnpinned?: boolean;
}

const FETCH_HINT = 'run `npm run web-vault:fetch` first (docs/web-vault.md)';

/**
 * Picks the folder to deploy, or none for a sandbox that hasn't fetched the web vault. Throws
 * rather than deploy a branch without a web vault, or with one that doesn't match the pin.
 */
export function resolveWebVaultSource(options: ResolveOptions): WebVaultSource | undefined {
  const { overrideDir, root, required, allowUnpinned = false } = options;
  if (overrideDir) {
    if (required && !allowUnpinned) {
      throw new WebVaultSourceError(
        `${WEB_VAULT_DIR_ENV} deploys an unpinned web vault; a branch deployment also needs ${WEB_VAULT_UNPINNED_ENV}=true`,
      );
    }
    const dir = resolve(root, overrideDir);
    if (!existsSync(join(dir, 'index.html'))) {
      throw new WebVaultSourceError(`${WEB_VAULT_DIR_ENV} has no index.html: ${dir}`);
    }
    return { dir, pinned: false };
  }

  const paths = buildPaths(join(root, 'build'));
  const pinText = readFileSync(join(root, PIN_FILE), 'utf8');
  if (isCurrent(paths, pinText)) return { dir: paths.dir, pinned: true };
  if (existsSync(paths.dir)) {
    // Fail even for a sandbox: deploying a stale or partial web vault would be confusing.
    throw new WebVaultSourceError(`build/web-vault doesn't match ${PIN_FILE}; ${FETCH_HINT}`);
  }
  if (required) throw new WebVaultSourceError(`no web vault in build/web-vault; ${FETCH_HINT}`);
  return undefined;
}

/** `resolveWebVaultSource` with its settings read from the environment, as backend.ts uses it. */
export function webVaultSourceFromEnv(
  env: NodeJS.ProcessEnv,
  { root, retain }: { root: string; retain: boolean },
): WebVaultSource | undefined {
  return resolveWebVaultSource({
    overrideDir: env[WEB_VAULT_DIR_ENV] || undefined,
    allowUnpinned: env[WEB_VAULT_UNPINNED_ENV] === 'true',
    root,
    required: retain,
  });
}

export interface WebVaultOptions {
  /** The folder to deploy, or none to create only the bucket (a sandbox without a web vault). */
  source?: WebVaultSource;
  /** As for the table (`amplify/custom/data.ts`): false only for sandboxes. */
  retain: boolean;
}

export interface WebVault {
  bucket: Bucket;
  /** The connector pages, as CloudFront path patterns for the `connectors` headers policy. */
  connectorPaths: string[];
}

/**
 * Connector pages: the top-level `*connector.html` files that two-step login and SSO open in
 * popups or frames, which get the `connectors` headers policy (no CSP, no X-Frame-Options).
 * Listed by exact name rather than matched by a wildcard, so no other key can get that policy.
 */
export const connectorPaths = (files: string[]) =>
  files.filter((file) => /^[\w-]+connector\.html$/.test(file)).map((file) => `/${file}`);

/** Hashed assets never change; everything else is revalidated on every load. */
// (Tests compare with the literal strings, so a change here is a deliberate one.)
export const CACHE_CONTROL = {
  hashed: 'public, max-age=31536000, immutable',
  other: 'no-cache',
} as const;

// aws s3 sync reads `--include`/`--exclude` values as patterns where `*`, `?` and `[` are
// special. Every web vault file name is plain, so exact paths can be passed as patterns; this
// refuses the rest rather than escaping them.
const PLAIN_PATH = /^[\w@+\-./]+$/;

// aws s3 sync patterns for names with a content hash (16 or more hex digits after a dot, or at
// the start of the name), in any folder. An approximation of `isHashedAsset` in glob syntax.
const HEX16 = '[0-9a-f]'.repeat(16);
const ANY_HASHED_NAME = [`*.${HEX16}*`, `${HEX16}*`, `*/${HEX16}*`];

/**
 * The web vault bucket and its contents. The bucket is private: CloudFront (#22) reads it with
 * origin access control. It holds only the public web vault build, so it uses SSE-S3 rather than
 * a customer managed key (the exemption #78 proposes for ADR 4).
 *
 * The files are uploaded in three groups so each gets the right headers: hashed assets with a
 * year of caching, `.wasm` files with their content type, then everything else with `no-cache`.
 * `index.html` is in the last group, so a client never loads an `index.html` whose assets haven't
 * been uploaded yet.
 *
 * The first group also prunes: it deletes every object that is neither in this release nor has a
 * hashed name. So a page an older release had (a connector, say) disappears with the upgrade,
 * while older hashed files stay, and a browser that loaded the previous release can still fetch
 * its lazily loaded chunks.
 */
export function defineWebVault(stack: Stack, { source, retain }: WebVaultOptions): WebVault {
  const bucket = new Bucket(stack, 'WebVaultBucket', {
    blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
    encryption: BucketEncryption.S3_MANAGED,
    enforceSSL: true,
    objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
    // Versioned, so after a bad release it's clear what was served and what changed. Every deploy
    // re-uploads every file (about 100 MB), so older versions expire after two weeks.
    versioned: true,
    lifecycleRules: [
      {
        id: 'ExpireOldVersions',
        noncurrentVersionExpiration: Duration.days(14),
        expiredObjectDeleteMarker: true,
        abortIncompleteMultipartUploadAfter: Duration.days(1),
      },
    ],
    removalPolicy: retain ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    autoDeleteObjects: !retain,
  });

  if (!source) {
    Annotations.of(stack).addWarning(
      `No web vault deployed: ${FETCH_HINT}, or set ${WEB_VAULT_DIR_ENV}.`,
    );
    return { bucket, connectorPaths: [] };
  }

  const files = listFiles(source.dir);
  const unsafe = files.filter((file) => !PLAIN_PATH.test(file));
  if (unsafe.length > 0) {
    throw new WebVaultSourceError(`unsupported file names in the web vault: ${unsafe.join(', ')}`);
  }
  const wasm = files.filter((file) => isHashedAsset(file) && file.endsWith('.wasm'));
  const other = files.filter((file) => !isHashedAsset(file));
  // A web vault built elsewhere may bring its own stylesheet; the pinned release doesn't.
  const addCss = !files.includes(VAULTWARDEN_CSS_PATH);
  if (source.pinned && !addCss) {
    throw new WebVaultSourceError(`the pinned web vault unexpectedly has ${VAULTWARDEN_CSS_PATH}`);
  }
  const hashedFiles = files.filter((file) => isHashedAsset(file) && !file.endsWith('.wasm'));

  const asset = Source.asset(source.dir);
  const common = {
    destinationBucket: bucket,
    // The deployment handler logs its settings and the object keys it copies (public web vault
    // file names, no vault data). Kept as long as the routers' logs. Each deployment also adds
    // its own AWS CLI layer version, though the shared handler uses one; CDK can't share them.
    logGroup: new LogGroup(stack, 'WebVaultDeploymentLogs', {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    }),
    prune: false,
    // The web vault is about 100 MB unpacked; the handler's defaults (128 MB memory, 512 MB of
    // /tmp) are too tight to unzip and sync it reliably.
    memoryLimit: 1024,
    ephemeralStorageSize: Size.gibibytes(2),
  };

  // Filters apply to uploads and deletions alike, and a later filter wins: the excludes keep this
  // release's other files (uploaded below) and every hashed name out of both, then the includes
  // put this release's hashed files back in for upload. Whatever is left in the bucket matches
  // nothing, so it's a file an older release had, and the sync deletes it.
  const hashed = new BucketDeployment(stack, 'WebVaultHashed', {
    ...common,
    prune: true,
    sources: [asset],
    exclude: [...other, VAULTWARDEN_CSS_PATH, ...ANY_HASHED_NAME],
    include: hashedFiles,
    cacheControl: [CacheControl.fromString(CACHE_CONTROL.hashed)],
  });

  const deployments = [hashed];
  if (wasm.length > 0) {
    deployments.push(
      new BucketDeployment(stack, 'WebVaultWasm', {
        ...common,
        sources: [asset],
        exclude: ['*'],
        include: wasm,
        cacheControl: [CacheControl.fromString(CACHE_CONTROL.hashed)],
        // WebAssembly.instantiateStreaming needs it; without it, the web vault's loader falls back
        // to a slower path. The handler's guess (Python's mimetypes) would likely get it right
        // too, but this doesn't depend on it.
        contentType: 'application/wasm',
      }),
    );
  }

  const css = readFileSync(new URL('../../src/web-vault/vaultwarden.css', import.meta.url), 'utf8');
  const rest = new BucketDeployment(stack, 'WebVaultOther', {
    ...common,
    sources: addCss ? [asset, Source.data(VAULTWARDEN_CSS_PATH, css)] : [asset],
    exclude: ['*'],
    include: addCss ? [...other, VAULTWARDEN_CSS_PATH] : other,
    cacheControl: [CacheControl.fromString(CACHE_CONTROL.other)],
  });
  for (const deployment of deployments) rest.node.addDependency(deployment);

  return { bucket, connectorPaths: connectorPaths(files) };
}

// Response headers for the web vault, ported from Vaultwarden's `AppHeaders` fairing in
// src/util.rs (1.35.2). Vaultwarden picks the variant per response; CloudFront picks it per path
// pattern, so #22 attaches each policy to the cache behavior for its paths.

export const PERMISSIONS_POLICY = [
  'accelerometer',
  'ambient-light-sensor',
  'autoplay',
  'battery',
  'camera',
  'display-capture',
  'document-domain',
  'encrypted-media',
  'execution-while-not-rendered',
  'execution-while-out-of-viewport',
  'fullscreen',
  'geolocation',
  'gyroscope',
  'keyboard-map',
  'magnetometer',
  'microphone',
  'midi',
  'payment',
  'picture-in-picture',
  'screen-wake-lock',
  'sync-xhr',
  'usb',
  'web-share',
  'xr-spatial-tracking',
]
  .map((feature) => `${feature}=()`)
  .join(', ');

/**
 * The web vault's Content-Security-Policy: Vaultwarden's, without its configurable extra sources
 * and without the Duo hosts in child-src and frame-src. Web vault 2025.x uses frameless Duo, a
 * top-level redirect through duo-redirect-connector.html, which those directives don't govern, so
 * the hosts aren't needed even if Duo two-step login (API-SURFACE, phase 2) is added.
 * - frame-ancestors: the Bitwarden browser extensions (Chrome Web Store, Edge Add-ons, Firefox).
 *   Firefox gives every install its own extension ID, so `moz-extension://*` is the only way to
 *   allow it (Vaultwarden does the same); it also lets any other Firefox extension frame the vault.
 * - img-src: Have I Been Pwned breach logos. Website icons come from /icons on the same origin.
 * - connect-src: the leaked password check (api.pwnedpasswords.com), the two-step login
 *   directory (api.2fa.directory) and the email alias services of the username generator.
 */
export const WEB_VAULT_CSP = [
  "default-src 'none'",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "media-src 'self'",
  "object-src 'self' blob:",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "child-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'self' chrome-extension://nngceckbapebfimnlniiiahkandclblb chrome-extension://jbkfoedolllekgbhcbcoahefnbanhhlh moz-extension://*",
  "img-src 'self' data: https://haveibeenpwned.com",
  "connect-src 'self' https://api.pwnedpasswords.com https://api.2fa.directory https://app.simplelogin.io/api/ https://app.addy.io/api/ https://api.fastmail.com/ https://api.forwardemail.net",
].join('; ');

/** For images, mainly SVGs, which could otherwise run script when opened directly. */
export const IMAGE_CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; frame-src 'none'; object-src 'none'";

export interface WebVaultHeaders {
  /** The default behavior: the web vault itself. */
  app: ResponseHeadersPolicy;
  /** The connector pages that two-step login and SSO open in popups or frames. */
  connectors: ResponseHeadersPolicy;
  /** Web vault images, and the website icons from the icons Lambda. */
  images: ResponseHeadersPolicy;
}

/**
 * CloudFront path patterns for the `images` policy. `/icons/*` is the icons Lambda's behavior:
 * like Vaultwarden, it gets the image CSP and no CORP, which the desktop app trips on. The
 * `connectors` policy goes on each of `WebVault.connectorPaths`, never on a wildcard.
 */
export const IMAGE_PATH_PATTERNS = ['/images/*', '/favicon.ico', '/icons/*'] as const;

type Variant = { csp?: string; frameOptions: boolean; corp: boolean };

function policyProps({ csp, frameOptions, corp }: Variant): ResponseHeadersPolicyProps {
  const customHeaders = [
    { header: 'Permissions-Policy', value: PERMISSIONS_POLICY, override: true },
    { header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true },
  ];
  // Not on images: some clients, such as the desktop app, then fail to load them.
  if (corp) {
    customHeaders.push({
      header: 'Cross-Origin-Resource-Policy',
      value: 'same-origin',
      override: true,
    });
  }
  return {
    comment: 'Ampwarden web vault security headers',
    securityHeadersBehavior: {
      ...(csp && { contentSecurityPolicy: { contentSecurityPolicy: csp, override: true } }),
      contentTypeOptions: { override: true },
      ...(frameOptions && {
        frameOptions: { frameOption: HeadersFrameOption.SAMEORIGIN, override: true },
      }),
      referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.SAME_ORIGIN, override: true },
      strictTransportSecurity: {
        accessControlMaxAge: Duration.days(730),
        includeSubdomains: false,
        preload: false,
        override: true,
      },
      // Obsolete and itself an XS-Leak risk; "0" turns it off in browsers that still have it.
      xssProtection: { protection: false, override: true },
    },
    customHeadersBehavior: { customHeaders },
  };
}

/**
 * The response headers policies for the web vault's cache behaviors. Not created by the backend
 * yet: #22 calls this when it adds the distribution, since an unattached policy does nothing and
 * counts against the account's quota of 20.
 */
export function defineWebVaultHeaders(scope: Construct): WebVaultHeaders {
  return {
    app: new ResponseHeadersPolicy(
      scope,
      'WebVaultHeaders',
      policyProps({ csp: WEB_VAULT_CSP, frameOptions: true, corp: true }),
    ),
    // Like Vaultwarden and Bitwarden: no CSP or X-Frame-Options, or WebAuthn and Duo popups and
    // frames break.
    connectors: new ResponseHeadersPolicy(
      scope,
      'WebVaultConnectorHeaders',
      policyProps({ frameOptions: false, corp: true }),
    ),
    images: new ResponseHeadersPolicy(
      scope,
      'WebVaultImageHeaders',
      policyProps({ csp: IMAGE_CSP, frameOptions: true, corp: false }),
    ),
  };
}
