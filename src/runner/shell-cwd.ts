import { isAbsolute, resolve } from 'node:path';

/*
 * The Bash tool keeps its working directory between calls, so a relative path in a command is relative to
 * where earlier `cd`s left the shell, not to the run's work directory. This follows `cd`, conservatively:
 * it must never place the shell inside the run when it could be elsewhere. `null` is a directory that
 * cannot be known; relative paths then keep the old reading, against the work directory, until a plain
 * absolute `cd` or the tool's "Shell cwd was reset to" notice says where the shell is.
 *
 * A `cd` is followed only in a plain command: segments joined by `&&` or `;`, with no other shell syntax
 * (see `plainSegments`), and a `cd` with one literal path and no flag. Any other command that mentions
 * `cd`, `pushd` or `popd` leaves the directory unknown. Limit: a plain `cd` that fails cannot be seen in
 * the transcript and is taken as done (in `cd a && b`, `b` would not even run).
 */

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', 'eval', 'exec', 'source', '.', 'pushd', 'popd']);

/**
 * The command's segments when it is plain: no `||`, `&` other than in `&&` or a redirection, `|`, `(`, `)`, `{`, `}`, backtick, `$(`, `<<`,
 * comment, newline or control keyword outside quotes. `null` when it is not plain.
 */
function plainSegments(command: string): string[] | null {
  const out: string[] = [];
  let buf = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (quote !== null) {
      buf += c;
      if (c === '\\' && quote === '"' && next !== undefined) { buf += next; i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '\\' && next !== undefined) { if (next === '\n') return null; buf += c + next; i++; continue; }
    if (c === "'" || c === '"') { quote = c; buf += c; continue; }
    if (c === '&' && next === '&') { out.push(buf); buf = ''; i++; continue; }
    if (c === '&' && (next === '>' || buf.endsWith('>') || buf.endsWith('<'))) { buf += c; continue; } // a redirection: `2>&1`, `&>f`
    if (c === ';') { out.push(buf); buf = ''; continue; }
    if ('&|(){}`\n'.includes(c)) return null;
    if (c === '$' && next === '(') return null;
    if (c === '<' && next === '<') return null;
    if (c === '#' && (buf === '' || /\s$/.test(buf))) return null;
    buf += c;
  }
  if (quote !== null) return null;
  out.push(buf);
  for (const s of out) {
    const first = s.trim().split(/\s+/)[0] ?? '';
    if (KEYWORDS.has(first)) return null;
  }
  return out;
}

/** Whether the command names `cd`, `pushd` or `popd` as a word outside quotes. */
function mentionsCd(command: string): boolean {
  const unquoted = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, ' ');
  return /(^|[^\w.\/-])(cd|pushd|popd)(?![\w.\/-])/.test(unquoted);
}

const LITERAL = /^[A-Za-z0-9_./+][A-Za-z0-9_./+-]*$/;

/** The directory a plain segment changes to: `undefined` when it is not a `cd`, `null` when the target is unknown. */
function cdTarget(segment: string, cwd: string | null): string | null | undefined {
  const words = segment.trim().split(/\s+/).filter((w) => w !== '');
  if (words[0] !== 'cd') return undefined;
  if (words.length !== 2) return null; // `cd` alone goes home; flags such as -P or several words are not followed
  const t = words[1]!;
  if (!LITERAL.test(t)) return null; // quotes, `$`, `~`, `-`, globs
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
 * The paths `guess` finds in `command`, each relative one read from the directory the shell is in at that
 * point, and the directory the shell is left in.
 */
export function walkCommand(command: string, cwd: string | null, workdir: string | null, guess: (segment: string) => string[]): { paths: string[]; cwd: string | null } {
  const segments = plainSegments(command);
  if (segments === null) {
    const paths = guess(command).map((x) => fromCwd(x, cwd, workdir));
    return { paths, cwd: mentionsCd(command) ? null : cwd };
  }
  let cur = cwd;
  const paths: string[] = [];
  for (const s of segments) {
    for (const x of guess(s)) paths.push(fromCwd(x, cur, workdir));
    const target = cdTarget(s, cur);
    if (target !== undefined) cur = target;
  }
  return { paths, cwd: cur };
}

/** The directory a Bash tool result says the shell was put back in: only its last non-empty line counts. */
export function cwdReset(text: string): string | null {
  const last = text.split('\n').map((l) => l.trim()).filter((l) => l !== '').pop() ?? '';
  const m = /^Shell cwd was reset to (\S.*)$/.exec(last);
  return m && isAbsolute(m[1]!) ? m[1]! : null;
}
