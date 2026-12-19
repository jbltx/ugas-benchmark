// pnpm bench:python-env [--python <host python3>] [--check]
// Creates (or updates) the agent's Python virtual environment from python/requirements.lock with
// hash checking, then checks it. Safe to run twice. --check only checks. Exit 0 when the environment
// matches the lock, 1 when it does not, 2 on usage.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { checkPythonEnv, envPython, LOCK_FILE, notOurVenv, probePython, pythonEnvDir, setEnvWritable, SUPPORTED_PYTHON, writeEnvDigest } from './python-env.ts';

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

// Only PATH and HOME, plus switches that keep pip off user config and the user site, and make pip refuse
// to run outside a virtual environment (a second lock beside the proof below).
const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PIP_CONFIG_FILE: '/dev/null', PYTHONNOUSERSITE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_REQUIRE_VIRTUALENV: '1' };
const envDir = pythonEnvDir();

function fail(text: string): never {
  process.stderr.write(`${text}\n`);
  process.exit(1);
}

function step(cmd: string, argv: string[]): void {
  const r = spawnSync(cmd, argv, { stdio: 'inherit', env });
  if (r.error || r.status !== 0) fail(`failed: ${cmd} ${argv.join(' ')}${r.error ? `: ${r.error.message}` : ''}`);
}

function minorOf(python: string): string {
  const r = spawnSync(python, ['-I', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8', env });
  if (r.error || r.status !== 0) fail(`${python} is not usable: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Before any pip call: the interpreter must be the virtual environment in envDir. Never repaired or deleted. */
function proveOurs(): string {
  const py = envPython(envDir);
  const refuse = (why: string): never => fail(`${envDir} is not a virtual environment made by pnpm bench:python-env (${why}); it is left as it is. Remove it yourself or set UGAS_BENCH_PYTHON_ENV to another directory.`);
  if (!existsSync(py)) refuse(`no interpreter at ${py}`);
  let p;
  try { p = probePython(py); } catch (e) { return refuse((e as Error).message); }
  const why = notOurVenv(envDir, p);
  if (why !== null) refuse(why);
  return py;
}

if (!checkOnly) {
  const exists = existsSync(envDir);
  if (exists && !(statSync(envDir).isDirectory() && readdirSync(envDir).length === 0)) {
    const py = proveOurs();
    process.stdout.write(`using the existing environment ${envDir} (Python ${minorOf(py)})\n`);
  } else {
    const minor = minorOf(host);
    if (!(SUPPORTED_PYTHON as readonly string[]).includes(minor)) fail(`${host} is Python ${minor}; supported: ${SUPPORTED_PYTHON.join(', ')}. Pass --python <path>.`);
    step(host, ['-I', '-m', 'venv', envDir]);
  }
  const py = proveOurs();
  setEnvWritable(envDir, true);
  // Hashes required, wheels only (nothing is built), no dependency resolution beyond the lock, public PyPI only.
  step(py, ['-I', '-m', 'pip', 'install', '--require-hashes', '--only-binary', ':all:', '--no-deps', '--no-input', '--index-url', 'https://pypi.org/simple', '-r', LOCK_FILE]);
  // The file list as built, then no write permission: a speed bump against changes, not a barrier.
  writeEnvDigest(envDir);
  setEnvWritable(envDir, false);
}

const check = checkPythonEnv();
if (!check.ok) {
  for (const p of check.problems) process.stderr.write(`FAIL ${p}\n`);
  fail(`the environment does not match ${LOCK_FILE}${checkOnly ? '' : `; to rebuild it, run chmod -R u+w ${envDir} && rm -rf ${envDir}, then run again`}`);
}
const info = check.info!;
process.stdout.write(`PASS ${check.python}: Python ${info.version}; ${Object.entries(info.packages).map(([n, v]) => `${n} ${v}`).join(', ')}; lock sha256 ${info.lock_sha256}\n`);
