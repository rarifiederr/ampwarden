// The pinned web vault release (ADR 5, docs/web-vault.md). `web-vault.sha256` at the repository
// root holds one line in `sha256sum` format, copied from the release's `sha256sums.txt`:
//
//   <sha256>  bw_web_v<version>.tar.gz
//
// Upgrading the web vault means replacing that line (and, per #21, raising the `/api/config`
// version in the same PR when the new release needs it).

/** Where the pin lives, relative to the repository root. */
export const PIN_FILE = 'web-vault.sha256';

/** Vaultwarden's prebuilt web vault releases (GPL-3.0, shipped unmodified). */
export const RELEASES_URL = 'https://github.com/dani-garcia/bw_web_builds/releases/download';

export interface WebVaultPin {
  /** Lowercase hex SHA-256 of the release tarball. */
  sha256: string;
  /** The tarball's file name, for example `bw_web_v2025.12.1+build.3.tar.gz`. */
  fileName: string;
  /** The release tag, for example `v2025.12.1+build.3`. */
  tag: string;
  /** The tarball's download URL. */
  url: string;
}

// The tag is a version with an optional `+build.N` suffix, as bw_web_builds names its releases.
// Keeping the character set this narrow keeps the URL and the cache path free of surprises.
const PIN_LINE = /^([0-9a-f]{64}) [ *](bw_web_(v\d+\.\d+\.\d+(?:\+build\.\d+)?)\.tar\.gz)$/;

export class InvalidPinError extends Error {
  override name = 'InvalidPinError';
}

/** Parses the contents of `web-vault.sha256`: exactly one non-empty line. */
export function parsePin(text: string): WebVaultPin {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  if (lines.length !== 1) {
    throw new InvalidPinError(`${PIN_FILE} must hold exactly one line, found ${lines.length}`);
  }
  const match = PIN_LINE.exec(lines[0]!.replace(/\r$/, ''));
  if (!match) {
    throw new InvalidPinError(
      `${PIN_FILE} must look like "<sha256>  bw_web_v<version>.tar.gz", as in the release's sha256sums.txt`,
    );
  }
  const [, sha256, fileName, tag] = match as unknown as [string, string, string, string];
  return {
    sha256,
    fileName,
    tag,
    url: `${RELEASES_URL}/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`,
  };
}
