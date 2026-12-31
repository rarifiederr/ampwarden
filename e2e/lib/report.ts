// Measurements the suites record (#10): shown in the terminal, attached to the
// test as an annotation, and added to the GitHub Actions job summary in CI.
import { appendFile } from 'node:fs/promises';

export async function report(
  annotate: (message: string) => Promise<unknown>,
  message: string,
): Promise<void> {
  process.stdout.write(`  ${message}\n`);
  await annotate(message);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) await appendFile(summary, `- ${message}\n`);
}
