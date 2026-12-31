// Contract suite (#10): the scripted requests in contract/steps.ts run against a
// reference server (Vaultwarden) and the target, and each step's status code and
// JSON shape must match. Values are never compared or printed.
import { appendFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compareStep, summaryMarkdown } from './contract/compare';
import { STEPS, type StepResult, runScript } from './contract/steps';
import { reference, target } from './lib/fixtures';

describe('contract: target against reference', () => {
  let referenceResults: StepResult[];
  let targetResults: StepResult[];
  const rows: { step: string; problems: string[] }[] = [];

  beforeAll(async () => {
    [referenceResults, targetResults] = await Promise.all([
      runScript(reference()),
      runScript(target()),
    ]);
  });

  afterAll(async () => {
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary && rows.length > 0) {
      await appendFile(summary, summaryMarkdown(reference(), target(), rows));
    }
  });

  it.each(STEPS.map((step, index) => ({ name: step.name, step, index })))(
    '$name',
    ({ step, index }) => {
      const problems = compareStep(referenceResults[index]!, targetResults[index]!, step.ignore);
      rows.push({ step: step.name, problems });
      expect(problems).toEqual([]);
    },
  );
});
