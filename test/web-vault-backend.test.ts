import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CACHE_CONTROL,
  defineWebVault,
  defineWebVaultHeaders,
  HEADER_PATH_PATTERNS,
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
    expect(resolveWebVaultSource({ root, required: true, overrideDir: dir })).toEqual({
      dir,
      pinned: false,
    });
    const empty = track(mkdtempSync(join(tmpdir(), 'ampwarden-empty-')));
    expect(() => resolveWebVaultSource({ root, required: true, overrideDir: empty })).toThrow(
      /index\.html/,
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

const OTHER = ['app-id.json', 'images/logo.svg', 'index.html', 'locales/en/messages.json'];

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

  it('caches hashed assets for a year and leaves out every other file', () => {
    const hashed = synth().byName('WebVaultHashed');
    expect(hashed.Properties.SystemMetadata).toEqual({ 'cache-control': CACHE_CONTROL.hashed });
    expect(hashed.Properties.Include).toBeUndefined();
    expect(hashed.Properties.Exclude?.toSorted()).toEqual(
      [...OTHER, 'fedcba98765432100123.module.wasm'].toSorted(),
    );
  });

  it('serves hashed .wasm files as application/wasm', () => {
    const wasm = synth().byName('WebVaultWasm');
    expect(wasm.Properties.SystemMetadata).toEqual({
      'cache-control': CACHE_CONTROL.hashed,
      'content-type': 'application/wasm',
    });
    expect(wasm.Properties.Exclude).toEqual(['*']);
    expect(wasm.Properties.Include).toEqual(['fedcba98765432100123.module.wasm']);
  });

  it('uploads index.html and the other unhashed files last, with no-cache, and adds the css', () => {
    const { byName } = synth();
    const other = byName('WebVaultOther');
    expect(other.Properties.SystemMetadata).toEqual({ 'cache-control': 'no-cache' });
    expect(other.Properties.Exclude).toEqual(['*']);
    expect(other.Properties.Include?.toSorted()).toEqual(
      [...OTHER, VAULTWARDEN_CSS_PATH].toSorted(),
    );
    expect(other.Properties.SourceObjectKeys).toHaveLength(2);
    expect(other.DependsOn).toEqual(
      expect.arrayContaining([byName('WebVaultHashed').id, byName('WebVaultWasm').id]),
    );
  });

  it('never prunes, so a loaded older release can still fetch its chunks', () => {
    const { deployments } = synth();
    expect(Object.keys(deployments)).toHaveLength(3);
    for (const deployment of Object.values(deployments)) {
      expect(deployment.Properties.Prune).toBe(false);
    }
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
    for (const selector of ['.vw-sso-login', '.providers-2fa-1', "bit-nav-item[route='sends']"]) {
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
    expect(WEB_VAULT_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(WEB_VAULT_CSP).toContain("default-src 'none'");
    expect(WEB_VAULT_CSP).toContain('chrome-extension://nngceckbapebfimnlniiiahkandclblb');
    expect(WEB_VAULT_CSP).not.toMatch(/duo|'unsafe-eval'|\{/i);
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
      expect(custom(policy)['Permissions-Policy']).toMatch(/^accelerometer=\(\), .*camera=\(\)/);
      expect(custom(policy)['X-Robots-Tag']).toBe('noindex, nofollow');
    }
  });

  it('sends no CSP or X-Frame-Options on connector pages', () => {
    const security = config(policies.connectors).SecurityHeadersConfig;
    expect(security.ContentSecurityPolicy).toBeUndefined();
    expect(security.FrameOptions).toBeUndefined();
    expect(HEADER_PATH_PATTERNS.connectors).toEqual(['/*connector.html']);
  });

  it('locks images down and leaves CORP off them', () => {
    const security = config(policies.images).SecurityHeadersConfig;
    expect(security.ContentSecurityPolicy?.ContentSecurityPolicy).toBe(IMAGE_CSP);
    expect(IMAGE_CSP).toContain("script-src 'none'");
    expect(custom(policies.images)).not.toHaveProperty('Cross-Origin-Resource-Policy');
  });
});
