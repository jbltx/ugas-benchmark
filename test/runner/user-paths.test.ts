import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonical, userPath } from '../../src/outputs.ts';
import { resolveAgentBin } from '../../src/runner/claude-code.ts';
import { checkAccess } from '../../src/runner/leak.ts';
import { pythonEnvDir, runnerPath } from '../../src/runner/python-env.ts';
import { runRoots } from '../../src/runner/roots.ts';
import { prepareSandbox } from '../../src/runner/sandbox.ts';
import { runnerPaths } from '../../src/runner/user-paths.ts';
import { realish } from '../../src/runner/workdir.ts';
import { stubExecutable, tmp } from './helpers.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));

/**
 * `t/base/link -> t/other/child`. The kernel reads `base/link/../x` as `other/x`; cleaning `..` as text
 * gives `base/x`. Both `x` directories exist and hold a file, so a test can tell which one a value names.
 */
function tree() {
  const t = tmp('ugas-bench-userpath-');
  for (const d of ['base/x', 'other/child', 'other/x']) mkdirSync(join(t, d), { recursive: true });
  writeFileSync(join(t, 'base', 'x', 'ref.yaml'), 'base\n');
  writeFileSync(join(t, 'other', 'x', 'ref.yaml'), 'other\n');
  symlinkSync(join(t, 'other', 'child'), join(t, 'base', 'link'));
  return { t, meant: join(t, 'other', 'x'), textual: join(t, 'base', 'x'), via: (tail: string) => join(t, 'base', 'link') + '/../' + tail };
}

describe('user paths are resolved the way the kernel resolves them', () => {
  it('each runner flag names the directory the kernel reaches, existing or not, absolute or relative', () => {
    const { t, meant, via } = tree();
    const p = runnerPaths({ protect: [via('x')], runsDir: via('runs'), out: via('results/new'), skillsDir: via('x'), env: { UGAS_BENCH_PYTHON_ENV: via('env') } });
    expect(p.protect).toEqual([meant]);
    expect(p.runsRoot).toBe(join(t, 'other', 'runs'));
    expect(p.outRoot).toBe(join(t, 'other', 'results', 'new'));
    expect(p.skillsDir).toBe(meant);
    expect(p.envDir).toBe(join(t, 'other', 'env'));
    // Relative to the working directory, the same.
    expect(runnerPaths({ protect: ['base/link/../x'], cwd: t, env: {} }).protect).toEqual([meant]);
  });

  it('a default built from TMPDIR or HOME is resolved before a name is joined on', () => {
    const { t, via } = tree();
    expect(pythonEnvDir({ HOME: '', XDG_CACHE_HOME: via('cache') }, 'linux')).toBe(join(t, 'other', 'cache', 'ugas-benchmark', 'python-env'));
  });

  it('a non-existent tail is appended as plain names; ".." in it, a dangling symlink, or a file in the middle are refused naming the flag', () => {
    const { t } = tree();
    expect(runnerPaths({ runsDir: join(t, 'base', 'missing', 'a', 'b'), env: {} }).runsRoot).toBe(join(t, 'base', 'missing', 'a', 'b'));
    expect(() => runnerPaths({ runsDir: join(t, 'base', 'missing') + '/../runs', env: {} })).toThrow(/^--runs-dir .*"\.\." after a missing directory/);
    symlinkSync(join(t, 'gone'), join(t, 'base', 'dangling'));
    expect(() => runnerPaths({ protect: [join(t, 'base', 'dangling', 'x')], env: {} })).toThrow(/^--protect .*dangling symlink/);
    expect(() => runnerPaths({ out: join(t, 'base', 'x', 'ref.yaml', 'y'), env: {} })).toThrow(/^--out .*is not a directory/);
    expect(() => pythonEnvDir({ UGAS_BENCH_PYTHON_ENV: join(t, 'base', 'dangling') })).toThrow(/^UGAS_BENCH_PYTHON_ENV /);
  });

  it('realish takes only absolute paths without "." or "..", and agrees with canonical wherever both answer', () => {
    const { t, via } = tree();
    expect(() => realish('base/x')).toThrow(/not absolute/);
    expect(() => realish(via('x'))).toThrow(/"\." or "\.\." component/);
    expect(() => realish(join(t, 'base') + '/./x')).toThrow(/"\." or "\.\." component/);
    for (const p of [join(t, 'base', 'x'), join(t, 'base', 'link'), join(t, 'base', 'link', 'new', 'deeper'), join(t, 'missing'), t]) {
      expect(realish(p), p).toBe(canonical(p).path);
    }
  });

  it('a host PATH entry and the agent binary are found where the kernel finds them', () => {
    const { t, via } = tree();
    mkdirSync(join(t, 'other', 'bin'));
    const bin = join(t, 'other', 'bin', 'claude');
    writeFileSync(bin, '#!/bin/sh\n');
    chmodSync(bin, 0o755);
    // A forbidden directory reached through link/..: the entry is dropped, not kept as `base/bin`.
    expect(runnerPath(via('bin'), [join(t, 'other', 'bin')])).toBe('');
    expect(runnerPath(via('bin'), [join(t, 'base', 'bin')])).toBe(via('bin'));
    // An entry that cannot be resolved is dropped.
    symlinkSync(join(t, 'gone'), join(t, 'dangling'));
    expect(runnerPath([join(t, 'dangling', 'bin'), '/usr/bin'].join(delimiter), [])).toBe('/usr/bin');
    expect(resolveAgentBin(via('bin/claude'), '', [])).toBe(bin);
    expect(resolveAgentBin('claude', via('bin'), [])).toBe(bin);
  });
});

describe('--protect base/link/../x hides other/x and only other/x', () => {
  it('the profile hidden root and the leak check root are other/x, the same value', async () => {
    const { t, meant, textual, via } = tree();
    const p = runnerPaths({ protect: [via('x')], runsDir: join(t, 'runs'), out: join(t, 'out'), env: {} });
    // A Python environment whose interpreter only answers the discovery: its base is a fresh directory.
    const envDir = tmp('ugas-bench-userpath-env-');
    const base = tmp('ugas-bench-userpath-base-');
    mkdirSync(join(envDir, 'bin'));
    writeFileSync(join(envDir, 'bin', 'python3'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify({ base, images: [], cafile: null }))});\n`);
    chmodSync(join(envDir, 'bin', 'python3'), 0o755);
    const claudeBin = stubExecutable('console.log("0.0.0 (stub)")');
    const prepared = await prepareSandbox({ claudeBin, envDir, protect: p.protect, runsRoot: p.runsRoot, outRoot: p.outRoot, network: 'open' });
    expect(prepared.problems).toEqual([]);
    const setup = prepared.setup!;
    expect(setup.hidden.protect).toEqual([meant]);
    // The leak check's roots for a run of this batch, as `runOne` captures them.
    const work = tmp('ugas-bench-userpath-work-');
    const roots = runRoots({ work, private: null, setup, protectedRoots: p.protect });
    const protectRoots = roots.hidden.filter((h) => h.path === meant || h.path === textual);
    expect(protectRoots.map((h) => h.path)).toEqual(protectRoots.map(() => meant));
    expect(protectRoots.length).toBeGreaterThan(0);
    expect(checkAccess([join(meant, 'ref.yaml')], roots).leaks).toEqual([join(meant, 'ref.yaml')]);
    expect(checkAccess([join(textual, 'ref.yaml')], roots).leaks).toEqual([]);
  });

  it('the runner refuses a --protect it cannot resolve, naming the flag, and writes nothing', () => {
    const { t } = tree();
    symlinkSync(join(t, 'gone'), join(t, 'base', 'dangling'));
    const runs = join(t, 'runs');
    const r = spawnSync(process.execPath, ['src/runner/cli.ts', 'run', '--driver', 'fake', '--solution', 'reference', '--runs-dir', runs, '--out', join(t, 'out'), '--protect', join(t, 'base', 'dangling', 'x')], { cwd: root, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^--protect .*dangling symlink/);
    expect(existsSync(runs)).toBe(false);
    expect(existsSync(join(t, 'out'))).toBe(false);
    // Preflight too, before any probe.
    const pf = spawnSync(process.execPath, ['src/runner/cli.ts', 'preflight', '--protect', join(t, 'base', 'dangling', 'x')], { cwd: root, encoding: 'utf8' });
    expect(pf.status).toBe(2);
    expect(pf.stderr).toMatch(/^--protect /);
  });

  it('userPath names where the path came from', () => {
    expect(() => userPath('--out', '')).toThrow('--out "": empty path');
  });
});
