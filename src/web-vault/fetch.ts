// Fetches the pinned web vault release, checks it against the pin and unpacks it for the
// backend to deploy (ADR 5, docs/web-vault.md). Runs in the Amplify build before the backend
// deploys, so it uses only Node built-ins and runs no third-party code.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type WebVaultPin, parsePin } from './pin';
import { extractTarball } from './tar';

/** The folder the tarball unpacks to, and the path prefix of every entry in it. */
export const ARCHIVE_ROOT = 'web-vault';

/** Larger than any web vault release so far (about 26 MB); a cap on what a download may send. */
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export interface BuildPaths {
  /** The unpacked web vault, deployed by `amplify/custom/web-vault.ts`. */
  dir: string;
  /** A copy of the pin the folder was unpacked from, written last. */
  marker: string;
  /** Verified tarballs, kept so a rerun doesn't download again. */
  cache: string;
}

export const buildPaths = (buildDir: string): BuildPaths => ({
  dir: join(buildDir, 'web-vault'),
  marker: join(buildDir, 'web-vault.sha256'),
  cache: join(buildDir, 'cache'),
});

export class ChecksumMismatchError extends Error {
  override name = 'ChecksumMismatchError';
}

export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export type Download = (url: string) => Promise<Buffer>;

/** Downloads over HTTPS (following redirects), refusing anything larger than the cap. */
export const download: Download = async (url) => {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300_000) });
  if (!response.url.startsWith('https://')) {
    throw new Error(`refusing a non-HTTPS download: ${response.url}`);
  }
  if (!response.ok || !response.body) {
    throw new Error(`download failed: HTTP ${response.status} for ${url}`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > MAX_DOWNLOAD_BYTES)
      throw new Error(`download larger than ${MAX_DOWNLOAD_BYTES} bytes`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

/** True when `paths.dir` already holds the release `pinText` names. */
export function isCurrent(paths: BuildPaths, pinText: string): boolean {
  return (
    existsSync(join(paths.dir, 'index.html')) &&
    existsSync(paths.marker) &&
    readFileSync(paths.marker, 'utf8') === pinText
  );
}

export interface PrepareOptions {
  /** Contents of `web-vault.sha256`. */
  pinText: string;
  /** Where to put the unpacked web vault, its marker and the download cache. */
  buildDir: string;
  /** A tarball already on disk to use instead of downloading (still checked against the pin). */
  from?: string;
  download?: Download;
  log?: (line: string) => void;
}

export type PrepareResult = 'current' | 'unpacked';

function verified(tarball: Buffer, pin: WebVaultPin, what: string): Buffer {
  const actual = sha256(tarball);
  if (actual !== pin.sha256) {
    throw new ChecksumMismatchError(
      `${what} has SHA-256 ${actual}, but web-vault.sha256 pins ${pin.sha256}`,
    );
  }
  return tarball;
}

/** Makes `buildDir/web-vault` hold exactly the pinned release. */
export async function prepareWebVault(options: PrepareOptions): Promise<PrepareResult> {
  const { pinText, buildDir, from, log = () => {} } = options;
  const pin = parsePin(pinText);
  const paths = buildPaths(buildDir);
  if (!from && isCurrent(paths, pinText)) {
    log(`web vault ${pin.tag} is already unpacked in ${paths.dir}`);
    return 'current';
  }

  const cached = join(paths.cache, pin.fileName);
  let tarball: Buffer;
  if (from) {
    tarball = verified(readFileSync(from), pin, from);
  } else if (existsSync(cached) && sha256(readFileSync(cached)) === pin.sha256) {
    log(`using the cached ${pin.fileName}`);
    tarball = readFileSync(cached);
  } else {
    log(`downloading ${pin.url}`);
    tarball = verified(await (options.download ?? download)(pin.url), pin, pin.url);
    mkdirSync(paths.cache, { recursive: true });
    writeFileSync(cached, tarball);
  }

  // Unpack beside the target and swap it in, so a failure never leaves a half-written folder
  // that a later synth would deploy. The marker goes last and only after a full unpack.
  rmSync(paths.marker, { force: true });
  const staging = `${paths.dir}.partial`;
  rmSync(staging, { recursive: true, force: true });
  try {
    extractTarball(tarball, ARCHIVE_ROOT, staging);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  rmSync(paths.dir, { recursive: true, force: true });
  renameSync(staging, paths.dir);
  writeFileSync(paths.marker, pinText);
  log(`unpacked web vault ${pin.tag} into ${paths.dir}`);
  return 'unpacked';
}
