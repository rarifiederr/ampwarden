import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defineWebVault,
  defineWebVaultHeaders,
  IMAGE_PATH_PATTERNS,
  PERMISSIONS_POLICY,
  connectorPaths,
  webVaultSourceFromEnv,
  IMAGE_CSP,
  resolveWebVaultSource,
  VAULTWARDEN_CSS_PATH,
  WEB_VAULT_CSP,
  WebVaultSourceError,
} from '../amplify/custom/web-vault';
import { buildPaths } from '../src/web-vault/fetch';
import { PIN_FILE } from '../src/web-vault/pin';
import { WEB_VAULT_FILES, webVaultDir } from './web-vault-fixtures';

const dirs: string[] = [];
const track = (dir: string) => {
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PIN = `${'b'.repeat(64)}  bw_web_v2025.12.1+build.3.tar.gz\n`;

/** A repository root with a pin and, optionally, an unpacked web vault and its marker. */
function repoRoot({ unpacked = false, marker = PIN }: { unpacked?: boolean; marker?: string }) {
  const root = track(mkdtempSync(join(tmpdir(), 'ampwarden-root-')));
  writeFileSync(join(root, PIN_FILE), PIN);
  if (unpacked) {
    const paths = buildPaths(join(root, 'build'));
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(join(paths.dir, 'index.html'), '<!doctype html>');
    if (marker) writeFileSync(paths.marker, marker);
  }
  return root;
}

describe('resolveWebVaultSource', () => {
  it('uses the unpacked release when its marker matches the pin', () => {
    const root = repoRoot({ unpacked: true });
    for (const required of [true, false]) {
      expect(resolveWebVaultSource({ root, required })).toEqual({
        dir: buildPaths(join(root, 'build')).dir,
        pinned: true,
      });
    }
  });

  it('refuses a folder unpacked from another pin, or without a marker, even in a sandbox', () => {
    for (const marker of [`${'c'.repeat(64)}  bw_web_v2025.1.0.tar.gz\n`, '']) {
      const root = repoRoot({ unpacked: true, marker });
      expect(() => resolveWebVaultSource({ root, required: false })).toThrow(WebVaultSourceError);
    }
  });

  it('fails a branch deployment with no web vault, but lets a sandbox go without', () => {
    const root = repoRoot({});
    expect(() => resolveWebVaultSource({ root, required: true })).toThrow(/web-vault:fetch/);
    expect(resolveWebVaultSource({ root, required: false })).toBeUndefined();
  });

  it('uses AMPWARDEN_WEB_VAULT_DIR when set, and requires an index.html in it', () => {
    const root = repoRoot({});
    const dir = track(webVaultDir());
    expect(
      resolveWebVaultSource({ root, required: true, overrideDir: dir, allowUnpinned: true }),
    ).toEqual({
      dir,
      pinned: false,
    });
    const empty = track(mkdtempSync(join(tmpdir(), 'ampwarden-empty-')));
    expect(() => resolveWebVaultSource({ root, required: false, overrideDir: empty })).toThrow(
      /index\.html/,
    );
  });
});

describe('webVaultSourceFromEnv', () => {
  it('requires a web vault for a branch deployment and not for a sandbox', () => {
    const root = repoRoot({});
    expect(() => webVaultSourceFromEnv({}, { root, retain: true })).toThrow(/web-vault:fetch/);
    expect(webVaultSourceFromEnv({}, { root, retain: false })).toBeUndefined();
  });

  it('lets a branch use AMPWARDEN_WEB_VAULT_DIR only with AMPWARDEN_WEB_VAULT_UNPINNED=true', () => {
    const root = repoRoot({});
    const dir = track(webVaultDir());
    expect(() =>
      webVaultSourceFromEnv({ AMPWARDEN_WEB_VAULT_DIR: dir }, { root, retain: true }),
    ).toThrow(/AMPWARDEN_WEB_VAULT_UNPINNED/);
    expect(() =>
      webVaultSourceFromEnv(
        { AMPWARDEN_WEB_VAULT_DIR: dir, AMPWARDEN_WEB_VAULT_UNPINNED: '1' },
        { root, retain: true },
      ),
    ).toThrow(/AMPWARDEN_WEB_VAULT_UNPINNED/);
    expect(
      webVaultSourceFromEnv(
        { AMPWARDEN_WEB_VAULT_DIR: dir, AMPWARDEN_WEB_VAULT_UNPINNED: 'true' },
        { root, retain: true },
      ),
    ).toEqual({ dir, pinned: false });
    // A sandbox needs no second setting, and an empty value means unset.
    expect(
      webVaultSourceFromEnv({ AMPWARDEN_WEB_VAULT_DIR: dir }, { root, retain: false }),
    ).toEqual({
      dir,
      pinned: false,
    });
    expect(webVaultSourceFromEnv({ AMPWARDEN_WEB_VAULT_DIR: '' }, { root, retain: false })).toBe(
      undefined,
    );
  });
});

type Deployment = {
  Properties: {
    Exclude?: string[];
    Include?: string[];
    Prune: boolean;
    SystemMetadata?: Record<string, string>;
    SourceObjectKeys?: unknown[];
  };
  DependsOn?: string[];
};

function synth(files = WEB_VAULT_FILES, { pinned = true, retain = true } = {}) {
  const stack = new Stack(new App(), 'WebVault');
  defineWebVault(stack, { source: { dir: track(webVaultDir(files)), pinned }, retain });
  const template = Template.fromStack(stack);
  const deployments = template.findResources('Custom::CDKBucketDeployment') as Record<
    string,
    Deployment
  >;
  const byName = (name: string) => {
    const entry = Object.entries(deployments).find(([id]) => id.startsWith(name));
    expect(entry).toBeDefined();
    return { id: entry![0], ...entry![1] };
  };
  return { template, deployments, byName };
}

type Found = { Properties?: Record<string, any>; DeletionPolicy?: string };
const all = (template: Template, type: string) =>
  Object.values(template.findResources(type)) as Found[];

const OTHER = [
  '.nojekyll',
  'app-id.json',
  'images/logo-dark@2x.png',
  'images/logo.svg',
  'index.html',
  'locales/en/messages.json',
  'webauthn-connector.html',
];
const HASHED = [
  'app/main.0123456789abcdef0123.js',
  'app/main.0123456789abcdef0123.js.map',
  'fonts/bwi-font.0ee50304b93ab65e19a0.woff2',
];
const WASM = 'fedcba98765432100123.module.wasm';
const YEAR = 'public, max-age=31536000, immutable';

/** Python's fnmatch, as aws s3 sync applies `--exclude` and `--include` to whole paths. */
const fnmatch = (pattern: string, path: string) =>
  new RegExp(
    `^${pattern
      .replaceAll(/[.+^${}()|\\]/g, '\\$&')
      .replaceAll('*', '.*')
      .replaceAll('?', '.')
      .replaceAll('[!', '[^')}$`,
    's',
  ).test(path);

/** Whether aws s3 sync acts on `path`: every filter that matches decides, the last one wins. */
const selected = (path: string, exclude: string[] = [], include: string[] = []) => {
  let chosen = true;
  for (const pattern of exclude) if (fnmatch(pattern, path)) chosen = false;
  for (const pattern of include) if (fnmatch(pattern, path)) chosen = true;
  return chosen;
};

describe('defineWebVault', () => {
  it('creates a private bucket that refuses plain HTTP', () => {
    const { template } = synth();
    const buckets = all(template, 'AWS::S3::Bucket');
    expect(buckets).toHaveLength(1);
    expect(buckets[0]!.Properties).toMatchObject({
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
      VersioningConfiguration: { Status: 'Enabled' },
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'ExpireOldVersions',
            Status: 'Enabled',
            NoncurrentVersionExpiration: { NoncurrentDays: 14 },
            ExpiredObjectDeleteMarker: true,
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          },
        ],
      },
    });
    const statements = all(template, 'AWS::S3::BucketPolicy').flatMap(
      (policy) => policy.Properties!.PolicyDocument.Statement as Record<string, unknown>[],
    );
    expect(statements).toContainEqual(
      expect.objectContaining({
        Effect: 'Deny',
        Condition: { Bool: { 'aws:SecureTransport': 'false' } },
      }),
    );
    // Nothing grants public access: CloudFront gets read access through origin access control
    // (#22). The auto-delete handler's grant (sandboxes only) names its role.
    for (const statement of statements.filter((st) => st.Effect === 'Allow')) {
      expect(JSON.stringify(statement.Principal)).not.toMatch(/"\*"|^"\*"$/);
    }
  });

  it('keeps a branch bucket and empties and deletes a sandbox one', () => {
    const branch = synth().template;
    expect(all(branch, 'AWS::S3::Bucket')[0]!.DeletionPolicy).toBe('Retain');
    expect(all(branch, 'Custom::S3AutoDeleteObjects')).toHaveLength(0);
    const sandbox = synth(WEB_VAULT_FILES, { retain: false }).template;
    expect(all(sandbox, 'AWS::S3::Bucket')[0]!.DeletionPolicy).toBe('Delete');
    expect(all(sandbox, 'Custom::S3AutoDeleteObjects')).toHaveLength(1);
  });

  it('uploads exactly the hashed non-wasm files with a year of caching', () => {
    const hashed = synth().byName('WebVaultHashed');
    expect(hashed.Properties.SystemMetadata).toEqual({ 'cache-control': YEAR });
    const { Exclude, Include } = hashed.Properties;
    const uploaded = Object.keys(WEB_VAULT_FILES).filter((path) =>
      selected(path, Exclude, Include),
    );
    expect(uploaded.toSorted()).toEqual(HASHED.toSorted());
  });

  it('prunes files only an older release had, but keeps older hashed files', () => {
    const hashed = synth().byName('WebVaultHashed');
    expect(hashed.Properties.Prune).toBe(true);
    const { Exclude, Include } = hashed.Properties;
    const inRelease = new Set(Object.keys(WEB_VAULT_FILES));
    const deleted = (key: string) => !inRelease.has(key) && selected(key, Exclude, Include);
    // Pages and scripts an older release had, now gone: deleted.
    const stale = ['old-connector.html', 'scripts/old.js', 'locales/xx/messages.json'];
    expect(stale.filter(deleted)).toEqual(stale);
    // Older hashed chunks, which open tabs may still load, and this release's other files and the
    // stylesheet (uploaded by the last group): kept.
    const kept = [
      'app/main.ffffffffffffffffffff.js',
      'aaaaaaaaaaaaaaaaaaaa.module.wasm',
      'fonts/bwi-font.1111111111111111aaaa.woff2',
      '1234.abcdef0123456789abcd.js',
      ...OTHER,
      VAULTWARDEN_CSS_PATH,
    ];
    expect(kept.filter(deleted)).toEqual([]);
  });

  it('serves hashed .wasm files as application/wasm', () => {
    const wasm = synth().byName('WebVaultWasm');
    expect(wasm.Properties.SystemMetadata).toEqual({
      'cache-control': YEAR,
      'content-type': 'application/wasm',
    });
    expect(wasm.Properties.Prune).toBe(false);
    const uploaded = Object.keys(WEB_VAULT_FILES).filter((path) =>
      selected(path, wasm.Properties.Exclude, wasm.Properties.Include),
    );
    expect(uploaded).toEqual([WASM]);
  });

  it('uploads index.html and the other unhashed files last, with no-cache, and adds the css', () => {
    const { byName, deployments } = synth();
    expect(Object.keys(deployments)).toHaveLength(3);
    const other = byName('WebVaultOther');
    expect(other.Properties.SystemMetadata).toEqual({ 'cache-control': 'no-cache' });
    expect(other.Properties.Prune).toBe(false);
    const uploaded = [...Object.keys(WEB_VAULT_FILES), VAULTWARDEN_CSS_PATH].filter((path) =>
      selected(path, other.Properties.Exclude, other.Properties.Include),
    );
    expect(uploaded.toSorted()).toEqual([...OTHER, VAULTWARDEN_CSS_PATH].toSorted());
    expect(other.Properties.SourceObjectKeys).toHaveLength(2);
    expect(other.DependsOn).toEqual(
      expect.arrayContaining([byName('WebVaultHashed').id, byName('WebVaultWasm').id]),
    );
  });

  it('lists the connector pages by exact name', () => {
    const real = [
      'duo-redirect-connector.html',
      'redirect-connector.html',
      'sso-connector.html',
      'webauthn-connector.html',
      'webauthn-fallback-connector.html',
      'webauthn-mobile-connector.html',
    ];
    expect(
      connectorPaths([...real, 'index.html', 'connectors/webauthn.0123456789abcdef.js']),
    ).toEqual(real.map((name) => `/${name}`));
    expect(connectorPaths(['a/b-connector.html', 'connector.html.bak'])).toEqual([]);
  });

  it('gives the deployment handler room for the web vault and a log retention', () => {
    const { template } = synth();
    const handlers = all(template, 'AWS::Lambda::Function').filter(
      (fn) => fn.Properties!.MemorySize === 1024,
    );
    expect(handlers).toHaveLength(1);
    expect(handlers[0]!.Properties!.EphemeralStorage).toEqual({ Size: 2048 });
    expect(handlers[0]!.Properties!.LoggingConfig).toBeDefined();
    expect(all(template, 'AWS::Logs::LogGroup').map((g) => g.Properties!.RetentionInDays)).toEqual([
      30,
    ]);
  });

  it('skips the wasm deployment when there is no wasm', () => {
    const files = { ...WEB_VAULT_FILES };
    delete files['fedcba98765432100123.module.wasm'];
    expect(Object.keys(synth(files).deployments)).toHaveLength(2);
  });

  it("keeps a custom build's own vaultwarden.css, but refuses one in the pinned release", () => {
    const files = { ...WEB_VAULT_FILES, [VAULTWARDEN_CSS_PATH]: '/* mine */' };
    const other = synth(files, { pinned: false }).byName('WebVaultOther');
    expect(other.Properties.SourceObjectKeys).toHaveLength(1);
    expect(() => synth(files, { pinned: true })).toThrow(WebVaultSourceError);
  });

  it('refuses file names that aws s3 sync would read as patterns', () => {
    for (const name of ['a[1].js', 'a*.js', 'a?.js', 'sp ace.js']) {
      expect(() => synth({ ...WEB_VAULT_FILES, [name]: 'x' })).toThrow(/unsupported file names/);
    }
  });

  it('refuses symlinks in a self-built web vault', () => {
    const dir = track(webVaultDir());
    symlinkSync(join(dir, 'index.html'), join(dir, 'link.html'));
    const stack = new Stack(new App(), 'WebVault');
    expect(() => defineWebVault(stack, { source: { dir, pinned: false }, retain: true })).toThrow(
      /not a regular file/,
    );
  });

  it('creates only the bucket, with a warning, when there is no web vault', () => {
    const stack = new Stack(new App(), 'WebVault');
    defineWebVault(stack, { retain: false });
    const template = Template.fromStack(stack);
    expect(all(template, 'AWS::S3::Bucket')).toHaveLength(1);
    expect(all(template, 'Custom::CDKBucketDeployment')).toHaveLength(0);
    const warnings = Annotations.fromStack(stack).findWarning('*', Match.anyValue());
    expect(JSON.stringify(warnings)).toContain('web-vault:fetch');
  });

  it('ships the Vaultwarden stylesheet ported from 1.35.2', () => {
    const css = readFileSync('src/web-vault/vaultwarden.css', 'utf8');
    expect(css).toContain('vaultwarden.scss.hbs');
    for (const selector of [
      '.vw-sso-login',
      '.providers-2fa-0',
      '.providers-2fa-1',
      '.providers-2fa-2',
      "bit-nav-item[route='sends']",
    ]) {
      expect(css).toContain(selector);
    }
  });
});

describe('defineWebVaultHeaders', () => {
  const stack = new Stack(new App(), 'Headers');
  const policies = defineWebVaultHeaders(stack);
  const template = Template.fromStack(stack);
  const config = (policy: { node: { defaultChild?: unknown } }) =>
    template.toJSON().Resources[stack.getLogicalId(policy.node.defaultChild as never)].Properties
      .ResponseHeadersPolicyConfig as {
      SecurityHeadersConfig: Record<string, Record<string, unknown> | undefined>;
      CustomHeadersConfig: { Items: { Header: string; Value: string }[] };
    };
  const custom = (policy: Parameters<typeof config>[0]) =>
    Object.fromEntries(config(policy).CustomHeadersConfig.Items.map((i) => [i.Header, i.Value]));

  it('creates three policies', () => {
    expect(all(template, 'AWS::CloudFront::ResponseHeadersPolicy')).toHaveLength(3);
  });

  it("sends the web vault Vaultwarden's CSP without Duo or extra sources", () => {
    const security = config(policies.app).SecurityHeadersConfig;
    expect(security.ContentSecurityPolicy).toEqual({
      ContentSecurityPolicy: WEB_VAULT_CSP,
      Override: true,
    });
    // The whole policy, so any change to it is a deliberate one (Vaultwarden 1.35.2's AppHeaders
    // without the Duo hosts or its configurable sources).
    expect(WEB_VAULT_CSP.split('; ')).toEqual([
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
    ]);
    expect(security.FrameOptions).toEqual({ FrameOption: 'SAMEORIGIN', Override: true });
    expect(custom(policies.app)['Cross-Origin-Resource-Policy']).toBe('same-origin');
  });

  it('sends the usual security headers on every variant', () => {
    for (const policy of Object.values(policies)) {
      const security = config(policy).SecurityHeadersConfig;
      expect(security.ContentTypeOptions).toEqual({ Override: true });
      expect(security.ReferrerPolicy).toEqual({ ReferrerPolicy: 'same-origin', Override: true });
      expect(security.XSSProtection).toEqual({ Protection: false, Override: true });
      expect(security.StrictTransportSecurity).toMatchObject({
        AccessControlMaxAgeSec: 63_072_000,
        IncludeSubdomains: false,
        Preload: false,
      });
      expect(custom(policy)['Permissions-Policy']).toBe(PERMISSIONS_POLICY);
      expect(custom(policy)['X-Robots-Tag']).toBe('noindex, nofollow');
      for (const item of config(policy).CustomHeadersConfig.Items) {
        expect((item as { Override?: boolean }).Override).toBe(true);
      }
    }
  });

  it('turns off every feature Vaultwarden lists in Permissions-Policy', () => {
    expect(PERMISSIONS_POLICY).toBe(
      'accelerometer=(), ambient-light-sensor=(), autoplay=(), battery=(), camera=(), display-capture=(), document-domain=(), encrypted-media=(), execution-while-not-rendered=(), execution-while-out-of-viewport=(), fullscreen=(), geolocation=(), gyroscope=(), keyboard-map=(), magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(), screen-wake-lock=(), sync-xhr=(), usb=(), web-share=(), xr-spatial-tracking=()',
    );
  });

  it('sends no CSP or X-Frame-Options on connector pages', () => {
    const security = config(policies.connectors).SecurityHeadersConfig;
    expect(security.ContentSecurityPolicy).toBeUndefined();
    expect(security.FrameOptions).toBeUndefined();
  });

  it('locks images down and leaves CORP off them', () => {
    const security = config(policies.images).SecurityHeadersConfig;
    expect(security.ContentSecurityPolicy?.ContentSecurityPolicy).toBe(IMAGE_CSP);
    expect(IMAGE_CSP).toBe(
      "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; frame-src 'none'; object-src 'none'",
    );
    expect(security.FrameOptions).toEqual({ FrameOption: 'SAMEORIGIN', Override: true });
    expect(IMAGE_PATH_PATTERNS).toEqual(['/images/*', '/favicon.ico', '/icons/*']);
    expect(custom(policies.images)).not.toHaveProperty('Cross-Origin-Resource-Policy');
  });
});
