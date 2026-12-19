// Texts past each named YAML limit, shared by the limit tests and the child process that reads them
// with a small and a default stack.
import { MAX_DOCUMENTS, MAX_NESTING, type YamlLimitCode } from '../../../src/grader/yaml.ts';

/** A flow sequence nested `n` levels: `[[[...]]]`. */
export const flow = (n: number) => '['.repeat(n) + ']'.repeat(n);
/** A block mapping nested `n` levels. */
export const block = (n: number) => Array.from({ length: n }, (_, i) => `${'  '.repeat(i)}k${i}:`).join('\n') + ' x\n';
/** Compact block sequences nested `n` levels on one line. */
export const compact = (n: number) => `${'- '.repeat(n)}x\n`;
/** Each anchor holds nine aliases of the one before it: 9^10 nodes once expanded. */
export function laughs(): string {
  let s = 'a0: &a0 [x, x, x, x, x, x, x, x, x]\n';
  for (let i = 1; i < 10; i++) s += `a${i}: &a${i} [${Array(9).fill(`*a${i - 1}`).join(', ')}]\n`;
  return s;
}
/** Each anchor nests the one before it 60 levels down: within the limit as written, far past it once aliases resolve. */
export function aliasDepth(): string {
  let s = `a0: &a0 ${flow(60)}\n`;
  for (let i = 1; i < 5; i++) s += `a${i}: &a${i} ${'['.repeat(60)}*a${i - 1}${']'.repeat(60)}\n`;
  return s;
}

/** Mappings whose values are sequences at the same column: two levels for each column, `n` columns. */
export const sharedColumns = (n: number) => 'k:\n' + Array.from({ length: n }, (_, i) => `${'  '.repeat(i)}- k${i}:`).join('\n') + ' x\n';

export const LIMIT_CASES: Array<[string, string, YamlLimitCode]> = [
  ['flow far past', flow(100_000), 'yaml-too-deep'],
  ['compact far past', compact(100_000), 'yaml-too-deep'],
  // The parser closes each block level by calling itself: this one overflowed it before any check ran.
  ['compact far past, then a sibling', `${'- '.repeat(10_000)}x\n- y\n`, 'yaml-too-deep'],
  ['block one past', block(MAX_NESTING + 1), 'yaml-too-deep'],
  // As deep as the token bound lets through to the parser: twice the limit.
  ['sequences sharing their mapping column', sharedColumns(MAX_NESTING - 1), 'yaml-too-deep'],
  // A value that reads like a document marker reset the old token bound at every level.
  ['marker-like values at every level, then a sibling', Array.from({ length: 600 }, (_, i) => `${' '.repeat(i)}a: ---\n${' '.repeat(i)}k:\n`).join('') + 'z: 1\n', 'yaml-too-deep'],
  // Empty keys on one line nest block mappings at the same column, so no column grows.
  ['empty keys on one line, then a document', `a: ${': '.repeat(5000)}\n---\n`, 'yaml-too-deep'],
  ['empty keys on many lines at column 0, then a document', `${'a: :\n'.repeat(5000)}---\n`, 'yaml-too-deep'],
  ['flow in a later document', `a: ${flow(100_000)}\n---\nb: 1\n`, 'yaml-too-deep'],
  ['aliases nest too deep', aliasDepth(), 'yaml-too-deep'],
  ['too many documents', '---\na: 1\n'.repeat(MAX_DOCUMENTS + 1), 'yaml-too-many-documents'],
  ['alias budget', laughs(), 'yaml-alias-limit'],
  ['alias cycle', 'a: &a [ *a ]\n', 'yaml-alias-cycle'],
  // `toJS` followed this merge alias into itself before any cycle check ran.
  ['merge key cycle', '%YAML 1.1\n---\na: &a {x: 1, <<: *a}\n', 'yaml-alias-cycle'],
  ['merge key cycle through a sequence', '%YAML 1.1\n---\na: &a {x: 1, <<: [*a]}\n', 'yaml-alias-cycle'],
];

/** Texts at each limit, read in full. */
export const WITHIN_CASES: Array<[string, string]> = [
  ['flow at the limit', flow(MAX_NESTING)],
  ['block at the limit', block(MAX_NESTING)],
  ['compact at the limit', compact(MAX_NESTING)],
  ['sequences sharing their mapping column at the limit', sharedColumns((MAX_NESTING - 2) / 2)],
  ['documents at the limit', '---\na: 1\n'.repeat(MAX_DOCUMENTS)],
  ['merge key', '%YAML 1.1\n---\nb: &b {x: 1}\nc:\n  <<: *b\n'],
];
