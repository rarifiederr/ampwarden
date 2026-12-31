// End-to-end suite (#10): the official `bw` CLI against a target server, for an
// account with each KDF the fixtures cover. The CLI derives keys and decrypts
// everything itself, so it catches key-handling mistakes that HTTP-only tests miss.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Bw } from './lib/bw';
import { cleanUp, register, type TestAccount } from './lib/client';
import { KDFS, target, testAccount } from './lib/fixtures';

interface BwItem {
  id: string;
  name: string;
  folderId: string | null;
  deletedDate?: string | null;
  login?: { username?: string; password?: string; uris?: { uri: string }[] };
}

// The tests in each group build on each other (the folder, then the item in it), so
// filter by group (`-t Argon2id`), not by a single test.
describe.each(Object.entries(KDFS))('bw CLI with a %s account', (label, kdf) => {
  let account: TestAccount;
  // Only a registered account is cleaned up, so a failed registration isn't reported as a leftover.
  let registered = false;
  let bw: Bw;
  let folderId: string;
  let itemId: string;

  beforeAll(async () => {
    account = testAccount(label, kdf);
    await register(target(), account);
    registered = true;
    bw = await Bw.create();
    await bw.configServer(target());
  });

  afterAll(async () => {
    await bw?.dispose();
    if (registered) await cleanUp(target(), account);
  });

  it('logs in and syncs', async () => {
    await bw.login(account.email, account.password);
    await bw.run(['sync']);
    const status = await bw.json<{ status: string; userEmail: string; serverUrl: string }>([
      'status',
    ]);
    expect(status).toMatchObject({ status: 'unlocked', userEmail: account.email });
  });

  it('creates a folder', async () => {
    const folder = await bw.json<{ id: string; name: string }>([
      'create',
      'folder',
      await bw.encode({ name: 'E2E folder' }),
    ]);
    folderId = folder.id;
    const folders = await bw.json<{ id: string; name: string }[]>(['list', 'folders']);
    expect(folders).toContainEqual(expect.objectContaining({ id: folderId, name: 'E2E folder' }));
  });

  it('creates a login item in the folder and reads it back decrypted', async () => {
    const template = await bw.json<Record<string, unknown>>(['get', 'template', 'item']);
    const item = await bw.json<BwItem>([
      'create',
      'item',
      await bw.encode({
        ...template,
        type: 1,
        name: 'E2E login',
        notes: 'E2E notes',
        folderId,
        login: {
          username: 'e2e-user',
          password: 'first password',
          uris: [{ match: null, uri: 'https://e2e.example.net' }],
          totp: null,
        },
        fields: [],
      }),
    ]);
    itemId = item.id;

    await bw.run(['sync']);
    const fetched = await bw.json<BwItem>(['get', 'item', itemId]);
    expect(fetched).toMatchObject({
      name: 'E2E login',
      folderId,
      login: { username: 'e2e-user', password: 'first password' },
    });
    expect(fetched.login?.uris?.[0]?.uri).toBe('https://e2e.example.net');
  });

  it('edits the item', async () => {
    const current = await bw.json<BwItem>(['get', 'item', itemId]);
    await bw.run([
      'edit',
      'item',
      itemId,
      await bw.encode({ ...current, login: { ...current.login, password: 'second password' } }),
    ]);
    await bw.run(['sync']);
    expect(await bw.run(['get', 'password', itemId])).toBe('second password');
  });

  it('moves the item to the trash and restores it', async () => {
    const ids = async (args: string[]) =>
      (await bw.json<BwItem[]>(['list', 'items', ...args])).map((i) => i.id);

    await bw.run(['delete', 'item', itemId]);
    await bw.run(['sync']);
    expect(await ids(['--trash'])).toContain(itemId);
    expect(await ids([])).not.toContain(itemId);

    await bw.run(['restore', 'item', itemId]);
    await bw.run(['sync']);
    expect(await ids([])).toContain(itemId);
    expect(await ids(['--trash'])).not.toContain(itemId);
  });

  it('locks and unlocks with the master password', async () => {
    await bw.lock();
    await bw.unlock(account.password);
    expect(await bw.run(['get', 'password', itemId])).toBe('second password');
  });

  it('sees the same vault from a second device', async () => {
    const second = await Bw.create();
    try {
      await second.configServer(target());
      await second.login(account.email, account.password);
      const items = await second.json<BwItem[]>(['list', 'items']);
      expect(items).toContainEqual(expect.objectContaining({ id: itemId, name: 'E2E login' }));
    } finally {
      await second.dispose();
    }
  });

  it('deletes the item permanently', async () => {
    await bw.run(['delete', 'item', itemId, '--permanent']);
    await bw.run(['sync']);
    const items = await bw.json<BwItem[]>(['list', 'items']);
    const trash = await bw.json<BwItem[]>(['list', 'items', '--trash']);
    expect([...items, ...trash].map((i) => i.id)).not.toContain(itemId);
  });
});
