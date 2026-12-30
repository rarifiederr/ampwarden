import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// The web vault's build gives most assets a content hash in their name (webpack's
// `[name].[contenthash].js`, `[contenthash].module.wasm`). Those never change, so they can be
// cached for a year. Everything else (`index.html`, `app-id.json`, `locales/*/messages.json`,
// images) keeps its name across releases and must be revalidated.
const CONTENT_HASH = /(?:^|\.)[0-9a-f]{16,}\./;

/** True if `path` (relative, `/` separators) names a file with a content hash in its name. */
export const isHashedAsset = (path: string) => CONTENT_HASH.test(path.split('/').at(-1) ?? '');

/** Every regular file under `root`, as sorted relative paths with `/` separators. */
export function listFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .toSorted();
}
