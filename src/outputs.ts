// Every file `pnpm grade` writes is published: all are checked together before any is written, none
// replaces an existing directory entry, and a failure leaves none of them behind.
//
// Two layers. The preflight (`checkOutputs`) refuses early and clearly, and is conservative where the
// filesystem may differ: names that differ only by case or Unicode normalisation are refused on every
// filesystem. Publication (`publishOutputs`) is the guarantee: each file is written in full to a
// temporary file, then hard-linked to its destination, which fails when any entry already exists there
// (a file, a directory, a symlink, a dangling symlink or a case alias), also when another process
// created it after the preflight.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { writeAll } from './runner/files.ts';

export interface Output {
  path: string;
  text: string;
}

/** `linkSync`'s shape; a seam for tests. */
export type LinkFn = (existing: string, path: string) => void;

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

/** A comparison key that treats case and Unicode normalisation variants as one name. */
const fold = (p: string) => p.normalize('NFC').toLowerCase();

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * Throw when two outputs may be the same file, when an output would sit inside another output or be
 * an ancestor of a required directory (`dirs`), or when any directory entry exists at an output path.
 * Writes nothing.
 */
export function checkOutputs(outputs: Output[], dirs: string[] = []): void {
  const seen = new Map<string, string>();
  const folded = outputs.map(({ path }) => ({ path, key: fold(canonicalPath(path)) }));
  for (const { path, key } of folded) {
    const other = seen.get(key);
    if (other !== undefined) throw new Error(`${other} and ${path} are the same file, or may be on a case-insensitive filesystem`);
    seen.set(key, path);
  }
  const inner = [...folded, ...dirs.map((d) => ({ path: d, key: fold(canonicalPath(d)) }))];
  for (const outer of folded) {
    for (const o of inner) {
      if (o.key.startsWith(outer.key + sep)) throw new Error(`${o.path} would be inside the output file ${outer.path}`);
    }
  }
  for (const { path } of outputs) {
    if (entryExists(path)) throw new Error(`refusing to overwrite ${path}`);
  }
}

/** Create `dir` and its missing parents one by one; returns those this call created, outermost first. */
function makeDirs(dir: string): string[] {
  const missing: string[] = [];
  for (let d = dir; !existsSync(d); d = dirname(d)) {
    missing.unshift(d);
    if (dirname(d) === d) break;
  }
  const created: string[] = [];
  for (const d of missing) {
    try {
      mkdirSync(d);
      created.push(d);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  return created;
}

/** Write `text` in full to a fresh temporary file in `dir`, flushed and size-checked; returns its path. */
function writeTemp(dir: string, name: string, text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx');
  try {
    writeAll(fd, bytes);
    fsyncSync(fd);
    const size = fstatSync(fd).size;
    if (size !== bytes.length) throw new Error(`${temp} holds ${size} bytes, expected ${bytes.length}`);
  } catch (e) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw e;
  }
  closeSync(fd);
  return temp;
}

/**
 * Publish every output without ever replacing an existing entry: all or none. On any failure, remove
 * the files this call published (checked by inode, so another writer's file is never removed) and the
 * directories it created when empty, then rethrow.
 */
export function publishOutputs(outputs: Output[], link: LinkFn = linkSync): void {
  const published: { path: string; dev: number; ino: number }[] = [];
  const createdDirs: string[] = [];
  try {
    for (const { path, text } of outputs) {
      const abs = resolve(path);
      createdDirs.push(...makeDirs(dirname(abs)));
      const temp = writeTemp(dirname(abs), basename(abs), text);
      try {
        const { dev, ino } = lstatSync(temp);
        link(temp, abs);
        published.push({ path: abs, dev, ino });
      } finally {
        rmSync(temp, { force: true });
      }
    }
  } catch (e) {
    for (const p of published.reverse()) {
      try {
        const st = lstatSync(p.path);
        if (st.dev === p.dev && st.ino === p.ino) unlinkSync(p.path);
      } catch { /* already gone */ }
    }
    for (const d of createdDirs.reverse()) {
      try { rmdirSync(d); } catch { /* not empty or gone */ }
    }
    throw e;
  }
}

/** Check all outputs, then publish them. `dirs` are directories the outputs require, such as the replay directory. */
export function writeOutputs(outputs: Output[], dirs: string[] = [], link: LinkFn = linkSync): void {
  checkOutputs(outputs, dirs);
  publishOutputs(outputs, link);
}
