import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Outside any checkout: under the OS temp directory. */
export function defaultRunsRoot(): string {
  return join(tmpdir(), 'ugas-benchmark-runs');
}

/** Resolve symlinks of the longest existing ancestor (macOS /var is /private/var). */
export function realish(path: string): string {
  let p = resolve(path);
  const tail: string[] = [];
  while (!existsSync(p)) {
    const parent = dirname(p);
    if (parent === p) break;
    tail.unshift(p.slice(parent.length).replace(/^[\\/]/, ''));
    p = parent;
  }
  return join(realpathSync(p), ...tail);
}

export function isInside(child: string, parent: string): boolean {
  const rel = relative(realish(parent), realish(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The nearest ancestor (or the path itself) that holds `.git`, or null. */
export function gitWorkTree(path: string): string | null {
  let p = realish(path);
  for (;;) {
    if (existsSync(join(p, '.git'))) return p;
    const parent = dirname(p);
    if (parent === p) return null;
    p = parent;
  }
}

export class IsolationError extends Error {
  override name = 'IsolationError';
}

/** Throws unless `dir` is outside this repository and any git working tree, and empty. Creates it when missing. */
export function prepareWorkdir(dir: string): string {
  if (isInside(dir, REPO_ROOT)) throw new IsolationError(`${dir}: inside this repository`);
  const tree = gitWorkTree(dir);
  if (tree !== null) throw new IsolationError(`${dir}: inside the git working tree ${tree}`);
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).length > 0) throw new IsolationError(`${dir}: not empty`);
  return realish(dir);
}
