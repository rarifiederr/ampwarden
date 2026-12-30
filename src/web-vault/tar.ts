// A minimal, strict reader for the web vault tarball: POSIX ustar, regular files and directories
// only, every entry under one top-level folder. It refuses anything else (links, devices, pax or
// GNU extension headers, absolute paths, `..`), so a tarball can't write outside the
// destination even if its checksum pin were wrong. It runs in the Amplify build, which has the
// service role's credentials, so it uses only Node built-ins (see fetch.ts).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const BLOCK = 512;

/** Limits well above the web vault's size (about 100 MB and 400 entries unpacked). */
export const LIMITS = { unpackedBytes: 512 * 1024 * 1024, entries: 5_000 };

export type Limits = typeof LIMITS;

export class InvalidTarballError extends Error {
  override name = 'InvalidTarballError';
}

export interface TarEntry {
  /** Path inside the top-level folder, with `/` separators. Empty for the folder itself. */
  path: string;
  type: 'file' | 'directory';
  /** File contents; empty for directories. */
  data: Buffer;
}

const text = (block: Buffer, start: number, length: number) => {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? length : end).toString('utf8');
};

const octal = (block: Buffer, start: number, length: number, what: string) => {
  const value = text(block, start, length).trim();
  if (!/^[0-7]+$/.test(value)) throw new InvalidTarballError(`bad ${what} field`);
  return Number.parseInt(value, 8);
};

const checksumOk = (header: Buffer) => {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) {
    // The checksum field itself counts as spaces.
    sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  return sum === octal(header, 148, 8, 'checksum');
};

const SAFE_SEGMENT = /^[\w@+\-.]+$/;

/**
 * Turns an entry name into a path inside `root`, or throws. Only plain segments of letters,
 * digits and `_ - . @ +` are allowed, which covers every file in the web vault.
 */
function relativePath(name: string, root: string): string {
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (trimmed === root) return '';
  if (!trimmed.startsWith(`${root}/`)) {
    throw new InvalidTarballError(`entry outside ${root}/: ${JSON.stringify(name)}`);
  }
  const path = trimmed.slice(root.length + 1);
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '..' || !SAFE_SEGMENT.test(segment)) {
      throw new InvalidTarballError(`unsafe entry name: ${JSON.stringify(name)}`);
    }
  }
  return path;
}

/** Reads every entry of an uncompressed ustar archive whose entries all sit under `root/`. */
export function readTar(archive: Buffer, root: string, limits: Limits = LIMITS): TarEntry[] {
  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let unpacked = 0;
  let offset = 0;
  for (;;) {
    if (offset + BLOCK > archive.length) {
      throw new InvalidTarballError('truncated archive: no end-of-archive marker');
    }
    const header = archive.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    if (!checksumOk(header)) throw new InvalidTarballError(`bad header checksum at ${offset}`);
    // POSIX ustar ("ustar\0" "00"), or GNU tar's older layout ("ustar " " \0"), which the web
    // vault release uses. GNU headers have no name prefix field (those bytes hold other data),
    // and GNU long names come as separate `L` entries, which are refused below.
    const magic = header.subarray(257, 265).toString('latin1');
    const posix = magic === 'ustar\u000000';
    if (!posix && magic !== 'ustar  \u0000') {
      throw new InvalidTarballError('not a ustar archive');
    }

    const prefix = posix ? text(header, 345, 155) : '';
    const name = prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100);
    const flag = String.fromCodePoint(header[156]!);
    const size = octal(header, 124, 12, 'size');
    const type = flag === '0' || flag === '\0' ? 'file' : flag === '5' ? 'directory' : undefined;
    if (!type) {
      throw new InvalidTarballError(
        `unsupported entry type ${JSON.stringify(flag)} for ${JSON.stringify(name)}`,
      );
    }
    if (type === 'directory' && size !== 0) {
      throw new InvalidTarballError(`directory with contents: ${JSON.stringify(name)}`);
    }

    const path = relativePath(name, root);
    if (path === '' && type !== 'directory') {
      throw new InvalidTarballError(`${root} is not a folder in the archive`);
    }
    if (seen.has(path)) throw new InvalidTarballError(`duplicate entry: ${JSON.stringify(name)}`);
    seen.add(path);
    if (entries.length >= limits.entries) throw new InvalidTarballError('too many entries');
    unpacked += size;
    if (unpacked > limits.unpackedBytes) throw new InvalidTarballError('archive too large');

    const start = offset + BLOCK;
    if (start + size > archive.length) throw new InvalidTarballError(`truncated entry: ${name}`);
    entries.push({ path, type, data: archive.subarray(start, start + size) });
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  return entries;
}

/** Gunzips `tarball` and writes the contents of its `root/` folder into `destination`. */
export function extractTarball(
  tarball: Buffer,
  root: string,
  destination: string,
  limits: Limits = LIMITS,
): TarEntry[] {
  let archive: Buffer;
  try {
    // Refuses to inflate past the limit, plus room for a header and padding block per entry and
    // the end marker, so a gzip bomb fails fast and the two limits agree.
    archive = gunzipSync(tarball, {
      maxOutputLength: limits.unpackedBytes + (2 * limits.entries + 2) * BLOCK,
    });
  } catch (error) {
    throw new InvalidTarballError(`not a readable gzip file: ${(error as Error).message}`);
  }
  const entries = readTar(archive, root, limits);
  if (!entries.some((entry) => entry.type === 'file' && entry.path === 'index.html')) {
    throw new InvalidTarballError(`no ${root}/index.html in the archive`);
  }
  // A new folder, so nothing already in it (a symlink, say) can redirect a write.
  mkdirSync(dirname(destination), { recursive: true });
  mkdirSync(destination);
  for (const entry of entries) {
    const target = join(destination, ...entry.path.split('/').filter(Boolean));
    if (entry.type === 'directory') {
      mkdirSync(target, { recursive: true, mode: 0o755 });
    } else {
      mkdirSync(join(target, '..'), { recursive: true, mode: 0o755 });
      writeFileSync(target, entry.data, { mode: 0o644, flag: 'wx' });
    }
  }
  return entries;
}
