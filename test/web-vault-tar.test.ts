import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { extractTarball, InvalidTarballError, readTar } from '../src/web-vault/tar';
import { releaseEntries, tarArchive, tarball, WEB_VAULT_FILES } from './web-vault-fixtures';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ampwarden-tar-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const readOnly = (entries: Parameters<typeof tarArchive>[0]) =>
  readTar(tarArchive(entries), 'web-vault');

describe('readTar', () => {
  it('reads files and folders under the root, in GNU and POSIX ustar layouts', () => {
    for (const format of ['gnu', 'posix'] as const) {
      const entries = readOnly([
        { name: 'web-vault/', type: '5', format },
        { name: 'web-vault/index.html', data: 'hello', format },
        { name: 'web-vault/empty.txt', format },
      ]);
      expect(entries.map(({ path, type }) => [path, type])).toEqual([
        ['', 'directory'],
        ['index.html', 'file'],
        ['empty.txt', 'file'],
      ]);
      expect(entries[1]!.data.toString()).toBe('hello');
    }
  });

  it('joins the POSIX name prefix, but ignores those bytes in GNU headers', () => {
    const [posix] = readOnly([
      { name: 'messages.json', prefix: 'web-vault/locales/en', format: 'posix', data: '{}' },
    ]);
    expect(posix?.path).toBe('locales/en/messages.json');
    // In GNU headers those bytes hold timestamps, never part of the name.
    const [gnu] = readOnly([{ name: 'web-vault/a.txt', prefix: '14710547123', format: 'gnu' }]);
    expect(gnu?.path).toBe('a.txt');
  });

  it('reads contents that span several blocks, and the entry after them', () => {
    const big = Buffer.alloc(1300, 'x');
    const entries = readOnly([
      { name: 'web-vault/big.js', data: big },
      { name: 'web-vault/next.js', data: 'n' },
    ]);
    expect(entries[0]!.data.equals(big)).toBe(true);
    expect(entries[1]!.data.toString()).toBe('n');
  });

  it.each([
    ['a symlink', { name: 'web-vault/link', type: '2', linkname: '/etc/passwd' }],
    ['a hard link', { name: 'web-vault/link', type: '1', linkname: 'web-vault/index.html' }],
    ['a character device', { name: 'web-vault/dev', type: '3' }],
    ['a FIFO', { name: 'web-vault/fifo', type: '6' }],
    ['a pax header', { name: 'web-vault/pax', type: 'x', data: '30 path=../../etc/passwd\n' }],
    ['a GNU long name', { name: '././@LongLink', type: 'L', data: 'web-vault/x' }],
  ])('refuses %s', (_, entry) => {
    expect(() => readOnly([entry])).toThrow(InvalidTarballError);
  });

  it.each([
    'web-vault/../escape.js',
    'web-vault/a/../../escape.js',
    '/web-vault/index.html',
    '/etc/passwd',
    'other/index.html',
    'web-vaultx/index.html',
    'web-vault/./index.html',
    'web-vault//index.html',
    'web-vault/a\\b.js',
    'web-vault/spa ce.js',
    'index.html',
  ])('refuses the entry name %j', (name) => {
    expect(() => readOnly([{ name }])).toThrow(InvalidTarballError);
  });

  it('refuses a `..` hidden in the POSIX prefix', () => {
    expect(() =>
      readOnly([{ name: 'x.js', prefix: 'web-vault/..', format: 'posix', data: '' }]),
    ).toThrow(InvalidTarballError);
  });

  it('refuses duplicate entries, so a later one cannot replace a checked file', () => {
    expect(() =>
      readOnly([
        { name: 'web-vault/index.html', data: 'a' },
        { name: 'web-vault/index.html', data: 'b' },
      ]),
    ).toThrow(/duplicate/);
  });

  it('refuses a bad header checksum', () => {
    expect(() => readOnly([{ name: 'web-vault/index.html', badChecksum: true }])).toThrow(
      /checksum/,
    );
  });

  it('refuses an archive that is not ustar', () => {
    for (const magic of ['xxxxx\0\0\0', 'ustar\u0000  ', 'ustar  x']) {
      expect(() => readOnly([{ name: 'web-vault/index.html', magic }])).toThrow(/not a ustar/);
    }
  });

  it('refuses truncated archives', () => {
    const noEnd = tarArchive([{ name: 'web-vault/index.html' }], { end: false });
    expect(() => readTar(noEnd, 'web-vault')).toThrow(/truncated/);
    const cut = tarArchive([{ name: 'web-vault/big', data: Buffer.alloc(2048) }]).subarray(0, 1024);
    expect(() => readTar(cut, 'web-vault')).toThrow(/truncated entry/);
  });

  it('refuses a file where the root folder should be', () => {
    expect(() => readOnly([{ name: 'web-vault', data: 'x' }])).toThrow(/not a folder/);
  });

  it('refuses a directory entry with contents', () => {
    expect(() => readOnly([{ name: 'web-vault/d/', type: '5', data: 'x' }])).toThrow(
      InvalidTarballError,
    );
  });
});

describe('extractTarball', () => {
  it('writes the files under the root into the destination', () => {
    const destination = join(tempDir(), 'out');
    extractTarball(tarball(releaseEntries()), 'web-vault', destination);
    for (const [path, data] of Object.entries(WEB_VAULT_FILES)) {
      expect(readFileSync(join(destination, path), 'utf8')).toBe(data);
      // Never executable (the exact mode also depends on the umask).
      expect(statSync(join(destination, path)).mode & 0o111).toBe(0);
    }
    expect(readdirSync(destination).toSorted()).toEqual(
      [...new Set(Object.keys(WEB_VAULT_FILES).map((path) => path.split('/')[0]!))].toSorted(),
    );
  });

  it('refuses a destination that already exists, so nothing in it can redirect a write', () => {
    const destination = tempDir();
    expect(() => extractTarball(tarball(releaseEntries()), 'web-vault', destination)).toThrow(
      /EEXIST/,
    );
  });

  it('refuses a release without index.html and writes nothing', () => {
    const destination = join(tempDir(), 'out');
    expect(() =>
      extractTarball(tarball([{ name: 'web-vault/a.js', data: 'a' }]), 'web-vault', destination),
    ).toThrow(/index\.html/);
    expect(existsSync(destination)).toBe(false);
  });

  it('checks every entry before writing any file', () => {
    const destination = join(tempDir(), 'out');
    const entries = [...releaseEntries(), { name: 'web-vault/../evil.js', data: 'x' }];
    expect(() => extractTarball(tarball(entries), 'web-vault', destination)).toThrow(
      InvalidTarballError,
    );
    expect(existsSync(destination)).toBe(false);
  });

  it('refuses data that is not gzip', () => {
    expect(() =>
      extractTarball(tarArchive(releaseEntries()), 'web-vault', join(tempDir(), 'out')),
    ).toThrow(/gzip/);
  });

  it('refuses a gzip stream that inflates past the size limit', () => {
    const limits = { unpackedBytes: 1024, entries: 10 };
    const bomb = gzipSync(Buffer.alloc(4 * 1024 * 1024));
    expect(() => extractTarball(bomb, 'web-vault', join(tempDir(), 'out'), limits)).toThrow(/gzip/);
  });

  it('refuses archives over the size or entry limits', () => {
    const limits = { unpackedBytes: 10, entries: 2 };
    expect(() =>
      readTar(tarArchive([{ name: 'web-vault/a', data: 'x'.repeat(11) }]), 'web-vault', limits),
    ).toThrow(/too large/);
    const three = ['a', 'b', 'c'].map((name) => ({ name: `web-vault/${name}` }));
    expect(() => readTar(tarArchive(three), 'web-vault', limits)).toThrow(/too many/);
  });
});
