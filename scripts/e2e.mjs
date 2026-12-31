// Runs the compatibility harness (#10, docs/testing.md) against a server.
//
//   npm run test:e2e -- --target <url> [--skip-large] [vitest options]
//   npm run test:contract -- --reference <url> --target <url> [vitest options]
//   node scripts/e2e.mjs --suite all --reference <url> --target <url>
//
// --target and --reference fall back to AMPWARDEN_E2E_TARGET and
// AMPWARDEN_E2E_REFERENCE. Other arguments go to Vitest (for example -t <name>).
// Naming suite files (e2e/<name>.e2e.ts) runs only those instead of the suite.
//
// The bw CLI only talks to HTTPS servers; for a self-signed local server, point
// NODE_EXTRA_CA_CERTS at its certificate.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SUITES = {
  e2e: ['e2e/cli.e2e.ts', 'e2e/large-vault.e2e.ts'],
  contract: ['e2e/contract.e2e.ts'],
};
SUITES.all = [...SUITES.e2e, ...SUITES.contract];

const fail = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(2);
};

// Our options take a value (--target x or --target=x) except --skip-large.
// Everything else is passed to Vitest untouched, in order.
const options = { suite: 'e2e', 'skip-large': false };
const passthrough = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  const [flag, inline] = arg.split(/=(.*)/s);
  if (flag === '--skip-large') {
    options['skip-large'] = true;
  } else if (['--target', '--reference', '--suite'].includes(flag)) {
    const value = inline ?? args[++i];
    if (value === undefined) fail(`${flag} needs a value`);
    options[flag.slice(2)] = value;
  } else {
    passthrough.push(arg);
  }
}

if (!Object.hasOwn(SUITES, options.suite)) {
  fail(`unknown suite "${options.suite}"; use one of: ${Object.keys(SUITES).join(', ')}`);
}
const named = passthrough.filter((arg) => arg.endsWith('.e2e.ts'));
const files = named.length > 0 ? [] : SUITES[options.suite];
const runs = named.length > 0 ? named : files;
const needsBw = runs.some((file) => !file.endsWith('contract.e2e.ts'));
const needsReference = runs.some((file) => file.endsWith('contract.e2e.ts'));

const checkUrl = (name, value) => {
  if (!value) return undefined;
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(`--${name} must be a URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(`--${name} must be http(s)`);
  // The URL is printed in logs and CI summaries, so it must not carry credentials.
  if (url.username || url.password) fail(`--${name} must not contain a user name or password`);
  return value;
};

const target = checkUrl('target', options.target ?? process.env.AMPWARDEN_E2E_TARGET);
const reference = checkUrl('reference', options.reference ?? process.env.AMPWARDEN_E2E_REFERENCE);
if (!target) {
  fail('--target <url> is required: the server under test, for example https://localhost:8443');
}
if (needsReference && !reference) {
  fail('--reference <url> is required for the contract suite: a Vaultwarden server');
}
// The release builds of the bw CLI refuse plain HTTP servers, localhost included.
if (needsBw && new URL(target).protocol !== 'https:') {
  fail(
    'The bw CLI only connects to HTTPS servers: give an https:// --target (see docs/testing.md)',
  );
}
if (
  needsBw &&
  !process.env.AMPWARDEN_E2E_BW &&
  !existsSync(join(root, 'e2e/node_modules/.bin/bw'))
) {
  fail('The Bitwarden CLI is not installed. Run `npm ci --prefix e2e --ignore-scripts` first.');
}

// vitest.mjs is the package's bin; its exports map doesn't expose it, so find it beside package.json.
const vitest = join(
  dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
  'vitest.mjs',
);
const result = spawnSync(
  process.execPath,
  [vitest, 'run', '--config', 'vitest.e2e.config.ts', ...files, ...passthrough],
  {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      AMPWARDEN_E2E_TARGET: target,
      ...(reference ? { AMPWARDEN_E2E_REFERENCE: reference } : {}),
      ...(options['skip-large'] ? { AMPWARDEN_E2E_SKIP_LARGE: '1' } : {}),
    },
  },
);
process.exit(result.status ?? 1);
