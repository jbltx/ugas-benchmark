import { afterEach, describe, expect, it, vi } from 'vitest';
import { gradeStatic, loadDocuments } from '../../src/grader/index.ts';
import { JSON_TOO_DEEP, jsonTooDeep, limitFailure, loadYaml, MAX_ALIAS_COUNT, MAX_DOCUMENTS, MAX_NESTING } from '../../src/grader/yaml.ts';
import { parseStream } from '../../src/runner/claude-code.ts';
import { schemaVersions } from '../../src/runner/protocol.ts';
import { cleanup, makeSolution, poisonFiles } from './fixtures.ts';

afterEach(cleanup);
// Large inputs on purpose: a slow CI machine needs more than the default 5 seconds.
vi.setConfig({ testTimeout: 60_000 });

/** A flow sequence nested `n` levels: `[[[...]]]`. */
const flow = (n: number) => '['.repeat(n) + ']'.repeat(n);
/** A block mapping nested `n` levels. */
const block = (n: number) => Array.from({ length: n }, (_, i) => `${'  '.repeat(i)}k${i}:`).join('\n') + ' x\n';
/** Compact block sequences nested `n` levels on one line. */
const compact = (n: number) => `${'- '.repeat(n)}x\n`;
/** Each anchor holds nine aliases of the one before it: 9^10 nodes once expanded. */
function laughs(): string {
  let s = 'a0: &a0 [x, x, x, x, x, x, x, x, x]\n';
  for (let i = 1; i < 10; i++) s += `a${i}: &a${i} [${Array(9).fill(`*a${i - 1}`).join(', ')}]\n`;
  return s;
}
/** Each anchor nests the one before it 60 levels down: within the limit as written, far past it once aliases resolve. */
function aliasDepth(): string {
  let s = `a0: &a0 ${flow(60)}\n`;
  for (let i = 1; i < 5; i++) s += `a${i}: &a${i} ${'['.repeat(60)}*a${i - 1}${']'.repeat(60)}\n`;
  return s;
}

describe('YAML limits', () => {
  it('states the limits', () => {
    expect({ MAX_NESTING, MAX_DOCUMENTS, MAX_ALIAS_COUNT }).toEqual({ MAX_NESTING: 64, MAX_DOCUMENTS: 100, MAX_ALIAS_COUNT: 1000 });
  });

  it('reads nesting up to the limit and refuses one level more, in flow, block and compact form', () => {
    for (const make of [flow, block, compact]) {
      expect(loadYaml(make(MAX_NESTING)).ok, make.name).toBe(true);
      expect(loadYaml(make(MAX_NESTING + 1)), make.name).toEqual({ ok: false, limit: 'yaml-too-deep' });
    }
  });

  it('refuses nesting far past any stack the same way, without a throw', () => {
    for (const text of [flow(100_000), compact(100_000), `a: ${flow(100_000)}\n---\nb: 1\n`]) {
      expect(loadYaml(text)).toEqual({ ok: false, limit: 'yaml-too-deep' });
    }
  });

  it('refuses nesting that only aliases make too deep', () => {
    expect(loadYaml(aliasDepth())).toEqual({ ok: false, limit: 'yaml-too-deep' });
  });

  it('refuses more documents than the limit', () => {
    expect(loadYaml('---\na: 1\n'.repeat(MAX_DOCUMENTS)).ok).toBe(true);
    expect(loadYaml('---\na: 1\n'.repeat(MAX_DOCUMENTS + 1))).toEqual({ ok: false, limit: 'yaml-too-many-documents' });
    expect(loadYaml('---\n'.repeat(100_000))).toEqual({ ok: false, limit: 'yaml-too-many-documents' });
  });

  it('refuses aliases that expand past the alias budget, and a cycle', () => {
    expect(loadYaml(laughs())).toEqual({ ok: false, limit: 'yaml-alias-limit' });
    expect(loadYaml('a: &a [ *a ]\n')).toEqual({ ok: false, limit: 'yaml-alias-cycle' });
    expect(loadYaml('a: &a [1, 2]\nb: [*a, *a]\n')).toEqual({ ok: true, values: [{ a: [1, 2], b: [[1, 2], [1, 2]] }] });
  });

  it('keeps merge keys as the YAML version says, under the same alias budget', () => {
    expect(loadYaml('b: &b {x: 1}\nc:\n  <<: *b\n')).toEqual({ ok: true, values: [{ b: { x: 1 }, c: { '<<': { x: 1 } } }] });
    expect(loadYaml('%YAML 1.1\n---\nb: &b {x: 1}\nc:\n  <<: *b\n')).toEqual({ ok: true, values: [{ b: { x: 1 }, c: { x: 1 } }] });
    expect(loadYaml(`%YAML 1.1\n---\n${laughs()}m:\n  <<: *a9\n`)).toEqual({ ok: false, limit: 'yaml-alias-limit' });
  });

  it('keeps a parse error as before', () => {
    expect(loadYaml('a: [\n')).toMatchObject({ ok: false, limit: null });
    expect(loadYaml('a: *b\n')).toEqual({ ok: false, limit: null, error: 'Unresolved alias (the anchor must be set before the alias): b' });
  });

  it('counts JSON nesting outside strings only', () => {
    expect(jsonTooDeep(flow(MAX_NESTING))).toBe(false);
    expect(jsonTooDeep(flow(MAX_NESTING + 1))).toBe(true);
    expect(jsonTooDeep(JSON.stringify({ s: '['.repeat(1000), t: '"\\[' }))).toBe(false);
  });
});

describe('files stage with a file past a limit', () => {
  const target = { pack: 'poison', entities: [] };
  const cases: Array<[string, string, Parameters<typeof limitFailure>[0]]> = [
    ['deep.yaml', `a: ${flow(100_000)}\n`, 'yaml-too-deep'],
    ['docs.yaml', '---\na: 1\n'.repeat(MAX_DOCUMENTS + 1), 'yaml-too-many-documents'],
    ['laughs.yaml', laughs(), 'yaml-alias-limit'],
    ['cycle.yaml', 'a: &a [ *a ]\n', 'yaml-alias-cycle'],
    ['aliasdeep.yaml', aliasDepth(), 'yaml-too-deep'],
  ];
  for (const [name, text, code] of cases) {
    it(`${name}: fails the files stage with ${code}, the same bytes every time`, () => {
      const root = makeSolution({ ...poisonFiles(), [name]: text });
      const failure = `poison/entities/${name}: ${limitFailure(code)}`;
      expect(loadDocuments(root, 'poison').failures).toEqual([failure]);
      const a = gradeStatic(target, root);
      expect(a.stages.files).toEqual({ status: 'fail', failures: [failure] });
      expect(a.stages.schema.status).toBe('not_run');
      expect(JSON.stringify(gradeStatic(target, root))).toBe(JSON.stringify(a));
    });
  }
});

describe('runner reads with the same limits', () => {
  it('schema versions skip a file past a limit with a fixed note', () => {
    const root = makeSolution({ 'a.yaml': '$schema: https://ugas.jbltx.com/v9.9.9/schemas/tag.json\n', 'deep.yaml': `$schema: x\nb: ${flow(100_000)}\n` });
    const notes: string[] = [];
    expect(schemaVersions(root, notes)).toEqual(['v9.9.9']);
    expect(notes).toEqual([`schema versions: poison/entities/deep.yaml: ${limitFailure('yaml-too-deep')}`]);
  });

  it('a transcript line nested past the limit is unverified, not parsed', () => {
    const deep = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] }, x: JSON.parse(flow(MAX_NESTING)) });
    const ok = JSON.stringify({ type: 'result', subtype: 'success' });
    const p = parseStream([deep, ok].join('\n'), null);
    expect(p.unverified).toEqual([`transcript line 1: ${JSON_TOO_DEEP}`]);
  });
});
