import { readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentEnv } from '../../src/runner/claude-code.ts';
import { checkPythonEnv, expectedPackages, LOCK_FILE, markerHolds, parseLock, sha256Hex, type Probe } from '../../src/runner/python-env.ts';
import { fakePythonEnv, tmp } from './helpers.ts';

const pins = parseLock(readFileSync(LOCK_FILE, 'utf8'));
const lockFor = (v: string) => expectedPackages(pins, v);
const probe = (over: Partial<Probe> = {}, version = '3.13.1'): Probe => ({
  version, executable: '/venv/bin/python3', prefix: '/venv', base_prefix: '/usr',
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
