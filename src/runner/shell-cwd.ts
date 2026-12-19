import { isAbsolute, resolve } from 'node:path';

/*
 * The Bash tool keeps its working directory between calls, so a relative path in a command is relative to
 * where earlier `cd`s left the shell, not to the run's work directory. This follows `cd` in the commands of
 * one run. `null` is a directory that cannot be known from the transcript (a variable or `-` target, `cd`
 * alone or to `~`, `pushd`/`popd`, unbalanced subshells, a heredoc): relative paths then keep the old
 * reading, against the work directory, until an absolute `cd` or a "Shell cwd was reset to" line from the
 * tool says where the shell is. A `cd` that fails cannot be seen in the transcript and is taken as done.
 */

type Piece = { kind: 'seg'; text: string; sep: string } | { kind: 'open' } | { kind: 'close' };

/** The command cut at top-level separators and subshell edges, quotes respected. */
function pieces(command: string): Piece[] {
  const out: Piece[] = [];
  let buf = '';
  let quote: string | null = null;
  let inBacktick = false;
  const flush = (sep: string) => { out.push({ kind: 'seg', text: buf, sep }); buf = ''; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (quote !== null) {
      buf += c;
      if (c === '\\' && quote === '"' && next !== undefined) { buf += next; i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '\\' && next !== undefined) { buf += c + next; i++; continue; }
    if (c === "'" || c === '"') { quote = c; buf += c; continue; }
    if (c === '$' && next === '(') { flush(''); out.push({ kind: 'open' }); i++; continue; }
    if (c === '(') { flush(''); out.push({ kind: 'open' }); continue; }
    if (c === ')') { flush(''); out.push({ kind: 'close' }); continue; }
    if (c === '`') { flush(''); out.push({ kind: inBacktick ? 'close' : 'open' }); inBacktick = !inBacktick; continue; }
    if ((c === '&' || c === '|') && next === c) { flush(c + c); i++; continue; }
    if (c === ';' || c === '\n' || c === '&' || c === '|') { flush(c); continue; }
    buf += c;
  }
  flush('');
  return out;
}

const PLAIN = /^[A-Za-z0-9_./+-]+$/;

/** The directory a segment changes to: `undefined` when it is not a directory change, `null` when the target is unknown. */
function cdTarget(segment: string, cwd: string | null): string | null | undefined {
  const words = segment.trim().replace(/^\{\s+/, '').replace(/\s*\}$/, '').split(/\s+/).filter((w) => w !== '');
  if (words[0] === 'pushd' || words[0] === 'popd') return null;
  if (words[0] !== 'cd') return undefined;
  const args = words.slice(1).filter((w) => w !== '-L' && w !== '-P' && w !== '--');
  if (args.length !== 1) return null; // `cd` alone goes home, two words are not understood
  let t = args[0]!;
  const m = /^(['"])(.*)\1$/.exec(t);
  if (m) t = m[2]!;
  if (t === '-' || !PLAIN.test(t)) return null;
  if (isAbsolute(t)) return resolve(t);
  return cwd === null ? null : resolve(cwd, t); // folded as `cd` does by default (logical, -L)
}

/**
 * A relative path as reached from `cwd`. Unchanged when the shell is in the work directory, or when where it is
 * cannot be known (the old reading, against the work directory). Joined as a string, so `..` is folded later,
 * after symlinks are seen (see `checkAccess`).
 */
export function fromCwd(p: string, cwd: string | null, workdir: string | null): string {
  if (isAbsolute(p) || cwd === null || cwd === workdir) return p;
  return `${cwd}/${p}`;
}

/**
 * The paths `guess` finds in each part of `command`, each relative one read from the directory the shell is in
 * at that point, and the directory the shell is left in. A `cd` inside a subshell, command substitution or
 * pipeline does not outlast it.
 */
export function walkCommand(command: string, cwd: string | null, workdir: string | null, guess: (segment: string) => string[]): { paths: string[]; cwd: string | null } {
  const ps = pieces(command);
  const heredoc = command.includes('<<');
  const stack: Array<string | null> = [];
  let cur = cwd;
  let balanced = true;
  const paths: string[] = [];
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i]!;
    if (p.kind === 'open') { stack.push(cur); continue; }
    if (p.kind === 'close') {
      if (stack.length === 0) { balanced = false; cur = null; } else cur = stack.pop()!;
      continue;
    }
    for (const x of guess(p.text)) paths.push(fromCwd(x, cur, workdir));
    const target = cdTarget(p.text, cur);
    if (target === undefined) continue;
    const prev = ps[i - 1];
    const piped = p.sep === '|' || p.sep === '&' || (prev?.kind === 'seg' && (prev.sep === '|' || prev.sep === '&'));
    if (piped) continue; // runs in its own process
    cur = heredoc ? null : target;
  }
  return { paths, cwd: balanced && stack.length === 0 ? cur : null };
}

/** The directory a Bash tool result says the shell was put back in, if it says so. */
export function cwdReset(text: string): string | null {
  const m = /Shell cwd was reset to (\S[^\n]*?)\s*$/m.exec(text);
  return m && isAbsolute(m[1]!) ? m[1]! : null;
}
