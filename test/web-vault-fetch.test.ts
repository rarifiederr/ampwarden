import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  buildPaths,
  ChecksumMismatchError,
  download as httpsDownload,
  type Download,
  prepareWebVault,
  sha256,
} from '../src/web-vault/fetch';
import { isHashedAsset, listFiles } from '../src/web-vault/files';
import { InvalidPinError, parsePin, PIN_FILE } from '../src/web-vault/pin';
import { InvalidTarballError } from '../src/web-vault/tar';
import { releaseEntries, tarball, WEB_VAULT_FILES, webVaultDir } from './web-vault-fixtures';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ampwarden-fetch-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HASH = 'a'.repeat(64);

describe('parsePin', () => {
  it('reads the repository pin', () => {
    const pin = parsePin(readFileSync(PIN_FILE, 'utf8'));
    expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pin.fileName).toBe(`bw_web_${pin.tag}.tar.gz`);
    expect(pin.url).toBe(
      `https://github.com/dani-garcia/bw_web_builds/releases/download/${encodeURIComponent(pin.tag)}/${encodeURIComponent(pin.fileName)}`,
    );
  });

  it('accepts a line copied from sha256sums.txt, with or without a build suffix', () => {
    expect(parsePin(`${HASH}  bw_web_v2025.12.1+build.3.tar.gz\n`)).toEqual({
      sha256: HASH,
      fileName: 'bw_web_v2025.12.1+build.3.tar.gz',
      tag: 'v2025.12.1+build.3',
      url: 'https://github.com/dani-garcia/bw_web_builds/releases/download/v2025.12.1%2Bbuild.3/bw_web_v2025.12.1%2Bbuild.3.tar.gz',
    });
    expect(parsePin(`${HASH} *bw_web_v2026.1.0.tar.gz\r\n`).tag).toBe('v2026.1.0');
  });

  it.each([
    ['an empty file', ''],
    ['two lines', `${HASH}  bw_web_v1.0.0.tar.gz\n${HASH}  bw_web_v1.0.1.tar.gz\n`],
    ['a short hash', `${'a'.repeat(63)}  bw_web_v1.0.0.tar.gz`],
    ['an uppercase hash', `${'A'.repeat(64)}  bw_web_v1.0.0.tar.gz`],
    ['the signature file', `${HASH}  bw_web_v1.0.0.tar.gz.asc`],
    ['another file name', `${HASH}  evil.tar.gz`],
    ['a path', `${HASH}  ../bw_web_v1.0.0.tar.gz`],
    ['a query string', `${HASH}  bw_web_v1.0.0.tar.gz?x=1`],
    ['a non-numeric version', `${HASH}  bw_web_vlatest.tar.gz`],
  ])('refuses %s', (_, text) => {
    expect(() => parsePin(text)).toThrow(InvalidPinError);
  });
});

describe('isHashedAsset and listFiles', () => {
  it.each([
    ['app/main.68a82fe82ef22fa1a660.js', true],
    ['app/main.68a82fe82ef22fa1a660.js.map', true],
    ['styles.f5ed5f8f9da818a932a3.css', true],
    ['bd26f4a708570b994235.module.wasm', true],
    ['cca56971e438d22818d6.json', true],
    ['index.html', false],
    ['app-id.json', false],
    ['locales/en/messages.json', false],
    ['images/icon-white.svg', false],
    ['scripts/qrious.min.js', false],
    ['a.0123456789abcdef0123.d/logo.svg', false],
    ['x0123456789abcdef0123.js', false],
    ['fonts/bwi-font.0ee50304b93ab65e19a0.woff2', true],
    ['scripts/dropin.js.LICENSE.txt', false],
    ['short.0123abcd.js', false],
  ])('%s → %s', (path, hashed) => {
    expect(isHashedAsset(path)).toBe(hashed);
  });

  it('lists nested files with forward slashes, sorted', () => {
    const dir = webVaultDir();
    dirs.push(dir);
    expect(listFiles(dir)).toEqual(Object.keys(WEB_VAULT_FILES).toSorted());
  });
});

describe('prepareWebVault', () => {
  const release = tarball(releaseEntries());
  const pinText = `${sha256(release)}  bw_web_v2025.12.1+build.3.tar.gz\n`;

  it('downloads, checks, caches and unpacks the pinned release, then marks it', async () => {
    const buildDir = tempDir();
    const download = vi.fn<Download>(async () => release);
    await expect(prepareWebVault({ pinText, buildDir, download })).resolves.toBe('unpacked');
    expect(download).toHaveBeenCalledWith(parsePin(pinText).url);

    const paths = buildPaths(buildDir);
    expect(readFileSync(join(paths.dir, 'index.html'), 'utf8')).toBe(WEB_VAULT_FILES['index.html']);
    expect(readFileSync(paths.marker, 'utf8')).toBe(pinText);
    expect(
      readFileSync(join(paths.cache, 'bw_web_v2025.12.1+build.3.tar.gz')).equals(release),
    ).toBe(true);
    expect(existsSync(`${paths.dir}.partial`)).toBe(false);
  });

  it('does nothing when the folder already holds the pinned release', async () => {
    const buildDir = tempDir();
    await prepareWebVault({ pinText, buildDir, download: async () => release });
    const download = vi.fn<Download>(async () => release);
    await expect(prepareWebVault({ pinText, buildDir, download })).resolves.toBe('current');
    expect(download).not.toHaveBeenCalled();
  });

  it('reuses a cached tarball after the folder is removed', async () => {
    const buildDir = tempDir();
    await prepareWebVault({ pinText, buildDir, download: async () => release });
    rmSync(buildPaths(buildDir).dir, { recursive: true });
    const download = vi.fn<Download>(async () => release);
    await expect(prepareWebVault({ pinText, buildDir, download })).resolves.toBe('unpacked');
    expect(download).not.toHaveBeenCalled();
  });

  it('downloads again when the cached tarball does not match the pin', async () => {
    const buildDir = tempDir();
    const paths = buildPaths(buildDir);
    await prepareWebVault({ pinText, buildDir, download: async () => release });
    rmSync(paths.dir, { recursive: true });
    writeFileSync(join(paths.cache, 'bw_web_v2025.12.1+build.3.tar.gz'), 'tampered');
    const download = vi.fn<Download>(async () => release);
    await prepareWebVault({ pinText, buildDir, download });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('refuses a download that does not match the pin and keeps nothing', async () => {
    const buildDir = tempDir();
    const other = tarball(releaseEntries({ 'index.html': 'tampered' }));
    await expect(
      prepareWebVault({ pinText, buildDir, download: async () => other }),
    ).rejects.toThrow(ChecksumMismatchError);
    const paths = buildPaths(buildDir);
    expect(existsSync(paths.dir)).toBe(false);
    expect(existsSync(paths.marker)).toBe(false);
    expect(existsSync(join(paths.cache, 'bw_web_v2025.12.1+build.3.tar.gz'))).toBe(false);
  });

  it('checks a local tarball against the pin too', async () => {
    const buildDir = tempDir();
    const from = join(buildDir, 'local.tar.gz');
    writeFileSync(from, tarball(releaseEntries({ 'index.html': 'other' })));
    await expect(prepareWebVault({ pinText, buildDir, from })).rejects.toThrow(
      ChecksumMismatchError,
    );
    writeFileSync(from, release);
    await expect(prepareWebVault({ pinText, buildDir, from })).resolves.toBe('unpacked');
  });

  it('replaces an older release and removes its files', async () => {
    const buildDir = tempDir();
    const old = tarball(releaseEntries({ ...WEB_VAULT_FILES, 'old.js': 'old' }));
    await prepareWebVault({
      pinText: `${sha256(old)}  bw_web_v2025.1.0.tar.gz\n`,
      buildDir,
      download: async () => old,
    });
    await prepareWebVault({ pinText, buildDir, download: async () => release });
    const paths = buildPaths(buildDir);
    expect(existsSync(join(paths.dir, 'old.js'))).toBe(false);
    expect(readFileSync(paths.marker, 'utf8')).toBe(pinText);
  });

  it('leaves no folder or marker when the pinned tarball is unsafe', async () => {
    const buildDir = tempDir();
    const paths = buildPaths(buildDir);
    await prepareWebVault({ pinText, buildDir, download: async () => release });
    // A pin for a tarball with an entry outside its root: the checksum matches, unpacking fails.
    const unsafe = tarball([...releaseEntries(), { name: 'web-vault/../x.js', data: 'x' }]);
    await expect(
      prepareWebVault({
        pinText: `${sha256(unsafe)}  bw_web_v2026.1.0.tar.gz\n`,
        buildDir,
        download: async () => unsafe,
      }),
    ).rejects.toThrow(InvalidTarballError);
    // The previous release's marker is gone, so a synth won't take the old folder for the new pin.
    expect(existsSync(paths.marker)).toBe(false);
    expect(existsSync(`${paths.dir}.partial`)).toBe(false);
  });
});

describe('prepareWebVault edge cases', () => {
  const release = tarball(releaseEntries());
  const pinText = `${sha256(release)}  bw_web_v2025.12.1+build.3.tar.gz\n`;

  it('clears a leftover .partial folder from a crashed run', async () => {
    const buildDir = tempDir();
    const paths = buildPaths(buildDir);
    mkdirSync(`${paths.dir}.partial`, { recursive: true });
    writeFileSync(join(`${paths.dir}.partial`, 'index.html'), 'half');
    await expect(
      prepareWebVault({ pinText, buildDir, download: async () => release }),
    ).resolves.toBe('unpacked');
    expect(readFileSync(join(paths.dir, 'index.html'), 'utf8')).toBe(WEB_VAULT_FILES['index.html']);
  });

  it('still checks a --from tarball when the folder is already current', async () => {
    const buildDir = tempDir();
    await prepareWebVault({ pinText, buildDir, download: async () => release });
    const from = join(buildDir, 'other.tar.gz');
    writeFileSync(from, tarball(releaseEntries({ 'index.html': 'other' })));
    await expect(prepareWebVault({ pinText, buildDir, from })).rejects.toThrow(
      ChecksumMismatchError,
    );
  });
});

const respond = (body: string, { status = 200, url = 'https://example.test/x' } = {}) => {
  const response = new Response(body, { status });
  Object.defineProperty(response, 'url', { value: url });
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async () => response),
  );
};

// Plain `node`, as the Amplify build runs it: proves it needs no tsx or esbuild.
const run = (...args: string[]) =>
  spawnSync(process.execPath, ['scripts/fetch-web-vault.ts', ...args], { encoding: 'utf8' });

describe('download', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the body of an HTTPS response', async () => {
    respond('tarball');
    await expect(httpsDownload('https://example.test/x')).resolves.toEqual(Buffer.from('tarball'));
  });

  it('refuses a redirect chain that ends on plain HTTP', async () => {
    respond('tarball', { url: 'http://example.test/x' });
    await expect(httpsDownload('https://example.test/x')).rejects.toThrow(/non-HTTPS/);
  });

  it('refuses an error status', async () => {
    respond('missing', { status: 404 });
    await expect(httpsDownload('https://example.test/x')).rejects.toThrow(/HTTP 404/);
  });

  it('refuses a body over the size cap', async () => {
    respond('x'.repeat(11));
    await expect(httpsDownload('https://example.test/x', 10)).rejects.toThrow(/larger than 10/);
  });
});

describe('scripts/fetch-web-vault.ts', () => {
  it('runs under plain node and rejects bad arguments with exit code 2', () => {
    const result = run('--bogus');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage: node scripts/fetch-web-vault.ts');
  });

  it('exits 1 on a tarball that does not match the pin, before touching build/', () => {
    const from = join(tempDir(), 'bad.tar.gz');
    writeFileSync(from, 'not the release');
    const result = run('--from', from);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ChecksumMismatchError');
  });
});
