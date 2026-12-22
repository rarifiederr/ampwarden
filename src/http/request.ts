import type { Context } from 'hono';
import { ApiError } from './errors';

/** A key that looks like a PascalCase or camelCase property name rather than an id or a URL. */
const PROPERTY_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * Converts a property name to camelCase the way .NET's `JsonNamingPolicy.CamelCase` does:
 * the leading run of capitals is lowercased, except the last capital before a lowercase letter
 * (`Id` → `id`, `SSN` → `ssn`, `URLValue` → `urlValue`). Already-camelCase names are unchanged.
 */
export function toCamelCase(name: string): string {
  const first = name[0];
  if (first === undefined || first === first.toLowerCase()) return name;
  const chars = [...name];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i] ?? '';
    if (i === 1 && char === char.toLowerCase()) break;
    const next = chars[i + 1];
    if (i > 0 && next !== undefined && next === next.toLowerCase()) break;
    chars[i] = char.toLowerCase();
  }
  return chars.join('');
}

/**
 * Returns a copy of a parsed JSON value with property names in camelCase, at every depth.
 *
 * The Bitwarden server binds request bodies case-insensitively, and older clients send
 * PascalCase (`MasterPasswordHash`), so handlers read camelCase only and this bridges the two.
 * Keys that aren't plain property names (ids such as `3f2a…-…`, URLs, anything with
 * punctuation) are left as they are, so dictionaries keyed by id survive. If a body has the
 * same property in two casings, the later one wins. Bodies nested deeper than `MAX_JSON_DEPTH`
 * are rejected with a 400.
 */
export function normalizeKeys(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  // Real request bodies are a few levels deep; a deeper one would only exhaust the stack.
  if (depth >= MAX_JSON_DEPTH) throw new ApiError('The request body is nested too deeply.');
  if (Array.isArray(value)) return value.map((item) => normalizeKeys(item, depth + 1));
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const name = PROPERTY_NAME.test(key) ? toCamelCase(key) : key;
    // Prototype keys would turn the result's prototype into attacker data.
    if (name === '__proto__') continue;
    result[name] = normalizeKeys(child, depth + 1);
  }
  return result;
}

/** Deepest nesting of objects and arrays accepted in a request body. */
export const MAX_JSON_DEPTH = 64;

/**
 * Reads a JSON request body with camelCase keys. A missing or malformed body is a 400 with a
 * generic message: the parser's own message can quote the body, which must never reach logs or
 * clients.
 */
export async function readJson<T = unknown>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (text.trim() === '') throw new ApiError('A request body is required.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError('The request body is not valid JSON.');
  }
  return normalizeKeys(parsed) as T;
}
