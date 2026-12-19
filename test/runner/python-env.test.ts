import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentEnv } from '../../src/runner/claude-code.ts';
import { checkPythonEnv, DIGEST_FILE, envDigest, expectedPackages, setEnvWritable, writeEnvDigest, LOCK_FILE, markerHolds, parseLock, pythonEnvDir, sha256Hex, type Probe } from '../../src/runner/python-env.ts';
import { REPO_ROOT } from '../../src/runner/workdir.ts';
import { fakePythonEnv, tmp } from './helpers.ts';

const pins = parseLock(readFileSync(LOCK_FILE, 'utf8'));
const lockFor = (v: string) => expectedPackages(pins, v);
const probe = (over: Partial<Probe> = {}, version = '3.13.1'): Probe => ({
  version, executable: '/venv/bin/python3', prefix: pythonEnvDir(), base_prefix: '/usr',
  packages: { pip: '25.0', ...lockFor(version) }, modules: { yaml: null, jsonschema: null }, ...over,
});

describe('python lock', () => {
  it('pins pyyaml, jsonschema and their dependencies exactly, each with hashes', () => {
    const names = pins.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['pyyaml', 'jsonschema', 'referencing', 'rpds-py', 'attrs', 'jsonschema-specifications']));
    for (const p of pins) expect(p.version).toMatch(/^[0-9][0-9a-z.]*$/);
    expect(readFileSync(LOCK_FILE, 'utf8')).not.toMatch(/git\+|file:|https?:\/\/(?!pypi\.org\/simple)/);
  });

  it('applies Python version markers', () => {
    expect(markerHolds("python_full_version < '3.13'", '3.12.8')).toBe(true);
    expect(markerHolds("python_full_version < '3.13'", '3.13.0')).toBe(false);
    expect(markerHolds("python_version >= '3.12' and python_version < '3.14'", '3.13.2')).toBe(true);
    expect(() => markerHolds("sys_platform == 'linux'", '3.12.0')).toThrow('not supported');
  });

  it('refuses lines without hashes or with a non-exact pin', () => {
    expect(() => parseLock('pyyaml==6.0.5\n')).toThrow('not understood');
    expect(() => parseLock(`pyyaml>=6 \\\n    --hash=sha256:${'a'.repeat(64)}\n`)).toThrow('not understood');
    expect(parseLock(`pyyaml==6.0.5 \\\n    --hash=sha256:${'a'.repeat(64)}\n    # via x\n`)).toEqual([{ name: 'pyyaml', version: '6.0.5', marker: null }]);
  });
});

describe('python environment check', () => {
  it('passes an environment equal to the lock and records versions and the lock hash, no path', () => {
    const r = checkPythonEnv({ probe: () => probe() });
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.info).toEqual({ version: '3.13.1', packages: lockFor('3.13.1'), lock_sha256: sha256Hex(readFileSync(LOCK_FILE)) });
    expect(JSON.stringify(r.info)).not.toContain('/');
  });

  it('fails each difference from the lock clearly', () => {
    const want = lockFor('3.13.1');
    const cases: Array<[Partial<Probe>, string]> = [
      [{ packages: { ...want, pyyaml: '6.0.1' } }, `pyyaml is 6.0.1, the lock pins ${want.pyyaml}`],
      [{ packages: { ...want, requests: '2.0' } }, 'requests 2.0 is installed but not in the lock'],
      [{ packages: { jsonschema: want.jsonschema! } }, 'is locked but not installed'],
      [{ prefix: '/usr' }, 'is not a virtual environment'],
      [{ modules: { yaml: "ModuleNotFoundError('yaml')", jsonschema: null } }, 'import yaml failed'],
    ];
    for (const [over, text] of cases) {
      const r = checkPythonEnv({ probe: () => probe(over) });
      expect(r.ok).toBe(false);
      expect(r.problems.join('\n')).toContain(text);
    }
  });

  it('refuses an unsupported Python and expects the marker-dependent pins on 3.12', () => {
    expect(checkPythonEnv({ probe: () => probe({}, '3.11.9') }).problems.join()).toContain('Python 3.11.9 is not supported');
    expect(lockFor('3.12.8')['typing-extensions']).toBeDefined();
    expect(checkPythonEnv({ probe: () => probe({}, '3.12.8') }).ok).toBe(true);
    expect(checkPythonEnv({ probe: () => probe({ packages: lockFor('3.13.1') }, '3.12.8') }).problems.join()).toContain('typing-extensions');
  });

  it('fails a missing interpreter, and probes a fake environment through its own python3', () => {
    expect(checkPythonEnv({ envDir: join(tmp(), 'none') }).problems.join()).toContain('run pnpm bench:python-env');
    expect(checkPythonEnv({ envDir: fakePythonEnv() }).ok).toBe(true);
  });
});

describe('agent environment with the Python environment', () => {
  it('puts the environment first on PATH, sets VIRTUAL_ENV, turns off the user site and passes no host Python variable', () => {
    const { env, names } = agentEnv({ PATH: '/usr/bin', PYTHONPATH: '/evil', PYTHONHOME: '/evil', PYTHONUSERBASE: '/evil', PYTHONSTARTUP: '/evil', VIRTUAL_ENV: '/other' }, '/venv');
    expect(env.PATH).toBe(`/venv/bin${delimiter}/usr/bin`);
    expect(env.VIRTUAL_ENV).toBe('/venv');
    expect(env.PYTHONNOUSERSITE).toBe('1');
    for (const k of ['PYTHONPATH', 'PYTHONHOME', 'PYTHONUSERBASE', 'PYTHONSTARTUP']) expect(env[k]).toBeUndefined();
    expect(names).toEqual(['CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'PATH', 'PYTHONDONTWRITEBYTECODE', 'PYTHONNOUSERSITE', 'VIRTUAL_ENV']);
  });
});

describe('review round: python environment', () => {
  const lf = readFileSync(LOCK_FILE, 'utf8');
  it('parses and hashes a CRLF lock, a lock with a byte order mark, and one without a final newline the same as the LF lock', () => {
    const want = parseLock(lf);
    for (const text of [lf.replace(/\n/g, '\r\n'), `\uFEFF${lf}`, lf.replace(/\n+$/, '')]) {
      expect(parseLock(text)).toEqual(want);
    }
    const dir = tmp();
    const crlf = join(dir, 'crlf.lock');
    writeFileSync(crlf, `\uFEFF${lf.replace(/\n/g, '\r\n')}`);
    const a = checkPythonEnv({ lockFile: crlf, probe: () => probe() });
    expect(a.problems).toEqual([]);
    expect(a.info!.lock_sha256).toBe(sha256Hex(lf));
  });

  it('refuses an interpreter whose prefix is not the configured directory', () => {
    const r = checkPythonEnv({ envDir: '/other', probe: () => probe() });
    expect(r.problems.join()).toContain('is not the virtual environment in /other');
  });
});

describe('pnpm bench:python-env refuses what it did not make', () => {
  const cli = (envDir: string) => spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'runner', 'python-env-cli.ts')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', UGAS_BENCH_PYTHON_ENV: envDir } });
  const stubEnv = (probeOut: (dir: string) => object, venvCfg: boolean) => {
    const dir = tmp('ugas-bench-notvenv-');
    mkdirSync(join(dir, 'bin'));
    const log = join(dir, 'argv.log');
    const out = JSON.stringify(JSON.stringify({ version: '3.13.1', executable: join(dir, 'bin', 'python3'), packages: {}, modules: {}, ...probeOut(dir) }));
    // Logs every call; answers the minor-version and prefix probes; anything else "succeeds" silently.
    writeFileSync(join(dir, 'bin', 'python3'), `#!/usr/bin/env node\nconst fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + ' PIP_REQUIRE_VIRTUALENV=' + process.env.PIP_REQUIRE_VIRTUALENV + '\\n');\nconst a = process.argv.join(' '); if (a.includes('version_info[:2]')) console.log('3.13'); else if (a.includes(' -c ')) console.log(${out});\n`);
    chmodSync(join(dir, 'bin', 'python3'), 0o755);
    if (venvCfg) writeFileSync(join(dir, 'pyvenv.cfg'), 'home = /usr/bin\n');
    return { dir, log };
  };
  const pipCalls = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter((l) => l.includes('-m pip') || l.includes('-m venv'));

  it('never runs pip with a host interpreter: no pyvenv.cfg, or prefix equal to base_prefix, or a prefix elsewhere', () => {
    const cases = [
      stubEnv((d) => ({ prefix: d, base_prefix: '/usr' }), false),
      stubEnv(() => ({ prefix: '/usr', base_prefix: '/usr' }), true),
      stubEnv(() => ({ prefix: '/elsewhere', base_prefix: '/usr' }), true),
    ];
    for (const { dir, log } of cases) {
      const r = cli(dir);
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toContain('is not a virtual environment made by pnpm bench:python-env');
      expect(pipCalls(log)).toEqual([]);
    }
  });

  it('runs pip only after the proof, with PIP_REQUIRE_VIRTUALENV, then leaves the environment read-only with its digest', () => {
    const { dir, log } = stubEnv((d) => ({ prefix: d, base_prefix: '/usr' }), true);
    cli(dir);
    expect(pipCalls(log)).toEqual([expect.stringMatching(/^-I -m pip install --require-hashes .* PIP_REQUIRE_VIRTUALENV=1$/)]);
    expect(existsSync(join(dir, DIGEST_FILE))).toBe(true);
    expect(statSync(join(dir, 'bin', 'python3')).mode & 0o222).toBe(0);
    setEnvWritable(dir, true);
  });

  it('refuses an existing directory that holds no virtual environment, and leaves it alone', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'keep.txt'), 'x');
    const r = cli(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not a virtual environment made by pnpm bench:python-env');
    expect(readFileSync(join(dir, 'keep.txt'), 'utf8')).toBe('x');
  });
});

describe('environment digest and read-only', () => {
  it('sees a file change, and never follows a symlink when changing permissions', () => {
    const dir = tmp();
    const outside = join(tmp(), 'host-python');
    writeFileSync(outside, 'x');
    chmodSync(outside, 0o755);
    mkdirSync(join(dir, 'lib'));
    writeFileSync(join(dir, 'lib', 'a.py'), 'a');
    symlinkSync(outside, join(dir, 'python3'));
    writeEnvDigest(dir);
    const before = envDigest(dir);
    setEnvWritable(dir, false);
    expect(statSync(join(dir, 'lib', 'a.py')).mode & 0o222).toBe(0);
    expect(statSync(outside).mode & 0o777).toBe(0o755);
    expect(envDigest(dir)).toBe(before);
    setEnvWritable(dir, true);
    writeFileSync(join(dir, 'lib', 'a.py'), 'ab');
    expect(envDigest(dir)).not.toBe(before);
  });
});
