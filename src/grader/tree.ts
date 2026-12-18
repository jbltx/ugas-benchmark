// A bounded walk over a directory an agent wrote. Agent output is hostile input: nothing here
// follows a symlink, reads a special file, recurses without bound or throws.
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { compareStrings } from './util.ts';

/** Deepest directory level read below the root. */
export const MAX_DEPTH = 32;
/** Most entries read in one tree. */
export const MAX_ENTRIES = 10_000;
/** Largest file read, graded or copied. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;

export type EntryKind = 'file' | 'dir' | 'symlink' | 'other';

export interface TreeEntry {
  /** Relative to the root, `/` separators. */
  rel: string;
  kind: EntryKind;
  size: number;
}

export interface Tree {
  /** Sorted by path. Symlinks and special files are listed, never followed or opened. */
  entries: TreeEntry[];
  /** What could not be read: an unreadable directory, too deep, too many entries. */
  problems: string[];
}

const message = (e: unknown): string => ((e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '');

export function kindOf(path: string): { kind: EntryKind; size: number } | null {
  try {
    const st = lstatSync(path);
    const kind: EntryKind = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    return { kind, size: st.size };
  } catch {
    return null;
  }
}

/** Walk `root` (itself a real directory) breadth-first, without following links. Never throws. */
export function walkTree(root: string): Tree {
  const entries: TreeEntry[] = [];
  const problems: string[] = [];
  const queue: Array<{ rel: string; depth: number }> = [{ rel: '', depth: 0 }];
  while (queue.length > 0) {
    const { rel, depth } = queue.shift()!;
    let names: string[];
    try {
      names = readdirSync(rel ? join(root, rel) : root).sort(compareStrings);
    } catch (e) {
      problems.push(`${rel || '.'}/: cannot be read: ${message(e)}`);
      continue;
    }
    for (const name of names) {
      if (entries.length >= MAX_ENTRIES) {
        problems.push(`more than ${MAX_ENTRIES} entries; the rest is not read`);
        return { entries: entries.sort((a, b) => compareStrings(a.rel, b.rel)), problems };
      }
      const childRel = rel ? `${rel}/${name}` : name;
      const k = kindOf(join(root, childRel));
      if (k === null) { problems.push(`${childRel}: cannot be read`); continue; }
      entries.push({ rel: childRel, ...k });
      if (k.kind !== 'dir') continue;
      if (depth + 1 >= MAX_DEPTH) problems.push(`${childRel}/: deeper than ${MAX_DEPTH} levels; not read`);
      else queue.push({ rel: childRel, depth: depth + 1 });
    }
  }
  return { entries: entries.sort((a, b) => compareStrings(a.rel, b.rel)), problems };
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Decode bytes as UTF-8, or throw on an invalid sequence instead of replacing it. */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    throw new Error('not valid UTF-8');
  }
}
