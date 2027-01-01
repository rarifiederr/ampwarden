import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Guards the CI and deploy configuration (#6) against silent weakening:
// these files only run on GitHub and Amplify Hosting, so nothing else tests them.

// `yaml` parses YAML 1.2, so the workflow's `on:` key stays a string (YAML 1.1 reads it as true).
const readYaml = (path: string) => parse(readFileSync(path, 'utf8')) as Record<string, any>;

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };

describe('GitHub Actions CI workflow', () => {
  const workflow = readYaml('.github/workflows/ci.yml');
  const jobs = Object.values(workflow.jobs as Record<string, { steps: Step[] }>);
  const steps = jobs.flatMap((job) => job.steps);
  const runs = steps.flatMap((step) => (step.run ? [step.run.trim()] : []));

  it('runs on every pull request and on pushes to main and dev', () => {
    expect(workflow.on).toHaveProperty('pull_request');
    expect(workflow.on.pull_request?.branches).toBeUndefined();
    expect(workflow.on.push.branches).toEqual(expect.arrayContaining(['main', 'dev']));
  });

  it('cancels superseded pull request runs but never pushes to main or dev', () => {
    expect(workflow.concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
  });

  it('never runs untrusted PR code with a privileged trigger or token', () => {
    expect(workflow.on).not.toHaveProperty('pull_request_target');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['persist-credentials']).toBe(false);
  });

  it('stays a single lean job with the npm cache', () => {
    expect(jobs).toHaveLength(1);
    const setupNode = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
    expect(setupNode?.with).toMatchObject({ 'node-version-file': '.nvmrc', cache: 'npm' });
  });

  it('installs from the lockfile and runs the full check and a runtime audit', () => {
    expect(runs).toEqual(
      expect.arrayContaining([
        'npm ci',
        'npm run check',
        'npm audit --omit=dev --audit-level=high',
      ]),
    );
    expect(runs.indexOf('npm ci')).toBeLessThan(runs.indexOf('npm run check'));
    expect(steps.some((step) => 'continue-on-error' in step)).toBe(false);
  });

  it('checks lint, types, formatting and tests through npm run check', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    const check = pkg.scripts.check?.split('&&').map((part) => part.trim());
    expect(check).toEqual(
      expect.arrayContaining([
        'npm run lint',
        'npm run typecheck',
        'npm run format:check',
        'npm test',
      ]),
    );
  });
});

describe('Amplify Hosting build spec', () => {
  const spec = readYaml('amplify.yml');
  const backend = [
    ...(spec.backend.phases.preBuild?.commands ?? []),
    ...spec.backend.phases.build.commands,
  ] as string[];

  it('installs the Node version from .nvmrc before installing dependencies', () => {
    const libatomic = backend.indexOf('sudo dnf install -y libatomic');
    const nvm = backend.indexOf('nvm install --skip-default-packages');
    const install = backend.findIndex((cmd) => cmd.startsWith('npm ci'));
    expect(libatomic).toBeGreaterThanOrEqual(0);
    expect(libatomic).toBeLessThan(nvm);
    expect(nvm).toBeLessThan(install);
  });

  it('deploys the backend of the branch being built', () => {
    expect(backend).toContain(
      'npx --no ampx pipeline-deploy --branch "$AWS_BRANCH" --app-id "$AWS_APP_ID"',
    );
  });

  it('fetches and checks the pinned web vault before the backend deploys', () => {
    const fetch = backend.indexOf('npm run web-vault:fetch');
    const install = backend.findIndex((cmd) => cmd.startsWith('npm ci'));
    const deploy = backend.findIndex((cmd) => cmd.includes('ampx pipeline-deploy'));
    expect(fetch).toBeGreaterThan(install);
    expect(fetch).toBeLessThan(deploy);
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    // Plain node (built-in type stripping): no tsx or esbuild runs with the service role.
    expect(pkg.scripts['web-vault:fetch']).toBe('node scripts/fetch-web-vault.ts');
  });

  it('publishes a frontend artifact so the Amplify build can complete', () => {
    expect(spec.frontend.artifacts.baseDirectory).toBe('dist');
    expect(spec.frontend.phases.build.commands.join('\n')).toContain('dist/index.html');
  });
});

describe('Dependabot', () => {
  const config = readYaml('.github/dependabot.yml');

  it('updates npm packages and GitHub Actions', () => {
    const ecosystems = (config.updates as { 'package-ecosystem': string }[]).map(
      (update) => update['package-ecosystem'],
    );
    expect(ecosystems).toEqual(expect.arrayContaining(['npm', 'github-actions']));
  });

  it('sends version updates to dev, so they reach staging first', () => {
    for (const update of config.updates as { 'target-branch'?: string }[]) {
      expect(update['target-branch']).toBe('dev');
    }
  });

  it('waits at least a week before proposing a new release', () => {
    for (const update of config.updates as { cooldown?: { 'default-days'?: number } }[]) {
      expect(update.cooldown?.['default-days']).toBeGreaterThanOrEqual(7);
    }
  });
});
