import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ENCRYPTION_EXEMPTIONS } from '../amplify/custom/encryption';

// #78: wherever someone choosing AMPWARDEN_ENCRYPTION_KEYS reads about it, they get the same
// cost versus security explanation. docs/encryption.md holds the canonical copy; every other
// Markdown file that names the setting must carry it word for word.
const START = '<!-- encryption-keys-tradeoff:start -->';
const END = '<!-- encryption-keys-tradeoff:end -->';

function block(text: string): string | undefined {
  const start = text.indexOf(START);
  const end = text.indexOf(END);
  return start === -1 || end < start ? undefined : text.slice(start, end + END.length);
}

const markdownFiles = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', '*.md'],
  {
    encoding: 'utf8',
  },
)
  .split('\n')
  .filter(Boolean);
const canonical = block(readFileSync('docs/encryption.md', 'utf8'));

describe('AMPWARDEN_ENCRYPTION_KEYS documentation', () => {
  it('explains cost, what the default adds, what stays the same, and when to choose', () => {
    expect(canonical).toBeDefined();
    const text = canonical!.replaceAll(/\s+/g, ' ');
    for (const phrase of [
      "AWS sets the key policy; you can't restrict, disable or delete the key",
      'Not possible',
      "What doesn't change",
      "account and organization metadata (email addresses, names, KDF settings, organization names, device details, two-step login secrets) isn't end-to-end encrypted",
      'about $2 to $6 a month',
      'about $1 to $3 a month each',
      '$0.03 per 10,000 requests after 20,000 free a month',
      'No monthly key fee',
      'key policies',
      'CloudTrail records every use of the key',
      'Disabling the key, or scheduling its deletion',
      'rotation',
      'vault item contents are end-to-end encrypted by the Bitwarden clients either way',
      'The token signing key costs the same under both choices',
      'Choose before the first deploy',
    ]) {
      expect(text).toContain(phrase);
    }
  });

  it('carries the same explanation everywhere the setting is named', () => {
    const naming = markdownFiles.filter((file) =>
      readFileSync(file, 'utf8').includes('AMPWARDEN_ENCRYPTION_KEYS'),
    );
    expect(naming).toEqual(
      expect.arrayContaining([
        'README.md',
        'docs/encryption.md',
        'docs/adr/0004-encryption-at-rest.md',
      ]),
    );
    for (const file of naming) {
      expect({ file, block: block(readFileSync(file, 'utf8')) }).toEqual({
        file,
        block: canonical,
      });
    }
  });

  it('lists every exemption the guard accepts in ADR 4', () => {
    const adr = readFileSync('docs/adr/0004-encryption-at-rest.md', 'utf8');
    for (const reason of Object.keys(ENCRYPTION_EXEMPTIONS)) {
      expect(adr).toContain(`\`${reason}\``);
    }
  });
});
