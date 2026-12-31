// Size test (#10): a 5,000-item vault imported in one request, as a client
// import sends it, then synced over HTTP and decrypted by the `bw` CLI. The
// request and response sizes are recorded because Lambda caps payloads at 6 MB
// (docs/ARCHITECTURE.md).
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Bw } from './lib/bw';
import { report } from './lib/report';
import { cleanUp, login, register, request, type Session, type TestAccount } from './lib/client';
import {
  KDFS,
  generatedItem,
  generatedVault,
  largeVaultEnabled,
  target,
  testAccount,
} from './lib/fixtures';

const ITEMS = 5000;
const FOLDERS = 20;
const MB = 1024 * 1024;
/** Lambda's synchronous payload limit (docs/ARCHITECTURE.md), reported, not enforced. */
const LAMBDA_LIMIT = 6 * MB;
const mb = (bytes: number) => `${(bytes / MB).toFixed(2)} MB`;

describe.runIf(largeVaultEnabled())(`a ${ITEMS.toLocaleString('en')}-item vault`, () => {
  let account: TestAccount;
  // Only a registered account is cleaned up, so a failed registration isn't reported as a leftover.
  let registered = false;
  let session: Session;

  beforeAll(async () => {
    account = testAccount('large', KDFS.PBKDF2);
    await register(target(), account);
    registered = true;
    session = await login(target(), account);
  });

  afterAll(async () => {
    if (registered) await cleanUp(target(), account);
  });

  it('imports in one request', async ({ annotate }) => {
    const body = generatedVault(account, ITEMS, FOLDERS);
    const json = JSON.stringify(body);
    await report(
      annotate,
      `import request: ${mb(Buffer.byteLength(json))} (${mb(gzipSync(json).length)} gzipped)`,
    );
    const result = await request(target(), '/api/ciphers/import', {
      token: session.accessToken,
      json: body,
    });
    expect(result.status).toBe(200);
  });

  it('syncs every item', async ({ annotate }) => {
    const result = await request(target(), '/api/sync', {
      token: session.accessToken,
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(result.status).toBe(200);
    const sync = result.json as {
      ciphers: { folderId: string | null }[];
      folders: { id: string }[];
    };
    const raw = Buffer.byteLength(JSON.stringify(sync));
    const wireBytes = result.contentLength;
    const wire = wireBytes === undefined ? 'unknown (no Content-Length)' : mb(wireBytes);
    const overLimit =
      (wireBytes ?? raw) > LAMBDA_LIMIT ? `, over Lambda's ${mb(LAMBDA_LIMIT)} payload limit` : '';
    await report(annotate, `sync response: ${mb(raw)} as JSON, ${wire} on the wire${overLimit}`);
    expect(sync.ciphers).toHaveLength(ITEMS);
    expect(sync.folders).toHaveLength(FOLDERS);
    // The import's folderRelationships were applied: every folder holds its share.
    const perFolder = new Map<string | null, number>();
    for (const cipher of sync.ciphers) {
      perFolder.set(cipher.folderId, (perFolder.get(cipher.folderId) ?? 0) + 1);
    }
    expect(perFolder.get(null)).toBeUndefined();
    expect(sync.folders.map((folder) => perFolder.get(folder.id))).toEqual(
      Array.from({ length: FOLDERS }, () => ITEMS / FOLDERS),
    );
  });

  it('is decrypted by the bw CLI', async () => {
    const bw = await Bw.create();
    try {
      await bw.configServer(target());
      await bw.login(account.email, account.password);
      const items = await bw.json<{ name: string; login: { password: string } }[]>([
        'list',
        'items',
      ]);
      expect(items).toHaveLength(ITEMS);
      const sample = generatedItem(1234);
      expect(items).toContainEqual(
        expect.objectContaining({
          name: sample.name,
          login: expect.objectContaining({ password: sample.password }),
        }),
      );
    } finally {
      await bw.dispose();
    }
  });
});
