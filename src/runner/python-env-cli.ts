// pnpm bench:python-env [--python <host python3>] [--rebuild] [--check]
// Two paths only. No directory: build the agent's Python virtual environment from nothing, from
// python/requirements.lock with hash checking, and write its marker first and its digest last. A
// directory: verify it, change nothing, and refuse on any difference. The root is created with one
// non-recursive mkdir; if it exists by then, it is only verified. Before each later write the build
// confirms the root is still the directory it created and holds its token. Pip never runs on an existing
// environment and an existing digest is never rewritten. --rebuild removes the directory first, only
// when its marker proves this command made it. --check only verifies (also when nothing exists).
// Exit 0 when the environment matches, 1 when it does not or on refusal, 2 on usage.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { platformRefusal } from './platform.ts';
import { checkPythonEnv, claimEnvDir, claimLost, envPython, LOCK_FILE, notOurVenv, OWNER_FILE, ownedByUs, probePython, pythonEnvDir, REBUILD_HINT, removeOwnedEnv, runnerPath, setEnvWritable, SUPPORTED_PYTHON, writeEnvDigest } from './python-env.ts';

const USAGE = 'usage: pnpm bench:python-env [--python <python3>] [--rebuild | --check]';
const args = process.argv.slice(2);
let host = 'python3';
let checkOnly = false;
let rebuild = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--python' && args[i + 1] !== undefined) host = args[++i]!;
  else if (args[i] === '--check') checkOnly = true;
  else if (args[i] === '--rebuild') rebuild = true;
  else {
    process.stderr.write(`unknown argument ${args[i]}\n${USAGE}\n`);
    process.exit(2);
  }
}
if (checkOnly && rebuild) {
  process.stderr.write(`--check and --rebuild do not go together\n${USAGE}\n`);
  process.exit(2);
}
// Before anything is read, started or written: the environment exists only on the supported platforms.
const refused = platformRefusal('pnpm bench:python-env');
if (refused !== null) {
  process.stderr.write(`${refused}\n`);
  process.exit(2);
}

// Only PATH (without the environment directory, nor any empty or relative entry) and HOME, plus switches that keep pip off user config and the user site, and make pip refuse
// to run outside a virtual environment (a second lock beside the proof below).
const envDir = pythonEnvDir();
const env = { PATH: runnerPath(process.env.PATH, [envDir]), HOME: process.env.HOME ?? '', PIP_CONFIG_FILE: '/dev/null', PYTHONNOUSERSITE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_REQUIRE_VIRTUALENV: '1' };

function fail(text: string): never {
  process.stderr.write(`${text}\n`);
  process.exit(1);
}

function step(cmd: string, argv: string[]): void {
  const r = spawnSync(cmd, argv, { stdio: 'inherit', env });
  if (r.error || r.status !== 0) fail(`failed: ${cmd} ${argv.join(' ')}${r.error ? `: ${r.error.message}` : ''}`);
}

function minorOf(python: string): string {
  const r = spawnSync(python, ['-I', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8', env, timeout: 60_000 });
  if (r.error || r.status !== 0) fail(`${python} is not usable: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout.trim();
}

const exists = (): boolean => { try { lstatSync(envDir); return true; } catch { return false; } };

function verify(): never {
  const check = checkPythonEnv();
  if (!check.ok) {
    for (const p of check.problems) process.stderr.write(`FAIL ${p}\n`);
    const how = ownedByUs(envDir) ? REBUILD_HINT : `${envDir} has no marker from this command, so it will not remove it: remove it yourself or set UGAS_BENCH_PYTHON_ENV to another directory, then run pnpm bench:python-env`;
    fail(`the environment does not match ${LOCK_FILE}; nothing was changed. To fix it, ${how}`);
  }
  const info = check.info!;
  process.stdout.write(`PASS ${check.python}: Python ${info.version}; ${Object.entries(info.packages).map(([n, v]) => `${n} ${v}`).join(', ')}; lock sha256 ${info.lock_sha256}\n`);
  process.stdout.write(`${envDir} is up to date\n`);
  process.exit(0);
}

if (checkOnly || (exists() && !rebuild)) verify();

if (rebuild && exists()) {
  if (!ownedByUs(envDir)) fail(`${envDir} holds no ${OWNER_FILE} marker from pnpm bench:python-env, so it is left as it is. Remove it yourself or set UGAS_BENCH_PYTHON_ENV to another directory.`);
  try { removeOwnedEnv(envDir); } catch (e) { fail(`could not remove ${envDir}: ${(e as Error).message}`); }
  process.stdout.write(`removed ${envDir}\n`);
}

// Build from nothing. The marker goes in first, so a build that stops midway can be removed with
// --rebuild; the digest goes in last, so such a build is never taken for a finished environment.
const minor = minorOf(host);
if (!(SUPPORTED_PYTHON as readonly string[]).includes(minor)) fail(`${host} is Python ${minor}; supported: ${SUPPORTED_PYTHON.join(', ')}. Pass --python <path>.`);
let claim;
try { claim = claimEnvDir(envDir); } catch (e) { fail(`cannot create ${envDir}: ${(e as Error).message}`); }
// Created by someone else since the check above: verify only, touch nothing.
if (claim === null) verify();
const still = (): void => { const lost = claimLost(claim); if (lost !== null) fail(`${lost}; stopped, nothing more was written`); };
// No --system-site-packages: the check requires include-system-site-packages = false.
still();
step(host, ['-I', '-m', 'venv', envDir]);
still();
const py = envPython(envDir);
if (!existsSync(py)) fail(`no interpreter at ${py} after creating the environment`);
let probe;
try { probe = probePython(py); } catch (e) { fail((e as Error).message); }
const why = notOurVenv(envDir, probe);
if (why !== null) fail(`${envDir} is not a virtual environment: ${why}`);
// Hashes required, wheels only (nothing is built), no dependency resolution beyond the lock, public PyPI only.
still();
step(py, ['-I', '-m', 'pip', 'install', '--require-hashes', '--only-binary', ':all:', '--no-deps', '--no-input', '--index-url', 'https://pypi.org/simple', '-r', LOCK_FILE]);
const built = checkPythonEnv({ building: true });
if (!built.ok) {
  for (const p of built.problems) process.stderr.write(`FAIL ${p}\n`);
  fail(`the new environment does not match ${LOCK_FILE}; it holds no digest, so it is not trusted. ${REBUILD_HINT}`);
}
// The digest, once, then no write permission: a speed bump against changes, not a barrier.
still();
writeEnvDigest(envDir);
still();
setEnvWritable(envDir, false);
verify();
