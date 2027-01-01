// JSON shapes for the contract suite (#10): two servers answer the same scripted
// request, and their responses are compared by keys and types, never by values.

export type Shape =
  | { kind: 'null' }
  | { kind: 'boolean' }
  | { kind: 'number' }
  | { kind: 'string' }
  | { kind: 'array'; items: Shape | undefined }
  | { kind: 'object'; keys: Record<string, Shape> };

/** The shape of a parsed JSON value. Array element shapes are merged into one. */
export function shapeOf(value: unknown): Shape {
  if (value === null || value === undefined) return { kind: 'null' };
  if (Array.isArray(value)) {
    let items: Shape | undefined;
    for (const element of value) items = merge(items, shapeOf(element));
    return { kind: 'array', items };
  }
  switch (typeof value) {
    case 'boolean':
      return { kind: 'boolean' };
    case 'number':
      return { kind: 'number' };
    case 'string':
      return { kind: 'string' };
    case 'object':
      return {
        kind: 'object',
        keys: Object.fromEntries(Object.entries(value).map(([key, v]) => [key, shapeOf(v)])),
      };
    default:
      throw new Error(`not a JSON value: ${typeof value}`);
  }
}

/**
 * Merges two element shapes of one array. Null gives way to any other type (a
 * nullable field); objects take the union of their keys; anything else that
 * disagrees is kept as the first shape, and the disagreement surfaces when the
 * arrays are compared with another server's.
 */
function merge(a: Shape | undefined, b: Shape): Shape {
  if (!a || a.kind === 'null') return b;
  if (b.kind === 'null') return a;
  if (a.kind === 'object' && b.kind === 'object') {
    const keys: Record<string, Shape> = { ...a.keys };
    for (const [key, shape] of Object.entries(b.keys)) keys[key] = merge(keys[key], shape);
    return { kind: 'object', keys };
  }
  if (a.kind === 'array' && b.kind === 'array') {
    return { kind: 'array', items: b.items ? merge(a.items, b.items) : a.items };
  }
  return a;
}

export interface ShapeDifference {
  /** Dotted path, `[]` for array elements, `$` for the root. */
  path: string;
  /** `missing`: only the reference has it; `extra`: only the target has it. */
  kind: 'missing' | 'extra' | 'type';
  reference?: string;
  target?: string;
}

const describeShape = (shape: Shape): string =>
  shape.kind === 'array'
    ? `array<${shape.items ? describeShape(shape.items) : 'empty'}>`
    : shape.kind;

/**
 * Turns a glob such as `featureStates.*` or `data[].login` into a matcher for
 * difference paths. `*` matches one key; a path under an ignored path is ignored.
 * Paths start at the root object's keys (`data`); elements of a root array are
 * `$[]` and their keys `$[].id`.
 */
export function pathMatcher(patterns: readonly string[]): (path: string) => boolean {
  const regexes = patterns.map((pattern) => {
    const escaped = pattern
      .split('*')
      .map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`))
      .join('[^.]+');
    return new RegExp(`^${escaped}(?:$|\\.|\\[\\])`);
  });
  return (path) => regexes.some((regex) => regex.test(path));
}

const joinPath = (path: string, key: string) => (path === '$' ? key : `${path}.${key}`);

/**
 * Clients read response keys loosely: `BaseResponse.getResponseProperty` in the
 * Bitwarden clients also tries the other case of the first letter, so
 * `ErrorModel` and `errorModel` are the same key to them.
 */
const looseKey = (key: string) => key.charAt(0).toLowerCase() + key.slice(1);

/** Own keys only (a `Map`, so keys such as `constructor` are ordinary keys). */
const byLooseKey = (keys: Record<string, Shape>) =>
  new Map(Object.entries(keys).map(([key, shape]) => [looseKey(key), shape]));

/**
 * Compares a target server's response shape against the reference server's.
 * Null on either side matches any type, because whether a nullable field holds a
 * value depends on the data, not the contract. An empty array matches any array.
 * Keys match when they differ only in the case of their first letter.
 */
export function compareShapes(
  reference: Shape,
  target: Shape,
  ignore: readonly string[] = [],
): ShapeDifference[] {
  const ignored = pathMatcher(ignore);
  const differences: ShapeDifference[] = [];

  const walk = (path: string, ref: Shape, tgt: Shape) => {
    if (ignored(path)) return;
    if (ref.kind === 'null' || tgt.kind === 'null') return;
    if (ref.kind !== tgt.kind) {
      differences.push({
        path,
        kind: 'type',
        reference: describeShape(ref),
        target: describeShape(tgt),
      });
      return;
    }
    if (ref.kind === 'array' && tgt.kind === 'array') {
      if (ref.items && tgt.items) walk(`${path}[]`, ref.items, tgt.items);
      return;
    }
    if (ref.kind === 'object' && tgt.kind === 'object') {
      const tgtByKey = byLooseKey(tgt.keys);
      const refByKey = byLooseKey(ref.keys);
      for (const [key, refShape] of Object.entries(ref.keys)) {
        const keyPath = joinPath(path, key);
        const tgtShape = tgtByKey.get(looseKey(key));
        if (tgtShape) walk(keyPath, refShape, tgtShape);
        else if (!ignored(keyPath)) {
          differences.push({ path: keyPath, kind: 'missing', reference: describeShape(refShape) });
        }
      }
      for (const [key, tgtShape] of Object.entries(tgt.keys)) {
        const keyPath = joinPath(path, key);
        if (!refByKey.has(looseKey(key)) && !ignored(keyPath)) {
          differences.push({ path: keyPath, kind: 'extra', target: describeShape(tgtShape) });
        }
      }
    }
  };

  walk('$', reference, target);
  return differences;
}

export function formatDifference(difference: ShapeDifference): string {
  switch (difference.kind) {
    case 'missing':
      return `${difference.path}: missing (reference has ${difference.reference})`;
    case 'extra':
      return `${difference.path}: extra (${difference.target}, not in the reference)`;
    case 'type':
      return `${difference.path}: ${difference.target}, reference has ${difference.reference}`;
  }
}
