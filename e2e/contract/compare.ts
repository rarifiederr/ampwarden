// Compares one step's results from the reference and target servers (#10).
import { compareShapes, formatDifference, shapeOf } from '../lib/shape';
import type { StepResult } from './steps';

const isJson = (contentType: string) => /json/i.test(contentType);

export interface StepComparison {
  /** Differences a client could trip over: the step fails. */
  problems: string[];
  /**
   * Keys only the target sends. Clients ignore keys they don't know, so these
   * are reported but don't fail the step.
   */
  warnings: string[];
}

const fail = (problem: string): StepComparison => ({ problems: [problem], warnings: [] });

/**
 * Compares the target's response to a step with the reference's: status code,
 * whether there is a JSON body, and the JSON shape.
 */
export function compareStep(
  reference: StepResult,
  target: StepResult,
  ignore: readonly string[] = [],
): StepComparison {
  if (reference.skipped !== undefined) {
    return fail(`the reference server could not run this step: ${reference.skipped}`);
  }
  if (target.skipped !== undefined) return fail(`skipped on the target: ${target.skipped}`);

  const ref = reference.result;
  const tgt = target.result;
  const problems: string[] = [];
  const warnings: string[] = [];
  if (ref.status !== tgt.status) {
    problems.push(`status ${tgt.status}, reference ${ref.status}`);
  }
  // Clients read only the status of an error without a JSON body (Vaultwarden's
  // 401 is text/html), so a JSON error body there is fine.
  const plainError = ref.status >= 400 && ref.json === undefined;
  if (!plainError && isJson(ref.contentType) !== isJson(tgt.contentType)) {
    problems.push(
      `content type ${tgt.contentType || 'none'}, reference ${ref.contentType || 'none'}`,
    );
  } else if (!plainError && (ref.json === undefined) !== (tgt.json === undefined)) {
    problems.push(
      ref.json === undefined
        ? 'a JSON body where the reference sent none'
        : 'no JSON body (empty or unparseable) where the reference sent one',
    );
  }
  // Compare shapes only when both answered alike: two different errors are one problem, not a list.
  if (problems.length === 0 && ref.json !== undefined && tgt.json !== undefined) {
    for (const difference of compareShapes(shapeOf(ref.json), shapeOf(tgt.json), ignore)) {
      (difference.kind === 'extra' ? warnings : problems).push(formatDifference(difference));
    }
  }
  return { problems, warnings };
}

const escapeCell = (text: string) => text.replaceAll('|', String.raw`\|`).replaceAll('\n', ' ');

/** A Markdown table of every step's outcome, for the CI job summary. */
export function summaryMarkdown(
  referenceUrl: string,
  targetUrl: string,
  rows: ({ step: string } & StepComparison)[],
): string {
  const failed = rows.filter((row) => row.problems.length > 0).length;
  return [
    '## Contract suite',
    '',
    `Target \`${escapeCell(targetUrl)}\` against reference \`${escapeCell(referenceUrl)}\`: ` +
      `${rows.length - failed} of ${rows.length} steps match.`,
    '',
    '| Step | Result |',
    '| --- | --- |',
    ...rows.map(
      (row) =>
        `| ${escapeCell(row.step)} | ${[
          ...(row.problems.length === 0 ? ['matches'] : row.problems),
          ...row.warnings.map((warning) => `warning: ${warning}`),
        ]
          .map(escapeCell)
          .join('<br>')} |`,
    ),
    '',
  ].join('\n');
}
