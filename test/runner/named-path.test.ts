import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { OWNER_FILE, OWNER_TEXT } from '../../src/runner/python-env.ts';
import { namedPath, realish, REPO_ROOT } from '../../src/runner/workdir.ts';

const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
/** Not canonical on purpose: on macOS the temp directory sits behind a symlink. */
const scratch = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); made.push(d); return d; };

/** The base runner's `realish`, copied: `path.resolve`, then the longest existing ancestor resolved. */
function baseRealish(p: string, cwd: string): string {
  p = resolve(cwd, p);
  const tail: string[] = [];
  while (!existsSync(p)) {
    const parent = dirname(p);
    if (parent === p) break;
    // `basename`: the base runner stripped a leading backslash from a name under `/`; that one shape is fixed now.
    tail.unshift(basename(p));
    p = parent;
  }
  return join(realpathSync.native(p), ...tail);
}

// On POSIX a backslash is a file name character, never a separator: `a\` is a directory, `\b` a file, `c\d` missing.
const ALPHABET = ['a', 'b', 'link', 'dlink', 'file', 'missing', '.', '..', '', ...(process.platform === 'win32' ? [] : ['a\\', '\\b', 'c\\d'])];

/** Each directory holds a, b (to depth), file, link (to a directory elsewhere with the same shape) and dlink (dangling). */
function populate(dir: string, depth: number, elsewhere: string): void {
  writeFileSync(join(dir, 'file'), 'f\n');
  if (process.platform !== 'win32') { mkdirSync(join(dir, 'a\\')); writeFileSync(join(dir, '\\b'), 'b\n'); }
  symlinkSync(join(elsewhere, 'gone'), join(dir, 'dlink'));
  if (depth === 0) return;
  for (const n of ['a', 'b']) { mkdirSync(join(dir, n)); populate(join(dir, n), depth - 1, elsewhere); }
  symlinkSync(elsewhere, join(dir, 'link'));
}

/** True when, read as text over the canonical tree, some `..` removes a name that is a symlink to a directory. */
function dotDotAfterLink(canon: string, tokens: string[]): boolean {
  const stack: string[] = [];
  for (const t of tokens) {
    if (t === '' || t === '.') continue;
    if (t !== '..') { stack.push(t); continue; }
    if (stack.length > 0) {
      const p = join(canon, ...stack);
      try { if (lstatSync(p).isSymbolicLink() && statSync(p).isDirectory()) return true; } catch { /* not there */ }
    }
    stack.pop();
  }
  return false;
}

function* paths(max: number): Generator<string[]> {
  const go = function* (prefix: string[]): Generator<string[]> {
    if (prefix.length > 0) yield prefix;
    if (prefix.length === max) return;
    for (const t of ALPHABET) yield* go([...prefix, t]);
  };
  yield* go([]);
}

describe('namedPath and realish keep every path shape as path.resolve read it, except ".." after a symlink', () => {
  it('holds for every path of up to four components over a fixed tree, absolute and relative, with and without a trailing separator', () => {
    const t = scratch('ugas-bench-named-');
    const canon = realpathSync.native(t);
    // The link target: elsewhere/x/target, three levels down, with the same shape, so ".." after it is told apart.
    const target = join(canon, 'elsewhere', 'x', 'target');
    mkdirSync(join(canon, 'tree'));
    mkdirSync(target, { recursive: true });
    populate(target, 2, join(canon, 'elsewhere', 'x', 'target', 'a'));
    populate(join(canon, 'tree'), 3, target);
    const root = join(t, 'tree');
    const croot = join(canon, 'tree');
    let checked = 0;
    let links = 0;
    for (const tokens of paths(4)) {
      for (const trail of ['', '/']) {
        const text = tokens.join('/') + trail;
        const forms: Array<[string, string]> = [[`${root}/${text}`, root]];
        if (tokens[0] !== '') forms.push([text, root]);
        for (const [input, cwd] of forms) {
          checked += 1;
          const named = namedPath(input, cwd);
          const lexical = resolve(`${croot}/${text}`);
          const where = `${input} (cwd ${cwd})`;
          if (!dotDotAfterLink(croot, tokens)) {
            // (a) the same final name as path.resolve, the parents where the base runner resolved them.
            expect(basename(named), where).toBe(basename(lexical));
            expect(dirname(named), where).toBe(baseRealish(dirname(lexical), cwd));
            // realish as the base runner had it.
            expect(realish(input, cwd), where).toBe(baseRealish(lexical, cwd));
          }
          // (b) a path whose text ends on a link never ends on where the link leads.
          const last = tokens.filter((x) => x !== '' && x !== '.').at(-1);
          if (last === 'link' || last === 'dlink') {
            let kind: string = 'absent';
            try { kind = lstatSync(named).isSymbolicLink() ? 'link' : 'followed'; } catch { /* no such link at that depth */ }
            expect(kind, where).not.toBe('followed');
            if (kind === 'link') links += 1;
          }
          // (c) realish is the kernel's reading wherever the kernel can read the whole path.
          // Raw concatenation, not `join`: the kernel sees ".." as typed.
          let kernel: string | null = null;
          try { kernel = realpathSync.native(input.startsWith('/') ? input : `${cwd}/${input}`); } catch { /* not readable whole */ }
          if (kernel !== null) expect(realish(input, cwd), where).toBe(kernel);
        }
      }
    }
    expect(checked).toBeGreaterThan(process.platform === 'win32' ? 20000 : 80000);
    expect(links).toBeGreaterThan(1000);
  }, 300_000);

  it('the lexical shapes one by one', () => {
    const t = scratch('ugas-bench-named-shapes-');
    const c = realpathSync.native(t);
    mkdirSync(join(c, 'a', 'b'), { recursive: true });
    mkdirSync(join(c, 'other', 'child'), { recursive: true });
    symlinkSync(join(c, 'other', 'child'), join(c, 'a', 'link'));
    const cases: Array<[string, string]> = [
      ['a/link/.', join(c, 'a', 'link')], ['a/link/', join(c, 'a', 'link')], ['a/link/./', join(c, 'a', 'link')], ['a/link//', join(c, 'a', 'link')],
      ['a//./b', join(c, 'a', 'b')], ['.', c], ['', c], ['a/b/..', join(c, 'a')], ['a/link/..', join(c, 'other')],
      ['a/link/../child', join(c, 'other', 'child')], ['a/link/b/..', join(c, 'a', 'link')], ['missing/../a/link', join(c, 'a', 'link')],
    ];
    for (const [input, want] of cases) expect(namedPath(input, t), input).toBe(want);
    expect(namedPath('/../..', t)).toBe('/');
  });
});

describe('on Windows both are path.resolve, with every root and separator', () => {
  it('drive letters, both separators, UNC and drive-relative paths are read as path.win32.resolve reads them', () => {
    const cwd = 'C:\\work\\here';
    for (const p of ['C:/solutions/reference', 'C:\\solutions\\reference\\', 'D:\\x/y\\..\\z', '\\\\server\\share\\dir\\.', 'C:rel\\dir', '\\rooted', 'rel/../dir', '', '.']) {
      expect(namedPath(p, cwd, true), p).toBe(win32.resolve(cwd, p));
    }
    expect(namedPath('C:/solutions/reference', cwd, true)).toBe('C:\\solutions\\reference');
  });
});

describe('the consumers that check a final component see the symlink, whatever trails it', () => {
  const cli = (envDir: string) => spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'runner', 'python-env-cli.ts'), '--rebuild', '--python', join(REPO_ROOT, 'no-such-python')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', UGAS_BENCH_PYTHON_ENV: envDir } });
  const snapshot = (d: string) => readdirSync(d, { recursive: true }).map(String).sort().map((f) => [f, readFileSync(join(d, f), 'utf8')]);

  it('bench:python-env --rebuild refuses a symlinked environment and leaves its marked target untouched', () => {
    const t = scratch('ugas-bench-named-env-');
    const target = join(t, 'target');
    mkdirSync(target);
    writeFileSync(join(target, OWNER_FILE), OWNER_TEXT);
    writeFileSync(join(target, 'keep'), 'keep\n');
    symlinkSync(target, join(t, 'link'));
    const before = snapshot(target);
    for (const shape of ['/.', '/', '/./', '//']) {
      const r = cli(join(t, 'link') + shape);
      expect(r.status, shape + r.stderr).toBe(1);
      expect(r.stderr, shape).toContain(`holds no ${OWNER_FILE} marker`);
      expect(snapshot(target), shape).toEqual(before);
      expect(lstatSync(join(t, 'link')).isSymbolicLink()).toBe(true);
    }
  });
});
