import { isAbsolute, resolve } from 'node:path';

/*
 * The Bash tool keeps its working directory between calls, so a relative path in a command is relative to
 * where earlier `cd`s left the shell, not to the run's work directory. This follows `cd`, conservatively:
 * it must never place the shell inside the run when it could be elsewhere. `null` is a directory that
 * cannot be known; relative paths are then read both against the work directory and against the last known
 * directory, carried across calls, until a plain absolute `cd` or the tool's "Shell cwd was reset to" notice
 * says where the shell is.
 *
 * A `cd` is followed only in a plain command: segments joined by `&&` or `;`, each a simple command or a
 * pipeline, with no other shell syntax (see `plainSegments`), and a `cd` with one literal path and no flag,
 * outside any pipeline. Any other command that mentions
 * `cd`, `pushd` or `popd` leaves the directory unknown. Limit: a plain `cd` that fails cannot be seen in
 * the transcript and is taken as done (in `cd a && b`, `b` would not even run).
 */

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', 'eval', 'exec', 'source', '.', 'pushd', 'popd']);

/**
 * The command's segments when it is plain: no `||`, `&` other than in `&&` or a redirection, `(`, `)`, `{`, `}`, backtick, `$(`, `<<`,
 * comment, newline or control keyword outside quotes. A segment may be a pipeline (`|`, `|&`); it is marked `piped`.
 * `>|` is read as a pipe too (the conservative reading). `null` when it is not plain.
 */
function plainSegments(command: string): { text: string; piped: boolean }[] | null {
  const out: { text: string; piped: boolean }[] = [];
  const members: string[] = [];
  let buf = '';
  let piped = false;
  let memberStart = 0; // where the current pipeline member starts in `buf`
  const end = () => { members.push(buf.slice(memberStart)); out.push({ text: buf, piped }); buf = ''; piped = false; memberStart = 0; };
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
    if (c === '&' && next === '&') { end(); i++; continue; }
    if (c === '&' && (next === '>' || buf.endsWith('>') || buf.endsWith('<'))) { buf += c; continue; } // a redirection: `2>&1`, `&>f`
    if (c === ';') { end(); continue; }
    if (c === '|' && next !== '|') { // a pipe, `|` or `|&`: the segment is a pipeline
      piped = true;
      if (buf.endsWith('>')) { buf += '| '; continue; } // `>|`: what follows is a file name, not a command word
      members.push(buf.slice(memberStart));
      buf += '| ';
      memberStart = buf.length;
      if (next === '&') i++;
      continue;
    }
    if ('&|(){}`\n'.includes(c)) return null;
    if (c === '$' && next === '(') return null;
    if (c === '<' && next === '<') return null;
    if (c === '#' && (buf === '' || /\s$/.test(buf))) return null;
    buf += c;
  }
  if (quote !== null) return null;
  end();
  for (const m of members) {
    const first = m.trim().split(/\s+/)[0] ?? '';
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
 * point, and the directory the shell is left in. Where that directory is uncertain (unknown, or a command
 * with other shell syntax that mentions `cd`), a relative path is given in both readings: against the work
 * directory (the old reading) and against the last known directory, so it is outside the run if either is.
 * `last` is the last known directory, carried across calls while `cwd` is unknown.
 */
export function walkCommand(command: string, cwd: string | null, workdir: string | null, guess: (segment: string) => string[], last: string | null = cwd): { paths: string[]; cwd: string | null; last: string | null } {
  const both = (x: string, last: string | null): string[] => {
    const a = fromCwd(x, null, workdir);
    const b = fromCwd(x, last, workdir);
    return a === b ? [a] : [a, b];
  };
  const segments = plainSegments(command);
  if (segments === null) {
    const known = cwd ?? last;
    if (!mentionsCd(command) && cwd !== null) return { paths: guess(command).map((x) => fromCwd(x, cwd, workdir)), cwd, last: cwd };
    return { paths: guess(command).flatMap((x) => both(x, known)), cwd: mentionsCd(command) ? null : cwd, last: known };
  }
  let cur = cwd;
  if (cur !== null) last = cur;
  const paths: string[] = [];
  for (const { text: s, piped } of segments) {
    for (const x of guess(s)) paths.push(...(cur === null ? both(x, last) : [fromCwd(x, cur, workdir)]));
    if (piped) {
      // `cd a && x | y` parses as `cd a && (x | y)`: the `cd` runs in the shell itself, the pipe cannot undo it.
      // A `cd` inside a pipeline runs in a subshell in bash, but zsh runs the last member in the shell itself
      // (`ls | cd a` moves zsh, not bash), so a pipeline that mentions `cd` leaves the directory unknown.
      if (mentionsCd(s)) cur = null;
      continue;
    }
    const target = cdTarget(s, cur);
    if (target !== undefined) {
      // A relative `cd` while unknown keeps it unknown, but moves the last known directory too.
      if (target === null && cur === null && last !== null) last = cdTarget(s, last) ?? last;
      cur = target;
    }
    if (cur !== null) last = cur;
  }
  return { paths, cwd: cur, last };
}

/** The directory a Bash tool result says the shell was put back in: only its last non-empty line counts. */
export function cwdReset(text: string): string | null {
  const last = text.split('\n').map((l) => l.trim()).filter((l) => l !== '').pop() ?? '';
  const m = /^Shell cwd was reset to (\S.*)$/.exec(last);
  return m && isAbsolute(m[1]!) ? m[1]! : null;
}
