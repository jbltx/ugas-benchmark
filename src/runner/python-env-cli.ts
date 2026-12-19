// pnpm bench:python-env [--python <host python3>] [--check]
// Creates (or updates) the agent's Python virtual environment from python/requirements.lock with
// hash checking, then checks it. Safe to run twice. --check only checks. Exit 0 when the environment
// matches the lock, 1 when it does not, 2 on usage.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { checkPythonEnv, pythonEnvDir, envPython, LOCK_FILE, SUPPORTED_PYTHON } from './python-env.ts';

const args = process.argv.slice(2);
let host = 'python3';
let checkOnly = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--python' && args[i + 1] !== undefined) host = args[++i]!;
  else if (args[i] === '--check') checkOnly = true;
  else {
    process.stderr.write(`unknown argument ${args[i]}\nusage: pnpm bench:python-env [--python <python3>] [--check]\n`);
    process.exit(2);
  }
}

// Only PATH and HOME, plus switches that keep pip off user config and the user site.
const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PIP_CONFIG_FILE: '/dev/null', PYTHONNOUSERSITE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' };

function step(cmd: string, argv: string[]): void {
  const r = spawnSync(cmd, argv, { stdio: 'inherit', env });
  if (r.error || r.status !== 0) {
    process.stderr.write(`failed: ${cmd} ${argv.join(' ')}${r.error ? `: ${r.error.message}` : ''}\n`);
    process.exit(1);
  }
}

function minorOf(python: string): string {
  const r = spawnSync(python, ['-I', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8', env });
  if (r.error || r.status !== 0) {
    process.stderr.write(`${python} is not usable: ${r.error?.message ?? r.stderr.trim()}\n`);
    process.exit(1);
  }
  return r.stdout.trim();
}

if (!checkOnly) {
  const py = envPython(pythonEnvDir());
  if (existsSync(py)) {
    process.stdout.write(`using the existing environment ${pythonEnvDir()} (Python ${minorOf(py)})\n`);
  } else {
    const minor = minorOf(host);
    if (!(SUPPORTED_PYTHON as readonly string[]).includes(minor)) {
      process.stderr.write(`${host} is Python ${minor}; supported: ${SUPPORTED_PYTHON.join(', ')}. Pass --python <path>.\n`);
      process.exit(1);
    }
    step(host, ['-I', '-m', 'venv', pythonEnvDir()]);
  }
  // Hashes required, wheels only (nothing is built), no dependency resolution beyond the lock, public PyPI only.
  step(py, ['-I', '-m', 'pip', 'install', '--require-hashes', '--only-binary', ':all:', '--no-deps', '--no-input', '--index-url', 'https://pypi.org/simple', '-r', LOCK_FILE]);
}

const check = checkPythonEnv();
if (!check.ok) {
  for (const p of check.problems) process.stderr.write(`FAIL ${p}\n`);
  process.stderr.write(`the environment does not match ${LOCK_FILE}${checkOnly ? '' : '; remove it and run again if packages were added by hand'}\n`);
  process.exit(1);
}
const info = check.info!;
process.stdout.write(`PASS ${check.python}: Python ${info.version}; ${Object.entries(info.packages).map(([n, v]) => `${n} ${v}`).join(', ')}; lock sha256 ${info.lock_sha256}\n`);
