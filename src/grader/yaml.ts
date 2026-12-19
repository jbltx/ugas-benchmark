// The one way YAML or JSON the agent wrote is read. Agent output is hostile input, and the grade must
// be the same on every machine for the same files, so nothing here may depend on how deep a stack
// is: every limit is checked by an iterative pass before the text reaches anything recursive (the
// `yaml` composer and `toJS`, schema validation, the reference walk), and a file beyond one is an
// ordinary failure with a fixed code and message that holds no path and no machine text.
import { isAlias, isCollection, isNode, isPair, isScalar, isSeq, Lexer, Parser, parseAllDocuments, type Alias, type Document, type Node, type Pair } from 'yaml';

/** Deepest nesting of collections (mappings and sequences) read, after aliases are resolved. */
export const MAX_NESTING = 64;
/** Most YAML documents read in one file. */
export const MAX_DOCUMENTS = 100;
/** `yaml`'s `maxAliasCount`: how many nodes aliases may expand to in one document. */
export const MAX_ALIAS_COUNT = 1000;

export type YamlLimitCode = 'yaml-too-deep' | 'yaml-too-many-documents' | 'yaml-alias-limit' | 'yaml-alias-cycle' | 'yaml-reader-overflow';

/** Fixed wording for each limit. A failure line is `<label>: <code>: <message>`. */
export const LIMIT_MESSAGES: Record<YamlLimitCode, string> = {
  'yaml-too-deep': `nested deeper than ${MAX_NESTING} levels`,
  'yaml-too-many-documents': `more than ${MAX_DOCUMENTS} documents`,
  'yaml-alias-limit': `aliases expand to more than ${MAX_ALIAS_COUNT} nodes`,
  'yaml-alias-cycle': 'an alias refers to a collection that holds it',
  'yaml-reader-overflow': 'the YAML reader ran out of stack',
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

// Which layers of `yaml` (pinned exact) are safe on hostile text, read from its source: the lexer is a
// generator with one loop over the text, so its recursion does not grow with nesting; the parser
// builds its tree iteratively but closes nested block collections by calling itself once per level
// (`Parser.pop`), so a deep block nesting overflows the stack; the composer, `toJS` and alias
// resolution recurse over the tree. So nesting is first bounded on the lexer's tokens, then counted
// exactly on the parser's tree, both before the composer runs, and the alias graph is checked on the
// composed nodes, without recursion, before `toJS`.

/** Zero-width markers the lexer puts in its token stream: document mode, scalar start, flow end. */
const DOC_MODE = '\x02';
const SCALAR_MARK = '\x1f';
const FLOW_END = '\x18';

/**
 * A lower bound on the nesting of every point of the text, from the lexer's tokens alone: the open
 * flow brackets plus the open block collections, each counted by its column. A nested block
 * collection starts at a greater column than the one holding it (a sequence that is a mapping's value
 * may share its column, so a block level can be counted once for two), so the bound is never more
 * than the real nesting and never less than half of it. Past `MAX_NESTING` the text is too deep
 * whatever the parser would make of it; within it, the parser's recursion is bounded by twice that.
 */
export function tokensTooDeep(text: string): boolean {
  const blocks: number[] = [];
  let flow = 0;
  let col = 0;
  /** Column where the current line's content, or the node after the last `-` or `?` on it, starts. */
  let keyCol = -1;
  for (const tok of new Lexer().lex(text)) {
    if (tok === DOC_MODE || tok === SCALAR_MARK) continue;
    if (tok === FLOW_END) { flow = 0; continue; }
    if (tok === '---' || tok === '...') { blocks.length = 0; flow = 0; }
    const here = col;
    const nl = tok.lastIndexOf('\n');
    col = nl >= 0 ? tok.length - nl - 1 : col + tok.length;
    if (nl >= 0) { keyCol = -1; continue; }
    const first = tok.charCodeAt(0);
    if (tok.length === 0 || first === 0x20 || first === 0x09 || first === 0x23) continue; // empty, space, tab, comment
    if (flow > 0) {
      if (tok === '[' || tok === '{') { if (++flow + blocks.length > MAX_NESTING) return true; }
      else if (tok === ']' || tok === '}') flow--;
      continue;
    }
    if (tok === '[' || tok === '{') { flow = 1; if (flow + blocks.length > MAX_NESTING) return true; continue; }
    let at = -1;
    if (tok === '-' || tok === '?') { at = here; keyCol = -1; }
    else if (tok === ':') at = keyCol >= 0 ? keyCol : here;
    else if (keyCol < 0) keyCol = here;
    if (at < 0) continue;
    while (blocks.length > 0 && blocks[blocks.length - 1]! > at) blocks.pop();
    if (blocks.length === 0 || blocks[blocks.length - 1]! < at) {
      blocks.push(at);
      if (blocks.length > MAX_NESTING) return true;
    }
  }
  return false;
}

/** Nesting of the syntax tree `yaml`'s parser gives, walked with an explicit stack. */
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
 * The limits known from the text alone: nesting on the lexer's tokens, then the document count and
 * the exact nesting on the parser's tree. Run before `parseAllDocuments` or anything else that
 * recurses over the text.
 */
export function syntaxLimit(text: string): YamlLimitCode | null {
  if (tokensTooDeep(text)) return 'yaml-too-deep';
  let count = 0;
  for (const token of new Parser().parse(text)) {
    if (token.type !== 'document') continue;
    if (++count > MAX_DOCUMENTS) return 'yaml-too-many-documents';
    if (cstTooDeep((token as { value?: Cst }).value)) return 'yaml-too-deep';
  }
  return null;
}

const MERGE_TAG = 'tag:yaml.org,2002:merge';
const isMergeName = (v: unknown): boolean => v === '<<' || (typeof v === 'symbol' && v.description === '<<');

/**
 * Alias cycles and the nesting once aliases are resolved, on the composed nodes of one document and
 * without recursion, so `toJS` only ever runs on an acyclic graph of bounded height. An alias points
 * at the last node before it, in document order, with its anchor, as `yaml` resolves it; a merge key
 * (`<<`, where the schema has one) puts the merged mapping's entries in its own mapping, one level up.
 */
export function nodeLimit(doc: Document.Parsed): YamlLimitCode | null {
  const merges = doc.schema.tags.some((t) => t.tag === MERGE_TAG && t.default);
  const target = new Map<Alias, Node>();
  const anchors = new Map<string, Node>();
  // Document order, as `visit` and `Alias.resolve` walk it: a node, then its items; a pair's key, then its value.
  const walk: unknown[] = [doc.contents];
  while (walk.length > 0) {
    const n = walk.pop();
    if (isPair(n)) { walk.push(n.value, n.key); continue; }
    if (isAlias(n)) { const t = anchors.get(n.source); if (t) target.set(n, t); continue; }
    if (!isNode(n)) continue;
    if (n.anchor) anchors.set(n.anchor, n);
    if (isCollection(n)) for (let i = n.items.length - 1; i >= 0; i--) walk.push(n.items[i]);
  }
  /** A merge pair's value, or the items of a sequence it holds, count one level less. */
  const isMerge = (p: Pair): boolean => merges && isScalar(p.key) && (!p.key.type || p.key.type === 'PLAIN') && isMergeName(p.key.value);
  type Frame = { node: unknown; kids: unknown[]; i: number; h: number; shift: number[] };
  const height = new Map<unknown, number>();
  const open = new Set<unknown>();
  const kidsOf = (n: unknown): { kids: unknown[]; shift: number[] } => {
    if (isAlias(n)) { const t = target.get(n); return { kids: t ? [t] : [], shift: [0] }; }
    if (isPair(n)) {
      if (isMerge(n)) {
        const v = isAlias(n.value) ? target.get(n.value) : n.value;
        if (isSeq(v)) return { kids: v.items, shift: v.items.map(() => -1) };
        return { kids: [n.value], shift: [-1] };
      }
      return { kids: [n.key, n.value], shift: [0, 0] };
    }
    if (isCollection(n)) return { kids: n.items, shift: n.items.map(() => 1) };
    return { kids: [], shift: [] };
  };
  const push = (stack: Frame[], n: unknown) => { open.add(n); stack.push({ node: n, ...kidsOf(n), i: 0, h: isCollection(n) ? 1 : 0 }); };
  const stack: Frame[] = [];
  push(stack, doc.contents);
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.i < top.kids.length) {
      const c = top.kids[top.i];
      const known = height.get(c);
      if (known !== undefined) { top.h = Math.max(top.h, known + top.shift[top.i++]!); continue; }
      if (open.has(c)) return 'yaml-alias-cycle';
      push(stack, c);
      continue;
    }
    stack.pop();
    open.delete(top.node);
    if (top.h > MAX_NESTING) return 'yaml-too-deep';
    height.set(top.node, top.h);
    const parent = stack[stack.length - 1];
    if (parent) parent.h = Math.max(parent.h, top.h + parent.shift[parent.i++]!);
  }
  return null;
}

const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '';

/**
 * `loadYaml` without its last net: may throw. Exported so a test can show that every named limit is
 * found by its own check and never by the net.
 */
export function loadYamlUnguarded(text: string): YamlLoad {
  const syntax = syntaxLimit(text);
  if (syntax !== null) return { ok: false, limit: syntax };
  const parsed = parseAllDocuments(text);
  const docs = Array.isArray(parsed) ? parsed : [parsed];
  const errors = docs.flatMap((doc) => doc.errors);
  // The composer turns its own stack overflow into this error code: it is the net's case, not a parse error.
  if (errors.some((e) => e.code === 'RESOURCE_EXHAUSTION')) throw new RangeError('the yaml composer ran out of stack');
  if (errors[0]) return { ok: false, limit: null, error: firstLine(errors[0]) };
  for (const doc of docs) {
    const limit = nodeLimit(doc);
    if (limit !== null) return { ok: false, limit };
  }
  const values: unknown[] = [];
  for (const doc of docs) {
    try {
      values.push(doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT }) as unknown);
    } catch (e) {
      // Only `yaml`'s own alias budget error is the limit; anything else stays a parse error.
      if (e instanceof ReferenceError && e.message.startsWith('Excessive alias count')) return { ok: false, limit: 'yaml-alias-limit' };
      if (e instanceof RangeError) throw e;
      return { ok: false, limit: null, error: firstLine(e) };
    }
  }
  for (const v of values) {
    const limit = valueLimit(v);
    if (limit !== null) return { ok: false, limit };
  }
  return { ok: true, values };
}

/**
 * Every document of `text`, as plain values, or the first limit it breaks, or the first parse error
 * (`yaml`, pinned exact, words it with a line and column, never a path). Never throws. The checks run
 * in a fixed order, so the same text always gives the same answer: nesting on the lexer's tokens, the
 * document count and the nesting on the syntax tree, then parse errors, then alias cycles and
 * nesting on the composed nodes, then alias expansion, then the nesting of the loaded values. A
 * `RangeError` (a stack overflow) that still escapes them is the fixed `yaml-reader-overflow`, never
 * its machine-dependent text; a test fails if it is ever what catches a case a named limit covers.
 */
export function loadYaml(text: string): YamlLoad {
  try {
    return loadYamlUnguarded(text);
  } catch (e) {
    if (e instanceof RangeError) return { ok: false, limit: 'yaml-reader-overflow' };
    return { ok: false, limit: null, error: firstLine(e) };
  }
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
