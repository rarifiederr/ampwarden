// Synthesizes the Amplify backend to a CloudFormation assembly without AWS credentials.
// Usage: node scripts/synth.mjs [outdir]   (default: cdk.out)
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const outdir = resolve(process.argv[2] ?? 'cdk.out');
rmSync(outdir, { recursive: true, force: true });

const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const result = spawnSync(process.execPath, [tsxCli, 'amplify/backend.ts'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    CDK_OUTDIR: outdir,
    CDK_CONTEXT_JSON: JSON.stringify({
      'amplify-backend-namespace': 'ampwarden',
      'amplify-backend-name': 'local',
      'amplify-backend-type': 'sandbox',
    }),
  },
});
process.exit(result.status ?? 1);
