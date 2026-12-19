// The Python environment agent runs use: a virtual environment built from `python/requirements.lock`
// (exact pins with hashes), so a result never depends on the host's Python packages.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve, sep } from 'node:path';
import type { PythonInfo } from '../result.ts';
import { REPO_ROOT } from './workdir.ts';

export const LOCK_FILE = join(REPO_ROOT, 'python', 'requirements.lock');
/** Git-ignored, inside the repository, so never inside an agent work directory (those are under the runs root). */
export const DEFAULT_ENV_DIR = join(REPO_ROOT, '.python-env');
/** The environment directory: `UGAS_BENCH_PYTHON_ENV` in the runner's environment (never passed to the agent), else the default. */
export function pythonEnvDir(from: NodeJS.ProcessEnv = process.env): string {
  return from.UGAS_BENCH_PYTHON_ENV ? resolve(from.UGAS_BENCH_PYTHON_ENV) : DEFAULT_ENV_DIR;
}
/** Minor versions the lock is resolved and tested for. Others are refused. */
export const SUPPORTED_PYTHON = ['3.12', '3.13', '3.14'] as const;
/** Installer packages a virtual environment holds; not part of the lock. */
const TOOLING = new Set(['pip', 'setuptools', 'wheel']);
const MODULES = ['yaml', 'jsonschema'];

/** What the run record keeps: no path. */
export type PythonEnvInfo = PythonInfo;

export interface LockPin { name: string; version: string; marker: string | null }

export const normalizeName = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, '-');

/** The lock as parsed and hashed: no byte order mark, LF line endings, so every checkout gives the same pins and hash. */
export const normalizeLock = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

/** Pins of a `uv pip compile` lock. Only `name==version`, an optional Python version marker, and hashes are accepted. */
export function parseLock(text: string): LockPin[] {
  const pins: LockPin[] = [];
  for (const raw of normalizeLock(text).replace(/\\\n/g, ' ').split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;]+)\s*(?:;\s*([^-]+?))?\s*((?:--hash=sha256:[0-9a-f]{64}\s*)+)$/.exec(line);
    if (!m) throw new Error(`lock line not understood (need name==version and sha256 hashes): ${line.slice(0, 80)}`);
    if (m[3] !== undefined) markerHolds(m[3], '3.12.0'); // refuse unknown markers now
    pins.push({ name: normalizeName(m[1]!), version: m[2]!, marker: m[3] ?? null });
  }
  if (pins.length === 0) throw new Error('lock holds no pin');
  return pins;
}

const cmpVersion = (a: string, b: string): number => {
  const x = a.split('.').map(Number); const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d !== 0) return d; }
  return 0;
};

/** Evaluates `python_version` / `python_full_version` comparisons joined by `and`; anything else is refused. */
export function markerHolds(marker: string, pythonVersion: string): boolean {
  return marker.split(/\s+and\s+/).every((part) => {
    const m = /^(python_full_version|python_version)\s*(<=|>=|==|!=|<|>)\s*'([0-9.]+)'$/.exec(part.trim());
    if (!m) throw new Error(`lock marker not supported: ${marker}`);
    const have = m[1] === 'python_version' ? pythonVersion.split('.').slice(0, 2).join('.') : pythonVersion;
    const c = cmpVersion(have, m[3]!);
    return { '<': c < 0, '<=': c <= 0, '>': c > 0, '>=': c >= 0, '==': c === 0, '!=': c !== 0 }[m[2] as '<'];
  });
}

/** The pins that apply to this Python version, by normalised name. */
export function expectedPackages(pins: LockPin[], pythonVersion: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pins) if (p.marker === null || markerHolds(p.marker, pythonVersion)) out[p.name] = p.version;
  return out;
}

export const sha256Hex = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

export function envPython(envDir: string): string {
  return process.platform === 'win32' ? join(envDir, 'Scripts', 'python.exe') : join(envDir, 'bin', 'python3');
}

export function envBin(envDir: string): string {
  return join(envDir, process.platform === 'win32' ? 'Scripts' : 'bin');
}

/**
 * Run isolated (`-I`: no PYTHONPATH, no user site, no current directory on sys.path) with a filtered
 * environment; prints JSON. Every location is a real path, so the check sees where code really loads from.
 */
const PROBE = `
import json, os, sys, sysconfig, importlib, importlib.metadata as md
R = os.path.realpath
mods, files = {}, {}
for m in sys.argv[1:]:
    try:
        mod = importlib.import_module(m); mods[m] = None
        f = getattr(mod, "__file__", None); files[m] = R(f) if f else None
    except Exception as e:
        mods[m] = repr(e); files[m] = None
dists, paths = {}, {}
for d in md.distributions():
    n = d.metadata["Name"]; dists[n] = d.version
    p = getattr(d, "_path", None); paths[n] = R(str(p)) if p is not None else None
sp = sysconfig.get_paths()
print(json.dumps({"version": "%d.%d.%d" % sys.version_info[:3], "executable": sys.executable, "prefix": sys.prefix, "base_prefix": sys.base_prefix,
  "packages": dists, "modules": mods, "dist_paths": paths, "module_files": files, "sys_path": [R(x) for x in sys.path],
  "site_packages": sorted({R(sp["purelib"]), R(sp["platlib"])}), "stdlib": sorted({R(sp["stdlib"]), R(sp["platstdlib"])})}))
`;

export interface Probe {
  version: string; executable: string; prefix: string; base_prefix: string; packages: Record<string, string>; modules: Record<string, string | null>;
  /** Real path of each distribution's metadata directory (null when unknown). */
  dist_paths: Record<string, string | null>;
  /** Real path of each locked module's file (null when it did not import). */
  module_files: Record<string, string | null>;
  sys_path: string[];
  site_packages: string[];
  stdlib: string[];
}

export type ProbeFn = (python: string) => Probe;

export const probePython: ProbeFn = (python) => {
  const r = spawnSync(python, ['-I', '-c', PROBE, ...MODULES], { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH ?? '', PYTHONDONTWRITEBYTECODE: '1' } });
  if (r.error) throw new Error(`${python}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${python} failed: ${r.stderr.trim().split('\n').pop() ?? ''}`);
  return JSON.parse(r.stdout) as Probe;
};

export interface EnvCheck { ok: boolean; python: string; problems: string[]; info: PythonEnvInfo | null }

const realOr = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

/**
 * Proves that `p` (an `-I` probe of the interpreter) is the virtual environment in `envDir`: its
 * `sys.prefix` is that directory (real paths) and differs from `sys.base_prefix`, and, unless
 * `requireCfg` is false (unit tests with an injected probe), `pyvenv.cfg` is there. Null when proven.
 */
export function notOurVenv(envDir: string, p: Pick<Probe, 'prefix' | 'base_prefix'>, requireCfg = true): string | null {
  if (requireCfg && !existsSync(join(envDir, 'pyvenv.cfg'))) return `${envDir} holds no pyvenv.cfg`;
  if (p.prefix === p.base_prefix) return `its interpreter is not in a virtual environment (sys.prefix ${p.prefix} equals sys.base_prefix)`;
  if (realOr(p.prefix) !== realOr(envDir)) return `its interpreter's sys.prefix ${p.prefix} is not the virtual environment in ${envDir}`;
  return null;
}

/** Written first, into the empty directory this command just created: the proof that it made it. */
export const OWNER_FILE = '.ugas-bench-owner';
export const OWNER_TEXT = 'made by pnpm bench:python-env\n';
/** Written once, last, at the end of a build from nothing: the digest of every other entry and the .pth files. */
export const DIGEST_FILE = '.ugas-bench-digest.json';
export const REBUILD_HINT = 'rebuild it with pnpm bench:python-env --rebuild';

/** True when `envDir` is a real directory (not a link) holding the marker this command writes. */
export function ownedByUs(envDir: string): boolean {
  try {
    if (!lstatSync(envDir).isDirectory()) return false;
    const m = join(envDir, OWNER_FILE);
    return lstatSync(m).isFile() && readFileSync(m, 'utf8') === OWNER_TEXT;
  } catch { return false; }
}

/** Removes an environment this command made: write permission back first (links skipped), then the tree. Refuses anything without the marker. */
export function removeOwnedEnv(envDir: string): void {
  if (!ownedByUs(envDir)) throw new Error(`${envDir} holds no ${OWNER_FILE} marker from pnpm bench:python-env; it is left as it is`);
  setEnvWritable(envDir, true);
  rmSync(envDir, { recursive: true });
}

/**
 * A digest of the whole environment: every entry below `envDir` (not the root, not the digest file)
 * with its type, a link's target, and a file's sha256 over its contents (a few megabytes in all).
 */
export function envDigest(envDir: string): string {
  const lines: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (rel === '' && name === DIGEST_FILE) continue;
      const abs = join(dir, name);
      const r = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) lines.push(`l ${r} -> ${readlinkSync(abs)}`);
      else if (st.isDirectory()) { lines.push(`d ${r}`); walk(abs, r); }
      else lines.push(`f ${r} ${sha256Hex(readFileSync(abs))}`);
    }
  };
  walk(envDir, '');
  return sha256Hex(lines.join('\n'));
}

/** Every `.pth` file in a `site-packages` below `envDir`, relative, sorted. */
export function pthFiles(envDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const r = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(abs);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(abs, r);
      else if (name.endsWith('.pth') && rel.split('/').pop() === 'site-packages') out.push(r);
    }
  };
  walk(envDir, '');
  return out;
}

export function writeEnvDigest(envDir: string): void {
  writeFileSync(join(envDir, DIGEST_FILE), `${JSON.stringify({ sha256: envDigest(envDir), pth: pthFiles(envDir) })}\n`);
}

function digestProblems(envDir: string): string[] {
  if (!ownedByUs(envDir)) return [`${envDir} holds no ${OWNER_FILE} marker, so pnpm bench:python-env did not make it`];
  let stored: { sha256: string; pth: string[] };
  try { stored = JSON.parse(readFileSync(join(envDir, DIGEST_FILE), 'utf8')) as typeof stored; } catch { return [`${envDir} holds no readable ${DIGEST_FILE}, so its build did not finish`]; }
  const out: string[] = [];
  const known = new Set(stored.pth ?? []);
  for (const f of pthFiles(envDir)) if (!known.has(f)) out.push(`${f} was not there at build time`);
  if (stored.sha256 !== envDigest(envDir)) out.push(`files in ${envDir} changed since pnpm bench:python-env built it`);
  return out;
}

const inside = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * Where code loads from: site-packages inside the environment, every distribution and locked module in
 * it, and every sys.path entry inside the environment or the base interpreter's standard library (or
 * its zip beside it).
 */
export function locationProblems(envDir: string, p: Probe): string[] {
  const root = realOr(envDir);
  const out: string[] = [];
  const site = p.site_packages ?? [];
  for (const s of site) if (!inside(s, root)) out.push(`site-packages ${s} is outside ${envDir}`);
  const inSite = (x: string): boolean => site.some((s) => inside(x, s)) && inside(x, root);
  for (const [n, d] of Object.entries(p.dist_paths ?? {})) if (d === null || !inSite(d)) out.push(`distribution ${n} is loaded from outside ${envDir}: ${d ?? 'unknown location'}`);
  for (const [m, f] of Object.entries(p.module_files ?? {})) if (p.modules[m] === null && (f === null || !inSite(f))) out.push(`module ${m} is loaded from outside ${envDir}: ${f ?? 'unknown location'}`);
  const std = p.stdlib ?? [];
  const zipOk = (x: string): boolean => x.endsWith('.zip') && std.some((s) => dirname(x) === dirname(s) && basename(x).startsWith('python'));
  for (const x of p.sys_path ?? []) if (!inside(x, root) && !std.some((s) => inside(x, s)) && !zipOk(x)) out.push(`sys.path holds ${x}, outside ${envDir} and the standard library`);
  return out;
}

function cfgProblem(envDir: string): string | null {
  let text: string;
  try { text = readFileSync(join(envDir, 'pyvenv.cfg'), 'utf8'); } catch { return `${envDir} holds no pyvenv.cfg`; }
  return /^\s*include-system-site-packages\s*=\s*false\s*$/m.test(text) ? null : `${envDir}/pyvenv.cfg does not say include-system-site-packages = false`;
}

/**
 * Adds or removes write permission on everything below `envDir` and on itself. Symlinks are skipped,
 * never followed: a virtual environment's `bin/python3` links to the host interpreter.
 */
export function setEnvWritable(envDir: string, writable: boolean): void {
  const apply = (p: string, mode: number): void => chmodSync(p, writable ? mode | 0o200 : mode & ~0o222);
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (writable) apply(abs, st.mode); walk(abs); if (!writable) apply(abs, st.mode); } else apply(abs, st.mode);
    }
  };
  const st = lstatSync(envDir);
  if (writable) apply(envDir, st.mode);
  walk(envDir);
  if (!writable) apply(envDir, st.mode);
}

/**
 * Checks the environment against the lock: interpreter present and supported, the virtual environment
 * in `envDir`, installed set equal to the lock (names and versions, nothing missing, nothing extra
 * beyond pip, setuptools and wheel), modules import, every location inside the environment, and (unless
 * a probe is injected) `include-system-site-packages = false`, the marker, no new `.pth` file and the
 * digest unchanged since the build. `building`: the digest is not written yet, so it is not checked.
 */
export function checkPythonEnv(options: { envDir?: string; lockFile?: string; probe?: ProbeFn; building?: boolean } = {}): EnvCheck {
  const envDir = options.envDir ?? pythonEnvDir();
  const python = envPython(envDir);
  const problems: string[] = [];
  let lockText: string;
  let pins: LockPin[];
  try {
    lockText = normalizeLock(readFileSync(options.lockFile ?? LOCK_FILE, 'utf8'));
    pins = parseLock(lockText);
  } catch (e) {
    return { ok: false, python, problems: [`lock: ${(e as Error).message}`], info: null };
  }
  if (!options.probe && !existsSync(python)) return { ok: false, python, problems: [`no interpreter at ${python}; run pnpm bench:python-env`], info: null };
  let p: Probe;
  try { p = (options.probe ?? probePython)(python); } catch (e) { return { ok: false, python, problems: [(e as Error).message], info: null }; }
  const minor = p.version.split('.').slice(0, 2).join('.');
  if (!(SUPPORTED_PYTHON as readonly string[]).includes(minor)) problems.push(`Python ${p.version} is not supported (supported: ${SUPPORTED_PYTHON.join(', ')})`);
  const notOurs = notOurVenv(envDir, p, !options.probe);
  if (notOurs !== null) problems.push(`${python} is not a virtual environment made by pnpm bench:python-env: ${notOurs}`);
  const want = expectedPackages(pins, p.version);
  const have: Record<string, string> = {};
  for (const [n, v] of Object.entries(p.packages)) if (!TOOLING.has(normalizeName(n))) have[normalizeName(n)] = v;
  for (const [n, v] of Object.entries(want)) {
    if (have[n] === undefined) problems.push(`${n} ${v} is locked but not installed`);
    else if (have[n] !== v) problems.push(`${n} is ${have[n]}, the lock pins ${v}`);
  }
  for (const [n, v] of Object.entries(have)) if (want[n] === undefined) problems.push(`${n} ${v} is installed but not in the lock`);
  for (const [m, err] of Object.entries(p.modules)) if (err !== null) problems.push(`import ${m} failed: ${err}`);
  problems.push(...locationProblems(envDir, p));
  if (!options.probe) {
    const c = cfgProblem(envDir); if (c !== null) problems.push(c);
    if (!options.building) problems.push(...digestProblems(envDir));
  }
  const packages: Record<string, string> = {};
  for (const n of Object.keys(have).sort()) packages[n] = have[n]!;
  return { ok: problems.length === 0, python: p.executable, problems, info: { version: p.version, packages, lock_sha256: sha256Hex(lockText) } };
}

/**
 * The agent's Python variables: the environment's `bin` first on PATH, `VIRTUAL_ENV` set, and user
 * site-packages off. PYTHONPATH and PYTHONHOME are never passed (see ENV_PASS).
 */
export function pythonEnvVars(envDir: string, path: string | undefined): Record<string, string> {
  return { PATH: path ? `${envBin(envDir)}${delimiter}${path}` : envBin(envDir), VIRTUAL_ENV: envDir, PYTHONNOUSERSITE: '1' };
}
