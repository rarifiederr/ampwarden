// Compares one step's results from the reference and target servers (#10).
import { compareShapes, formatDifference, shapeOf } from '../lib/shape';
import type { StepResult } from './steps';

const isJson = (contentType: string) => /json/i.test(contentType);

/**
 * Lists how the target's response to a step differs from the reference's:
 * status code, whether the body is JSON, and the JSON shape. Empty means the
 * step matches.
 */
export function compareStep(
  reference: StepResult,
  target: StepResult,
  ignore: readonly string[] = [],
): string[] {
  if (reference.skipped !== undefined) {
    return [`the reference server could not run this step: ${reference.skipped}`];
  }
  if (target.skipped !== undefined) return [`skipped on the target: ${target.skipped}`];

  const ref = reference.result;
  const tgt = target.result;
  const problems: string[] = [];
  if (ref.status !== tgt.status) {
    problems.push(`status ${tgt.status}, reference ${ref.status}`);
  }
  if (isJson(ref.contentType) !== isJson(tgt.contentType)) {
    problems.push(
      `content type ${tgt.contentType || 'none'}, reference ${ref.contentType || 'none'}`,
    );
  }
  // Compare shapes only when both answered alike: two different errors are one problem, not a list.
  if (problems.length === 0 && ref.json !== undefined && tgt.json !== undefined) {
    problems.push(
      ...compareShapes(shapeOf(ref.json), shapeOf(tgt.json), ignore).map(formatDifference),
    );
  }
  return problems;
}

const escapeCell = (text: string) => text.replaceAll('|', String.raw`\|`).replaceAll('\n', ' ');

/** A Markdown table of every step's outcome, for the CI job summary. */
export function summaryMarkdown(
  referenceUrl: string,
  targetUrl: string,
  rows: { step: string; problems: string[] }[],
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
        `| ${escapeCell(row.step)} | ${
          row.problems.length === 0 ? 'matches' : row.problems.map(escapeCell).join('<br>')
        } |`,
    ),
    '',
  ].join('\n');
}
