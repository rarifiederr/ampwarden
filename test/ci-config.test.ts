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

describe('Compatibility workflow (#10)', () => {
  const workflow = readYaml('.github/workflows/compat.yml');
  const job = workflow.jobs.compat as {
    steps: (Step & { env?: Record<string, string> })[];
    env: Record<string, string>;
  };
  const text = readFileSync('.github/workflows/compat.yml', 'utf8');

  it('runs only on demand and on pull requests, never with a privileged trigger', () => {
    expect(Object.keys(workflow.on).toSorted()).toEqual(['pull_request', 'workflow_dispatch']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['persist-credentials']).toBe(false);
  });

  it('holds no secrets and never interpolates inputs into a script', () => {
    expect(text).not.toMatch(/secrets\./);
    for (const step of job.steps) {
      expect(step.run ?? '').not.toMatch(/\$\{\{/);
    }
  });

  it('pins the actions to commits and the reference server to a version', () => {
    for (const step of job.steps.filter((s) => s.uses)) {
      expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
    expect(job.env.VAULTWARDEN_IMAGE).toMatch(/^vaultwarden\/server:\d+\.\d+\.\d+$/);
  });

  it('trusts the throwaway certificate only in the step that runs the suites', () => {
    expect(text).not.toMatch(/GITHUB_ENV/);
    const trusting = job.steps.filter((step) => step.env?.NODE_EXTRA_CA_CERTS);
    expect(trusting.map((step) => step.run)).toEqual(['node scripts/e2e.mjs --suite "$SUITE"']);
  });

  it('installs both packages from their lockfiles without install scripts', () => {
    const runs = job.steps.flatMap((step) => (step.run ? step.run.split('\n') : []));
    expect(runs).toContain('npm ci --prefix e2e --ignore-scripts');
    // The harness needs no install scripts from the root packages either.
    expect(runs).toContain('npm ci --ignore-scripts');
    expect(runs.filter((run) => run.trim().startsWith('npm ci'))).toHaveLength(2);
  });
});

describe('Compatibility harness packaging (#10)', () => {
  const root = JSON.parse(readFileSync('package.json', 'utf8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const e2e = JSON.parse(readFileSync('e2e/package.json', 'utf8')) as {
    devDependencies: Record<string, string>;
  };

  it('keeps the bw CLI out of the root package, which the Amplify build installs', () => {
    expect({ ...root.dependencies, ...root.devDependencies }).not.toHaveProperty('@bitwarden/cli');
    expect(readFileSync('amplify.yml', 'utf8')).not.toMatch(/e2e/);
  });

  it('pins an exact bw CLI version, updated by Dependabot', () => {
    expect(e2e.devDependencies['@bitwarden/cli']).toMatch(/^\d+\.\d+\.\d+$/);
    const config = readYaml('.github/dependabot.yml');
    const directories = (config.updates as { 'package-ecosystem': string; directory: string }[])
      .filter((update) => update['package-ecosystem'] === 'npm')
      .map((update) => update.directory);
    expect(directories).toContain('/e2e');
  });
});
