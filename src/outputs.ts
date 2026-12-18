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
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { writeAll } from './runner/files.ts';

export interface Output {
  /** The destination; made canonical with `canonical` before any check or write. */
  path: string;
  text: string;
  /** The path as the user typed it, for messages; defaults to `path`. */
  label?: string;
}

/** `linkSync`'s shape; a seam for tests. */
export type LinkFn = (existing: string, path: string) => void;

export type EntryKind = 'missing' | 'file' | 'directory' | 'other';

export interface Canonical {
  /** The path as given, for messages. */
  input: string;
  /** Absolute, every existing component resolved through symlinks, `..` applied to the real path reached so far. */
  path: string;
  /** What is at the final component. */
  kind: EntryKind;
}

const code = (e: unknown) => (e as NodeJS.ErrnoException).code;

/**
 * The one place a path given by the user becomes a filesystem path. Walks `input` one component at a
 * time from the root, as the filesystem does: `..` is applied to the real path reached so far, never
 * lexically; an existing symlink is followed. Refuses a dangling symlink at any component, an existing
 * non-directory with components after it, and `.` or `..` after the first missing component (they have
 * no meaning before the directories exist). Everything after the first missing component is appended
 * as plain names.
 */
export function canonical(input: string, cwd: string = process.cwd()): Canonical {
  if (input === '') throw new Error('empty path');
  const parts = input.split(sep).filter((c) => c !== '');
  let cur = isAbsolute(input) ? sep : realpathSync(cwd);
  let missing = false;
  for (let i = 0; i < parts.length; i += 1) {
    const c = parts[i];
    const last = i === parts.length - 1;
    if (missing) {
      if (c === '.' || c === '..') throw new Error(`${input}: "${c}" after a missing directory has no meaning yet`);
      cur = join(cur, c);
      continue;
    }
    if (c === '.') continue;
    if (c === '..') { cur = dirname(cur); continue; }
    const next = join(cur, c);
    let st;
    try { st = lstatSync(next); } catch (e) {
      if (code(e) !== 'ENOENT') throw e;
      missing = true;
      cur = next;
      continue;
    }
    if (st.isSymbolicLink()) {
      try { cur = realpathSync(next); } catch (e) {
        if (code(e) === 'ENOENT') throw new Error(`${input}: ${next} is a dangling symlink`);
        throw e;
      }
      st = statSync(cur);
    } else cur = next;
    if (!last && !st.isDirectory()) throw new Error(`${input}: ${cur} is not a directory`);
  }
  if (missing) return { input, path: cur, kind: 'missing' };
  const st = statSync(cur);
  return { input, path: cur, kind: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other' };
}

/** A comparison key that treats case and Unicode normalisation variants as one name. */
const fold = (p: string) => p.normalize('NFC').toLowerCase();

/**
 * Throw when two outputs may be the same file, when an output would sit inside another output or be
 * an ancestor of a required directory (`dirs`), or when any directory entry exists at an output path.
 * Writes nothing.
 */
export function checkOutputs(outputs: Output[], dirs: string[] = []): void {
  const seen = new Map<string, string>();
  const folded = outputs.map((o) => {
    const c = canonical(o.path);
    return { path: o.label ?? o.path, kind: c.kind, key: fold(c.path) };
  });
  for (const { path, key } of folded) {
    const other = seen.get(key);
    if (other !== undefined) throw new Error(`${other} and ${path} are the same file, or may be on a case-insensitive filesystem`);
    seen.set(key, path);
  }
  const dirKeys = dirs.map((d) => ({ path: d, key: fold(canonical(d).path) }));
  for (const { path: d, key } of dirKeys) {
    const same = folded.find((o) => o.key === key);
    if (same !== undefined) throw new Error(`${same.path} is the required directory ${d}`);
  }
  const inner = [...folded, ...dirKeys];
  for (const outer of folded) {
    for (const o of inner) {
      if (o.key.startsWith(outer.key + sep)) throw new Error(`${o.path} would be inside the output file ${outer.path}`);
    }
  }
  for (const { path, kind } of folded) {
    if (kind !== 'missing') throw new Error(`refusing to overwrite ${path}`);
  }
}

/**
 * Create the canonical directory `dir` and its missing parents one by one, outermost first, recording
 * each in `created` as soon as it exists. `lstatSync` only asks whether an entry exists: `canonical`
 * already resolved every existing component, so none of these names is a symlink.
 */
function makeDirs(dir: string, created: string[], mkdir: (d: string) => void): void {
  const missing: string[] = [];
  for (let d = dir; ; d = dirname(d)) {
    try { lstatSync(d); break; } catch (e) { if (code(e) !== 'ENOENT') throw e; }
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
      const abs = canonical(path).path;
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
 * existing entry at `out`, or an existing non-directory at `replayDir`. Both come from `canonical`,
 * which already refused a dangling symlink or a non-directory on the way. Writes nothing.
 */
export function checkFlagPaths(out: Canonical | undefined, replayDir: Canonical | undefined): void {
  if (out !== undefined && out.kind !== 'missing') throw new Error(`refusing to overwrite ${out.input}`);
  if (replayDir !== undefined && replayDir.kind !== 'missing' && replayDir.kind !== 'directory') throw new Error(`${replayDir.input} is not a directory`);
  if (out !== undefined && replayDir !== undefined) {
    const o = fold(out.path);
    const r = fold(replayDir.path);
    if (o === r) throw new Error(`--out ${out.input} is the replay directory ${replayDir.input}`);
    if (r.startsWith(o + sep)) throw new Error(`${replayDir.input} would be inside the output file ${out.input}`);
  }
}

/** Check all outputs, then publish them. `dirs` are directories the outputs require, such as the replay directory. */
export function writeOutputs(outputs: Output[], dirs: string[] = [], fs: PublishFs | LinkFn = {}): void {
  checkOutputs(outputs, dirs);
  publishOutputs(outputs, fs);
}
