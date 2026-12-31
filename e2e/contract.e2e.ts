// Contract suite (#10): the scripted requests in contract/steps.ts run against a
// reference server (Vaultwarden) and the target, and each step's status code and
// JSON shape must match. Values are never compared or printed.
import { appendFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type StepComparison, compareStep, summaryMarkdown } from './contract/compare';
import { STEPS, type StepResult, runScript } from './contract/steps';
import { reference, target } from './lib/fixtures';

describe('contract: target against reference', () => {
  let referenceResults: StepResult[];
  let targetResults: StepResult[];
  const rows: ({ step: string } & StepComparison)[] = [];

  beforeAll(async () => {
    // allSettled: if one server's script throws, the other still finishes and cleans up.
    const [ref, tgt] = await Promise.allSettled([runScript(reference()), runScript(target())]);
    if (ref.status === 'rejected') throw ref.reason;
    if (tgt.status === 'rejected') throw tgt.reason;
    referenceResults = ref.value;
    targetResults = tgt.value;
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
      const comparison = compareStep(referenceResults[index]!, targetResults[index]!, step.ignore);
      rows.push({ step: step.name, ...comparison });
      expect(comparison.problems).toEqual([]);
    },
  );
});
