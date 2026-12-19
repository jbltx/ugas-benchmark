// The one way YAML or JSON the agent wrote is read. Agent output is hostile input, and the grade must
// be the same on every machine for the same files, so nothing here may depend on how deep a stack
// is: every limit is checked by an iterative pass before the text reaches anything recursive (the
// `yaml` composer and `toJS`, schema validation, the reference walk), and a file beyond one is an
// ordinary failure with a fixed code and message that holds no path and no machine text.
import { Parser, parseAllDocuments } from 'yaml';

/** Deepest nesting of collections (mappings and sequences) read, after aliases are resolved. */
export const MAX_NESTING = 64;
/** Most YAML documents read in one file. */
export const MAX_DOCUMENTS = 100;
/** `yaml`'s `maxAliasCount`: how many nodes aliases may expand to in one document. */
export const MAX_ALIAS_COUNT = 1000;

export type YamlLimitCode = 'yaml-too-deep' | 'yaml-too-many-documents' | 'yaml-alias-limit' | 'yaml-alias-cycle';

/** Fixed wording for each limit. A failure line is `<label>: <code>: <message>`. */
export const LIMIT_MESSAGES: Record<YamlLimitCode, string> = {
  'yaml-too-deep': `nested deeper than ${MAX_NESTING} levels`,
  'yaml-too-many-documents': `more than ${MAX_DOCUMENTS} documents`,
  'yaml-alias-limit': `aliases expand to more than ${MAX_ALIAS_COUNT} nodes`,
  'yaml-alias-cycle': 'an alias refers to a collection that holds it',
};

/** The failure for JSON nested past `MAX_NESTING`. */
export const JSON_TOO_DEEP = `json-too-deep: nested deeper than ${MAX_NESTING} levels`;

export const limitFailure = (code: YamlLimitCode): string => `${code}: ${LIMIT_MESSAGES[code]}`;

export type YamlLoad =
  | { ok: true; values: unknown[] }
  | { ok: false; limit: YamlLimitCode }
  | { ok: false; limit: null; error: string };

type Cst = { type?: string; items?: Array<{ key?: unknown; value?: unknown }> } | null | undefined;
const COLLECTIONS = new Set(['block-map', 'block-seq', 'flow-collection']);

/** Nesting of the syntax tree `yaml`'s parser gives (the parser and its lexer are iterative), walked with an explicit stack. */
function cstTooDeep(root: Cst): boolean {
  const stack: Array<[Cst, number]> = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (!node || !COLLECTIONS.has(node.type ?? '')) continue;
    if (depth + 1 > MAX_NESTING) return true;
    for (const item of node.items ?? []) stack.push([item.key as Cst, depth + 1], [item.value as Cst, depth + 1]);
  }
  return false;
}

const children = (v: object): unknown[] =>
  Array.isArray(v) ? v : v instanceof Map ? [...v.keys(), ...v.values()] : v instanceof Set ? [...v] : Object.values(v);

/**
 * The nesting of a loaded value, without recursion. Aliases make shared or circular objects, so each
 * object is measured once; a cycle is reported as such.
 */
export function valueLimit(root: unknown): YamlLimitCode | null {
  if (root === null || typeof root !== 'object') return null;
  const height = new Map<object, number>();
  const open = new Set<object>();
  const stack: Array<{ node: object; kids: unknown[]; i: number; h: number }> = [{ node: root, kids: children(root), i: 0, h: 1 }];
  open.add(root);
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.i < top.kids.length) {
      const c = top.kids[top.i++];
      if (c === null || typeof c !== 'object') continue;
      const known = height.get(c);
      if (known !== undefined) { top.h = Math.max(top.h, known + 1); continue; }
      if (open.has(c)) return 'yaml-alias-cycle';
      if (stack.length + 1 > MAX_NESTING) return 'yaml-too-deep';
      open.add(c);
      stack.push({ node: c, kids: children(c), i: 0, h: 1 });
      continue;
    }
    stack.pop();
    open.delete(top.node);
    if (top.h > MAX_NESTING) return 'yaml-too-deep';
    height.set(top.node, top.h);
    const parent = stack[stack.length - 1];
    if (parent) parent.h = Math.max(parent.h, top.h + 1);
  }
  return null;
}

/**
 * The limits known from the syntax tree alone: the document count, then nesting before aliases. Run
 * before `parseAllDocuments` or anything else that recurses over the text.
 */
export function syntaxLimit(text: string): YamlLimitCode | null {
  let count = 0;
  for (const token of new Parser().parse(text)) {
    if (token.type !== 'document') continue;
    if (++count > MAX_DOCUMENTS) return 'yaml-too-many-documents';
    if (cstTooDeep((token as { value?: Cst }).value)) return 'yaml-too-deep';
  }
  return null;
}

const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '';

/**
 * Every document of `text`, as plain values, or the first limit it breaks, or the first parse error
 * (`yaml`, pinned exact, words it with a line and column, never a path). Never throws. The checks run
 * in a fixed order, so the same text always gives the same answer: the document count and the nesting
 * on the syntax tree, then parse errors, then alias expansion, then the nesting of the loaded values.
 */
export function loadYaml(text: string): YamlLoad {
  const syntax = syntaxLimit(text);
  if (syntax !== null) return { ok: false, limit: syntax };
  let values: unknown[];
  try {
    const parsed = parseAllDocuments(text);
    const docs = Array.isArray(parsed) ? parsed : [parsed];
    const error = docs.flatMap((doc) => doc.errors)[0];
    if (error) return { ok: false, limit: null, error: firstLine(error) };
    values = [];
    for (const doc of docs) {
      try {
        values.push(doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT }) as unknown);
      } catch (e) {
        // Only `yaml`'s own alias budget error is the limit; anything else stays a parse error.
        if (e instanceof ReferenceError && e.message.startsWith('Excessive alias count')) return { ok: false, limit: 'yaml-alias-limit' };
        throw e;
      }
    }
  } catch (e) {
    return { ok: false, limit: null, error: firstLine(e) };
  }
  for (const v of values) {
    const limit = valueLimit(v);
    if (limit !== null) return { ok: false, limit };
  }
  return { ok: true, values };
}

/**
 * True when a JSON text nests arrays or objects deeper than `MAX_NESTING`, counted by one pass over
 * the characters outside strings, so it is known before `JSON.parse` or any walk of the value.
 */
export function jsonTooDeep(text: string): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) { if (++depth > MAX_NESTING) return true; }
    else if (c === 0x5d || c === 0x7d) depth--;
  }
  return false;
}
