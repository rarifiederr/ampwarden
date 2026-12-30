// Synthesizes the Amplify backend to a CloudFormation assembly without AWS credentials.
// Usage: node scripts/synth.mjs [outdir] [sandbox|branch]   (defaults: cdk.out, sandbox)
// `branch` synthesizes a branch deployment like Amplify Hosting's, for a branch named `dev`.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const outdir = resolve(process.argv[2] ?? 'cdk.out');
const type = process.argv[3] ?? 'sandbox';
if (type !== 'sandbox' && type !== 'branch') {
  process.stderr.write(`unknown deployment type: ${type}\n`);
  process.exit(2);
}
rmSync(outdir, { recursive: true, force: true });

const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const result = spawnSync(process.execPath, [tsxCli, 'amplify/backend.ts'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    CDK_OUTDIR: outdir,
    CDK_CONTEXT_JSON: JSON.stringify({
      'amplify-backend-namespace': 'ampwarden',
      'amplify-backend-name': type === 'branch' ? 'dev' : 'local',
      'amplify-backend-type': type,
    }),
  },
});
process.exit(result.status ?? 1);
