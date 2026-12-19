import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveAgentBin, runnerPath } from '../../src/runner/claude-code.ts';
import { preflight } from '../../src/runner/preflight.ts';
import { prepareSandbox } from '../../src/runner/sandbox.ts';
import { runnerPaths } from '../../src/runner/user-paths.ts';
import { defaultEnvDir, OWNER_FILE, OWNER_TEXT } from '../../src/runner/python-env.ts';
import { contains } from '../../src/paths.ts';
import { forbiddenRoot, realish, REPO_ROOT } from '../../src/runner/workdir.ts';

const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
/** Not canonical on purpose: on macOS the temp directory sits behind a symlink. */
const scratch = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); made.push(d); return d; };
const stub = (path: string) => { writeFileSync(path, '#!/bin/sh\necho stub 0.0.0\n'); chmodSync(path, 0o755); };

/** `<runs>/bin` a symlink to an outside directory holding an executable named like the agent binary. */
function linkedBin(): { t: string; runs: string; outside: string } {
  const t = scratch('ugas-bench-forbidden-');
  const runs = join(t, 'runs');
  const outside = join(t, 'outside');
  mkdirSync(runs);
  mkdirSync(outside);
  stub(join(outside, 'claude'));
  symlinkSync(outside, join(runs, 'bin'));
  return { t, runs, outside };
}

describe('a symlink inside a forbidden root never selects the agent binary or a PATH entry (review round 3, finding 1)', () => {
  it('--claude-bin through <runs>/bin, a symlink to an outside directory, is refused', () => {
    const { runs } = linkedBin();
    expect(() => resolveAgentBin(join(runs, 'bin', 'claude'), '', [runs])).toThrow(/lies inside/);
    expect(() => resolveAgentBin(join(runs, 'bin', '.', 'claude'), '', [runs])).toThrow(/lies inside/);
  });

  it('the same binary found through PATH is not found: the entry is dropped', () => {
    const { runs } = linkedBin();
    expect(runnerPath(join(runs, 'bin'), [runs])).toBe('');
    expect(runnerPath(`${join(runs, 'bin')}/`, [runs])).toBe('');
    expect(() => resolveAgentBin('claude', join(runs, 'bin'), [runs])).toThrow(/not on PATH/);
  });

  it('a root given through a symlink is compared in every form, and an entry after a symlinked ".." still counts where the text puts it', () => {
    const { t, runs, outside } = linkedBin();
    // The root itself named through a link: the lexical form and the real form are both forbidden.
    symlinkSync(runs, join(t, 'runs-link'));
    expect(() => resolveAgentBin(join(runs, 'bin', 'claude'), '', [join(t, 'runs-link')])).toThrow(/lies inside/);
    expect(() => resolveAgentBin(join(t, 'runs-link', 'bin', 'claude'), '', [runs])).toThrow(/lies inside/);
    // `<runs>/L/../bin`, L a link elsewhere: the base runner read it as `<runs>/bin`, refused, and still refuses it.
    mkdirSync(join(t, 'elsewhere', 'deep'), { recursive: true });
    symlinkSync(join(t, 'elsewhere', 'deep'), join(runs, 'L'));
    expect(() => resolveAgentBin(join(runs, 'L', '..', 'bin', 'claude'), '', [runs])).toThrow(/lies inside/);
    expect(runnerPath(join(runs, 'L', '..', 'bin'), [runs])).toBe('');
    // Outside under every reading: still accepted, as before.
    expect(resolveAgentBin(join(outside, 'claude'), '', [runs])).toBe(realpathSync.native(join(outside, 'claude')));
    expect(resolveAgentBin('claude', outside, [runs])).toBe(realpathSync.native(join(outside, 'claude')));
  });

  it('preflight reports the claude binary as not usable, by --claude-bin and through PATH', async () => {
    const { runs } = linkedBin();
    const badEnv = () => ({ ok: false, problems: ['test'], python: null, info: null }) as never;
    const offline = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    const saved = process.env.PATH;
    try {
      const byFlag = await preflight({ platform: 'linux', checkEnv: badEnv, claudeBin: join(runs, 'bin', 'claude'), pythonEnv: join(runs, 'env'), runsDir: runs, fetchImpl: offline });
      const item = byFlag.find((i) => i.name === 'claude binary')!;
      expect(item.ok).toBe(false);
      expect(item.detail).toMatch(/lies inside/);
      process.env.PATH = `${join(runs, 'bin')}${delimiter}${saved ?? ''}`;
      const byPath = await preflight({ platform: 'linux', checkEnv: badEnv, claudeBin: 'claude', pythonEnv: join(runs, 'env'), runsDir: runs, fetchImpl: offline });
      const found = byPath.find((i) => i.name === 'claude binary')!;
      // Not the stub: either no claude at all on the rest of PATH, or a real one elsewhere.
      expect(found.detail).not.toContain('stub');
    } finally {
      process.env.PATH = saved;
    }
  });

  it('the bench CLI refuses it too, given by --claude-bin and found through PATH', () => {
    const { t, runs } = linkedBin();
    const env = { HOME: join(t, 'home'), XDG_CACHE_HOME: join(t, 'xdg'), UGAS_BENCH_PYTHON_ENV: join(t, 'env') };
    const bench = (args: string[], path: string) => spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'runner', 'cli.ts'), 'preflight', '--runs-dir', runs, ...args], { encoding: 'utf8', env: { ...env, PATH: path }, timeout: 60_000 });
    const byFlag = bench(['--claude-bin', join(runs, 'bin', 'claude')], process.env.PATH ?? '');
    expect(byFlag.stdout).toMatch(/FAIL claude binary: not usable: .*lies inside/);
    expect(byFlag.stdout).not.toContain('stub 0.0.0');
    const byPath = bench([], `${join(runs, 'bin')}${delimiter}/usr/bin${delimiter}/bin`);
    expect(byPath.stdout).toMatch(/FAIL claude binary: not usable: claude is not on PATH/);
    expect(byPath.stdout).not.toContain('stub 0.0.0');
  }, 120_000);
});

describe('a symlink in the runs directory never selects the Python environment', () => {
  it('UGAS_BENCH_PYTHON_ENV through <runs>/bin, a symlink to an outside directory, is refused before any Python starts', async () => {
    const { t, runs, outside } = linkedBin();
    mkdirSync(join(outside, 'env'));
    const p = runnerPaths({ runsDir: runs, out: join(t, 'out'), env: { UGAS_BENCH_PYTHON_ENV: join(runs, 'bin', 'env') } });
    expect(p.envDir).toBe(realpathSync.native(join(outside, 'env')));
    const r = await prepareSandbox({ claudeBin: realpathSync.native(join(outside, 'claude')), envDir: p.envDir, protect: [], runsRoot: p.runsRoot, outRoot: p.outRoot, network: 'open', lexical: p.lexical });
    expect(r.setup).toBeNull();
    expect(r.problems.join('; ')).toMatch(/Python environment .* lies inside/);
    // Outside under every reading: no such problem.
    const ok = runnerPaths({ runsDir: runs, out: join(t, 'out'), env: { UGAS_BENCH_PYTHON_ENV: join(outside, 'env') } });
    const r2 = await prepareSandbox({ claudeBin: realpathSync.native(join(outside, 'claude')), envDir: ok.envDir, protect: [], runsRoot: ok.runsRoot, outRoot: ok.outRoot, network: 'open', lexical: ok.lexical });
    expect(r2.problems.join('; ')).not.toMatch(/Python environment .* lies inside/);
  });
});

describe('only the platform separator is a separator (review round 3, finding 2)', () => {
  it('HOME and XDG_CACHE_HOME ending in a backslash name the directory join named, on the macOS and Linux code paths', () => {
    if (process.platform === 'win32') return;
    const t = realpathSync.native(scratch('ugas-bench-backslash-'));
    for (const home of [join(t, 'cache\\'), join(t, 'ca\\che'), join(t, '\\h'), `${join(t, 'h')}/`]) {
      expect(defaultEnvDir({}, 'darwin', home), home).toBe(join(home, 'Library', 'Caches', 'ugas-benchmark', 'python-env'));
      expect(defaultEnvDir({}, 'linux', home), home).toBe(join(home, '.cache', 'ugas-benchmark', 'python-env'));
      expect(defaultEnvDir({ XDG_CACHE_HOME: home }, 'linux', '/h'), home).toBe(join(home, 'ugas-benchmark', 'python-env'));
    }
    expect(defaultEnvDir({ XDG_CACHE_HOME: join(t, 'cache\\') }, 'linux', '/h')).toBe(`${t}/cache\\/ugas-benchmark/python-env`);
  });

  it('bench:python-env --rebuild removes nothing when the default environment names a different directory than before', () => {
    if (process.platform === 'win32') return;
    const t = scratch('ugas-bench-backslash-rebuild-');
    const snapshot = (d: string) => readdirSync(d, { recursive: true }).map(String).sort().map((f) => [f, lstatSync(join(d, f)).isFile() ? readFileSync(join(d, f), 'utf8') : 'dir']);
    // A marked environment where stripping the backslash would have pointed: HOME `<t>/cache\` must never reach `<t>/cache`.
    for (const [key, sub] of [['HOME', process.platform === 'darwin' ? join('Library', 'Caches', 'ugas-benchmark', 'python-env') : join('.cache', 'ugas-benchmark', 'python-env')], ['XDG_CACHE_HOME', join('ugas-benchmark', 'python-env')]] as const) {
      const decoy = join(t, key, 'cache', sub);
      mkdirSync(decoy, { recursive: true });
      writeFileSync(join(decoy, OWNER_FILE), OWNER_TEXT);
      writeFileSync(join(decoy, 'keep'), 'keep\n');
      const before = snapshot(join(t, key));
      const given = join(t, key, 'cache\\');
      // UGAS_BENCH_PYTHON_ENV set, and empty, so the default under the temp HOME or XDG_CACHE_HOME is the one used.
      const env: Record<string, string> = { PATH: process.env.PATH ?? '', UGAS_BENCH_PYTHON_ENV: '', HOME: join(t, key, 'home'), XDG_CACHE_HOME: join(t, key, 'xdg') };
      env[key] = given;
      // HOME's case on Linux needs XDG_CACHE_HOME not absolute; a relative value is ignored, as documented.
      if (key === 'HOME') env.XDG_CACHE_HOME = 'relative';
      const r = spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'runner', 'python-env-cli.ts'), '--rebuild', '--python', join(t, 'no-such-python')], { encoding: 'utf8', env, timeout: 60_000 });
      expect(r.status, r.stderr).not.toBe(0);
      expect(snapshot(join(t, key)), key).toEqual(before);
    }
    // UGAS_BENCH_PYTHON_ENV ending in a backslash: a marked decoy without it stays.
    const decoy = join(t, 'given', 'env');
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, OWNER_FILE), OWNER_TEXT);
    const before = snapshot(join(t, 'given'));
    const r = spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'runner', 'python-env-cli.ts'), '--rebuild', '--python', join(t, 'no-such-python')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', UGAS_BENCH_PYTHON_ENV: `${decoy}\\`, HOME: join(t, 'home'), XDG_CACHE_HOME: join(t, 'xdg') }, timeout: 60_000 });
    expect(r.status, r.stderr).not.toBe(0);
    expect(snapshot(join(t, 'given'))).toEqual(before);
  });
});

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

describe('forbiddenRoot refuses whatever the base runner refused, and whatever lies in the root for real', () => {
  it('holds for every path of up to four components over a tree with symlinks into and out of the forbidden root at every position', () => {
    const t = scratch('ugas-bench-forbidden-prop-');
    const tree = join(t, 'tree');
    // tree/fb is the forbidden root: fb/in a directory, fb/out a link out to tree/ok, fb/file a file.
    // tree/ok/in a link into fb/in, tree/ok/fb a link to fb itself, tree/rl a link to fb, tree/dl a dangling link.
    for (const d of ['fb/in/deep', 'ok/deep']) mkdirSync(join(tree, d), { recursive: true });
    writeFileSync(join(tree, 'fb', 'file'), 'f\n');
    symlinkSync(join(tree, 'ok'), join(tree, 'fb', 'out'));
    symlinkSync(join(tree, 'fb', 'in'), join(tree, 'ok', 'in'));
    symlinkSync(join(tree, 'fb'), join(tree, 'ok', 'fb'));
    symlinkSync(join(tree, 'fb'), join(tree, 'rl'));
    symlinkSync(join(t, 'gone'), join(tree, 'dl'));
    const alphabet = ['fb', 'ok', 'in', 'out', 'rl', 'deep', 'file', 'dl', 'missing', '..', '.'];
    const roots = [join(tree, 'fb'), join(tree, 'rl'), join(tree, 'ok', 'fb') + '/'];
    let checked = 0;
    let refusedByBase = 0;
    const go = (prefix: string[]): void => {
      if (prefix.length > 0) {
        const text = prefix.join('/');
        for (const [input, cwd] of [[`${tree}/${text}`, tree], [text, tree]] as Array<[string, string]>) {
          for (const root of roots) {
            checked += 1;
            const base = baseRealish(root, cwd);
            // The base runner's refusals: the agent binary (its real path, or its text made absolute) and a PATH entry.
            const baseRefused = contains(base, baseRealish(input, cwd)) || contains(base, resolve(cwd, input));
            let real: string | null = null;
            try { real = realpathSync.native(input.startsWith('/') ? input : `${cwd}/${input}`); } catch { /* not reachable whole */ }
            const realInside = contains(realish(root, cwd), realish(input, cwd)) || (real !== null && contains(realpathSync.native(join(tree, 'fb')), real));
            if (baseRefused) refusedByBase += 1;
            if (baseRefused || realInside) expect(forbiddenRoot(input, [root], cwd), `${input} (root ${root})`).toBe(root);
          }
        }
      }
      if (prefix.length === 4) return;
      for (const c of alphabet) go([...prefix, c]);
    };
    go([]);
    expect(checked).toBeGreaterThan(90000);
    expect(refusedByBase).toBeGreaterThan(10000);
  }, 600_000);
});
