import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

export interface FixtureEntry {
  name: string;
  /** A tar type flag: '0' file, '5' directory, '2' symlink, and so on. Defaults to '0'. */
  type?: string;
  data?: string | Buffer;
  linkname?: string;
  /** 'posix' (ustar\0 00) or 'gnu' (ustar  \0, as the web vault release uses). */
  format?: 'posix' | 'gnu';
  /** Corrupts the header checksum. */
  badChecksum?: boolean;
  /** Bytes for offset 345 on: the POSIX name prefix, or (in GNU headers) timestamps. */
  prefix?: string;
  /** Overrides the 8 magic and version bytes, before the checksum is computed. */
  magic?: string;
}

const field = (header: Buffer, offset: number, length: number, value: string) => {
  header.write(value, offset, length, 'utf8');
};

const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, '0');

/** One tar header plus padded contents, written by hand so tests control every byte. */
export function tarEntry(entry: FixtureEntry): Buffer {
  const data = Buffer.from(entry.data ?? '');
  const header = Buffer.alloc(512);
  field(header, 0, 100, entry.name);
  field(header, 100, 8, octal(entry.type === '5' ? 0o755 : 0o644, 8));
  field(header, 108, 8, octal(0, 8));
  field(header, 116, 8, octal(0, 8));
  field(header, 124, 12, octal(data.length, 12));
  field(header, 136, 12, octal(0, 12));
  header[156] = (entry.type ?? '0').codePointAt(0)!;
  field(header, 157, 100, entry.linkname ?? '');
  const gnu = (entry.format ?? 'gnu') === 'gnu';
  header.write(entry.magic ?? (gnu ? 'ustar  \0' : 'ustar\u000000'), 257, 8, 'latin1');
  if (entry.prefix) field(header, 345, 155, entry.prefix);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  field(header, 148, 8, `${octal(sum + (entry.badChecksum ? 1 : 0), 7)}\0`);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

/** A complete archive: the entries, then the two zero blocks that end it. */
export const tarArchive = (entries: FixtureEntry[], { end = true } = {}) =>
  Buffer.concat([...entries.map(tarEntry), Buffer.alloc(end ? 1024 : 0)]);

export const tarball = (entries: FixtureEntry[]) => gzipSync(tarArchive(entries));

/** A small web vault release laid out like the real one, with its kinds of names. */
export const WEB_VAULT_FILES: Record<string, string> = {
  'index.html': '<!doctype html><link rel="stylesheet" href="css/vaultwarden.css"/>',
  '.nojekyll': '',
  'app-id.json': '{}',
  'webauthn-connector.html': '<!doctype html>',
  'fonts/bwi-font.0ee50304b93ab65e19a0.woff2': 'font',
  'images/logo-dark@2x.png': 'png',
  'app/main.0123456789abcdef0123.js': 'console.log(1)',
  'app/main.0123456789abcdef0123.js.map': '{}',
  'fedcba98765432100123.module.wasm': 'wasm',
  'locales/en/messages.json': '{}',
  'images/logo.svg': '<svg/>',
};

export const releaseEntries = (files = WEB_VAULT_FILES): FixtureEntry[] => {
  const dirs = new Set(['web-vault/']);
  for (const path of Object.keys(files)) {
    const parts = path.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(`web-vault/${parts.slice(0, i).join('/')}/`);
  }
  return [
    ...[...dirs].map((name) => ({ name, type: '5' })),
    ...Object.entries(files).map(([path, data]) => ({ name: `web-vault/${path}`, data })),
  ];
};

/** Writes `files` into a new temporary folder and returns its path. */
export function webVaultDir(files = WEB_VAULT_FILES): string {
  const dir = mkdtempSync(join(tmpdir(), 'ampwarden-web-vault-'));
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  }
  return dir;
}
