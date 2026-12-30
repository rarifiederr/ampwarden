// Fetches the web vault release pinned in web-vault.sha256, checks its SHA-256 and unpacks it
// into build/web-vault, where the backend deploys it from. See docs/web-vault.md.
//
// Usage:
//   npm run web-vault:fetch                         download (or reuse build/cache)
//   npm run web-vault:fetch -- --from <tarball>     use a tarball you downloaded yourself
//
// The Amplify build runs this before `ampx pipeline-deploy`, with plain `node` (Node's built-in
// type stripping), so no third-party code runs with its credentials. Imports here and in
// src/web-vault/ use `.ts` paths for that. A sandbox deploys the web vault only if you've run it.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { prepareWebVault } from '../src/web-vault/fetch.ts';
import { PIN_FILE } from '../src/web-vault/pin.ts';

const args = process.argv.slice(2);
let from: string | undefined;
if (args.length === 2 && args[0] === '--from' && args[1]) {
  from = resolve(args[1]);
} else if (args.length > 0) {
  process.stderr.write('usage: node scripts/fetch-web-vault.ts [--from <tarball>]\n');
  process.exit(2);
}

try {
  await prepareWebVault({
    pinText: readFileSync(PIN_FILE, 'utf8'),
    buildDir: resolve('build'),
    from,
    log: (line) => process.stdout.write(`${line}\n`),
  });
} catch (error) {
  process.stderr.write(`${(error as Error).name}: ${(error as Error).message}\n`);
  process.exit(1);
}
