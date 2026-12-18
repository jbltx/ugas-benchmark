// Every file `pnpm grade` writes is published: all are checked together before any is written, and none
// overwrites an existing file.
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { writeAtomic } from './runner/files.ts';

export interface Output {
  path: string;
  text: string;
}

/** `path` with its parent resolved through `..` and symlinks, as far as the parent exists. */
export function canonicalPath(path: string): string {
  const abs = resolve(path);
  let dir = dirname(abs);
  const rest: string[] = [basename(abs)];
  while (!existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) break;
    rest.unshift(basename(dir));
    dir = up;
  }
  return join(realpathSync(dir), ...rest);
}

/** Throw when two outputs resolve to the same file or one already exists. Writes nothing. */
export function checkOutputs(outputs: Output[]): void {
  const seen = new Map<string, string>();
  for (const { path } of outputs) {
    const real = canonicalPath(path);
    const other = seen.get(real);
    if (other !== undefined) throw new Error(`${other} and ${path} are the same file`);
    seen.set(real, path);
    if (existsSync(path)) throw new Error(`refusing to overwrite ${path}`);
  }
}

/** Check all outputs, then write each atomically, creating parent directories. */
export function writeOutputs(outputs: Output[]): void {
  checkOutputs(outputs);
  for (const { path, text } of outputs) {
    mkdirSync(dirname(resolve(path)), { recursive: true });
    writeAtomic(path, text);
  }
}
