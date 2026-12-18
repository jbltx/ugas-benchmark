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
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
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
  for (const d of dirs) {
    const key = fold(canonicalPath(d));
    const same = folded.find((o) => o.key === key);
    if (same !== undefined) throw new Error(`${same.path} is the required directory ${d}`);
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

/** Create `dir` and its missing parents one by one, outermost first, recording each in `created` as soon as it exists. */
function makeDirs(dir: string, created: string[], mkdir: (d: string) => void): void {
  const missing: string[] = [];
  for (let d = dir; !existsSync(d); d = dirname(d)) {
    missing.unshift(d);
    if (dirname(d) === d) break;
  }
  for (const d of missing) {
    try {
      mkdir(d);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw e;
    }
    created.push(d);
  }
}

/** Write `text` in full to a fresh temporary file in `dir`, flushed and size-checked; records its path in `temps` once created. */
function writeTemp(dir: string, name: string, text: string, temps: Set<string>): string {
  const bytes = Buffer.from(text, 'utf8');
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx');
  temps.add(temp);
  try {
    writeAll(fd, bytes);
    fsyncSync(fd);
    const size = fstatSync(fd).size;
    if (size !== bytes.length) throw new Error(`${temp} holds ${size} bytes, expected ${bytes.length}`);
  } finally {
    closeSync(fd);
  }
  return temp;
}

/** Filesystem seams for tests. */
export interface PublishFs {
  link?: LinkFn;
  mkdir?: (dir: string) => void;
  unlink?: (path: string) => void;
}

/**
 * Publish every output without ever replacing an existing entry: all or none. Every side effect (a
 * created directory, a temporary file, a published file) is recorded the moment it happens. On any
 * failure, remove the temporary files, the files this call published (checked by inode, so another
 * writer's file is never removed) and the directories it created when empty, then throw. A rollback
 * step that fails does not stop the others; the thrown error names what could not be removed.
 */
export function publishOutputs(outputs: Output[], fs: PublishFs | LinkFn = {}): void {
  const { link = linkSync, mkdir = mkdirSync, unlink = unlinkSync } = typeof fs === 'function' ? { link: fs } : fs;
  const published: { path: string; dev: number; ino: number }[] = [];
  const createdDirs: string[] = [];
  const temps = new Set<string>();
  const removeTemp = (t: string) => {
    try { unlink(t); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    temps.delete(t);
  };
  try {
    for (const { path, text } of outputs) {
      const abs = resolve(path);
      makeDirs(dirname(abs), createdDirs, mkdir);
      const temp = writeTemp(dirname(abs), basename(abs), text, temps);
      const { dev, ino } = lstatSync(temp);
      link(temp, abs);
      published.push({ path: abs, dev, ino });
      removeTemp(temp);
    }
  } catch (e) {
    const left: string[] = [];
    for (const t of temps) {
      try { removeTemp(t); } catch { left.push(t); }
    }
    for (const p of published.reverse()) {
      let st;
      try { st = lstatSync(p.path); } catch { continue; /* already gone */ }
      if (st.dev !== p.dev || st.ino !== p.ino) continue;
      try { unlink(p.path); } catch { left.push(p.path); }
    }
    for (const d of createdDirs.reverse()) {
      try { rmdirSync(d); } catch (re) { if ((re as NodeJS.ErrnoException).code !== 'ENOENT') left.push(d); }
    }
    if (left.length === 0) throw e;
    throw new Error(`${(e as Error).message}; rollback could not remove ${left.join(', ')}`, { cause: e });
  }
}

/**
 * Throw when the paths given on the command line can never be published together, whatever the
 * grade: `out` equal to `replayDir` or one of its ancestors (also by case or normalisation), an
 * existing entry at `out`, or an existing non-directory at `replayDir` or at an ancestor of either.
 * Writes nothing.
 */
export function checkFlagPaths(out: string | undefined, replayDir: string | undefined): void {
  const notDirAbove = (p: string, from: string) => {
    for (let d = from; ; d = dirname(d)) {
      let st;
      try { st = statSync(d); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e; }
      if (st !== undefined) {
        if (!st.isDirectory()) throw new Error(`${d} is not a directory, needed for ${p}`);
        return;
      }
      if (dirname(d) === d) return;
    }
  };
  if (out !== undefined) {
    if (entryExists(out)) throw new Error(`refusing to overwrite ${out}`);
    notDirAbove(out, dirname(resolve(out)));
  }
  if (replayDir !== undefined) notDirAbove(replayDir, resolve(replayDir));
  if (out !== undefined && replayDir !== undefined) {
    const o = fold(canonicalPath(out));
    const r = fold(canonicalPath(replayDir));
    if (o === r) throw new Error(`--out ${out} is the replay directory ${replayDir}`);
    if (r.startsWith(o + sep)) throw new Error(`${replayDir} would be inside the output file ${out}`);
  }
}

/** Check all outputs, then publish them. `dirs` are directories the outputs require, such as the replay directory. */
export function writeOutputs(outputs: Output[], dirs: string[] = [], fs: PublishFs | LinkFn = {}): void {
  checkOutputs(outputs, dirs);
  publishOutputs(outputs, fs);
}
