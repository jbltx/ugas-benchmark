// Build the static results site from result records. Everything is read and checked first; a refusal
// writes nothing. The site is rendered in memory, written into a fresh sibling directory and moved
// into place by rename.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { kindOf, MAX_FILE_BYTES, readDirBounded, walkTree } from '../grader/tree.ts';
import { compareStrings } from '../grader/util.ts';
import { contains } from '../paths.ts';
import { stableStringify, validateResult, type ResultRecord } from '../result.ts';
import { realish, REPO_ROOT } from '../runner/workdir.ts';
import { configKey, flagsOf, gateReasons, outcomeOf, siteData, type RunEntry } from './model.ts';
import { indexPage, runPage, STYLE, taskPage, type AgentFile, type ReplayRef } from './render.ts';
import { parseViewerPath, replayable, replayLink } from './viewer.ts';

export const MARKER = '.ugas-benchmark-site';
export const MARKER_TEXT = 'Written by pnpm bench:site. This directory is rebuilt as a whole.\n';
/** Largest agent-written file embedded whole, and the most embedded per run. */
export const MAX_EMBED_FILE = 64 * 1024;
export const MAX_EMBED_RUN = 256 * 1024;
export const MAX_EMBED_FILES = 200;
/** Directories of the repository whose tracked files a build must never land in. */
export const TRACKED_DIRS = ['.changeset', '.github', 'python', 'sandbox', 'schemas', 'skills', 'src', 'tasks', 'test'];

export class SiteError extends Error {}

export interface BuildOptions { results: string; out: string; preview: boolean; viewer: string | null; tasksDir?: string }

/** A name safe as a file name and URL segment, unique per input through a short digest. */
export function slug(s: string): string {
  const base = s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'x';
  return `${base}-${createHash('sha256').update(s).digest('hex').slice(0, 8)}`;
}

/** Read at most `max` bytes of a regular file without following a symlink at its last component. */
function readBounded(path: string, max: number): { bytes: Buffer; size: number } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SiteError('not a regular file');
    const buf = Buffer.alloc(Math.min(st.size, max));
    let n = 0;
    while (n < buf.length) { const k = readSync(fd, buf, n, buf.length - n, n); if (k === 0) break; n += k; }
    return { bytes: buf.subarray(0, n), size: st.size };
  } finally {
    closeSync(fd);
  }
}

const STRICT = new TextDecoder('utf-8', { fatal: true });

interface Loaded { run: RunEntry; files: AgentFile[]; filesNote: string | null }

/** Every `record.json` under `root` (canonical), validated. Throws a SiteError naming each bad file. */
export function loadRuns(root: string): Loaded[] {
  const tree = walkTree(root);
  if (tree.truncated || tree.problems.length > 0) throw new SiteError(`--results: cannot read the whole directory: ${tree.problems.join('; ')}`);
  const bad: string[] = [];
  const out: Loaded[] = [];
  const recordFiles = tree.entries.filter((e) => e.rel === 'record.json' || e.rel.endsWith('/record.json'));
  for (const e of recordFiles) {
    if (e.kind !== 'file') { bad.push(`${e.rel}: not a regular file (a symlink is never followed)`); continue; }
    if (e.size > MAX_FILE_BYTES) { bad.push(`${e.rel}: larger than ${MAX_FILE_BYTES} bytes`); continue; }
    let record: unknown;
    try { record = JSON.parse(STRICT.decode(readBounded(join(root, e.rel), MAX_FILE_BYTES).bytes)); } catch (err) {
      bad.push(`${e.rel}: not a JSON file (${err instanceof SiteError ? err.message : 'cannot be parsed'})`); continue;
    }
    if (!validateResult(record)) {
      bad.push(`${e.rel}: not a valid result record: ${(validateResult.errors ?? []).slice(0, 3).map((x) => `${x.instancePath || '/'} ${x.message}`).join('; ')}`);
      continue;
    }
    const r = record as ResultRecord;
    const rel = e.rel === 'record.json' ? '.' : e.rel.slice(0, -'/record.json'.length);
    const files = agentFiles(root, rel, tree.entries);
    out.push({ run: { rel, slug: slug(rel), record: r, outcome: outcomeOf(r), config: configKey(r), flags: flagsOf(r) }, ...files });
  }
  if (bad.length > 0) throw new SiteError(`not valid result records, nothing written:\n${bad.map((b) => `  ${b}`).join('\n')}`);
  if (out.length === 0) throw new SiteError('--results holds no record.json; nothing written');
  return out.sort((a, b) => compareStrings(a.run.rel, b.run.rel));
}

/** The archived output under `<run>/ugas/`, from the listing already taken (no symlink in it is followed), bounded. */
function agentFiles(root: string, rel: string, entries: Array<{ rel: string; kind: string; size: number }>): { files: AgentFile[]; filesNote: string | null } {
  const prefix = rel === '.' ? 'ugas/' : `${rel}/ugas/`;
  const mine = entries.filter((e) => e.rel.startsWith(prefix) && e.kind !== 'dir');
  const files: AgentFile[] = [];
  let used = 0;
  for (const e of mine.slice(0, MAX_EMBED_FILES)) {
    const name = e.rel.slice(prefix.length);
    if (e.kind !== 'file') { files.push({ rel: name, text: null, note: `${e.kind === 'symlink' ? 'symlink' : 'special file'}, not shown` }); continue; }
    const room = Math.min(MAX_EMBED_FILE, MAX_EMBED_RUN - used);
    if (room <= 0) { files.push({ rel: name, text: null, note: 'not shown: this page already embeds the most it holds' }); continue; }
    try {
      const { bytes, size } = readBounded(join(root, e.rel), room);
      let text: string;
      if (size <= room) {
        try { text = STRICT.decode(bytes); } catch { files.push({ rel: name, text: null, note: 'not UTF-8 text, not shown' }); continue; }
      } else text = new TextDecoder('utf-8').decode(bytes); // cut mid-file: a split last character shows as a replacement mark
      used += bytes.length;
      files.push({ rel: name, text, note: size > room ? `truncated: showing ${bytes.length} of ${size} bytes` : null });
    } catch {
      files.push({ rel: name, text: null, note: 'cannot be read, not shown' });
    }
  }
  const filesNote = mine.length > MAX_EMBED_FILES ? `truncated: showing ${MAX_EMBED_FILES} of ${mine.length} entries` : null;
  return { files, filesNote };
}

/** Refusals of the publishing gate, one line per record; empty when every record may be published. */
export function gate(runs: RunEntry[]): string[] {
  return runs.flatMap((r) => { const why = gateReasons(r.record); return why.length === 0 ? [] : [`${r.rel}/record.json: ${why.join(', ')}`]; });
}

/** The public brief and title of a task, read from the repository's task folder; never anything else in it. */
function taskInfo(tasksDir: string, id: string, briefSha: Set<string>): { title: string | null; brief: string | null; note: string | null } {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return { title: null, brief: null, note: 'The task id is not a task folder name.' };
  const dir = join(tasksDir, id);
  if (kindOf(dir)?.kind !== 'dir') return { title: null, brief: null, note: 'No such task in this checkout.' };
  let title: string | null = null;
  let brief: string | null = null;
  try { const tj = JSON.parse(STRICT.decode(readBounded(join(dir, 'task.json'), 1 << 20).bytes)); if (typeof tj?.title === 'string') title = tj.title; } catch { /* the title is optional on the page */ }
  let bytes: Buffer | null = null;
  try { bytes = readBounded(join(dir, 'brief.md'), 1 << 20).bytes; brief = STRICT.decode(bytes); } catch { return { title, brief: null, note: 'brief.md cannot be read.' }; }
  const sha = createHash('sha256').update(bytes).digest('hex');
  const note = briefSha.size === 0 || (briefSha.size === 1 && briefSha.has(sha)) ? null : 'This brief differs from the one at least one run was given (brief_sha256).';
  return { title, brief, note };
}

/** The site's files by relative path, rendered in memory. */
export function renderSite(loaded: Loaded[], opts: { preview: boolean; viewer: string | null; tasksDir: string }): Map<string, string> {
  const files = new Map<string, string>();
  const runs = loaded.map((l) => l.run);
  const data = siteData(runs, opts.preview);
  const taskSlugs = new Map(data.tasks.map((t) => [t, slug(t)]));
  const bySlug = new Map(runs.map((r) => [r.slug, r]));
  files.set(MARKER, MARKER_TEXT);
  files.set('style.css', STYLE);
  files.set('data.json', stableStringify(data));
  files.set('index.html', indexPage({ preview: opts.preview, depth: 0 }, data, bySlug, taskSlugs));
  for (const l of loaded) {
    const replays: ReplayRef[] = l.run.record.grade.scenarios.map((s, i) => {
      const name = String(s.scenario);
      if (opts.viewer === null || !replayable(s)) return { scenario: name, href: null };
      const jsonPath = `replays/${l.run.slug}/${String(i).padStart(3, '0')}-${slug(name)}.json`;
      files.set(jsonPath, stableStringify(s));
      return { scenario: name, href: replayLink(opts.viewer, jsonPath, 1) };
    });
    files.set(`runs/${l.run.slug}.html`, runPage({ preview: opts.preview, depth: 1 }, l.run, taskSlugs.get(l.run.record.task)!, l.files, l.filesNote, replays));
  }
  for (const task of data.tasks) {
    const shas = new Set(runs.filter((r) => r.record.task === task).flatMap((r) => (r.record.run.brief_sha256 ? [r.record.run.brief_sha256] : [])));
    const info = taskInfo(opts.tasksDir, task, shas);
    files.set(`tasks/${taskSlugs.get(task)}.html`, taskPage({ preview: opts.preview, depth: 1 }, task, info.title, info.brief, info.note));
  }
  return files;
}

type OutState = { kind: 'missing' } | { kind: 'empty' } | { kind: 'ours' };

/** Where `out` (canonical) may go and what is there now. Throws a SiteError on a refusal. */
export function checkOut(out: string, results: string, tasksDir: string): OutState {
  if (contains(results, out)) throw new SiteError('--out must not be inside --results');
  if (contains(out, results)) throw new SiteError('--out must not hold --results');
  if (contains(tasksDir, out)) throw new SiteError('--out must not be inside a task directory');
  const repo = realish(REPO_ROOT);
  if (out === repo || contains(out, repo)) throw new SiteError('--out must not be the repository or hold it');
  for (const d of TRACKED_DIRS) if (contains(join(repo, d), out)) throw new SiteError(`--out must not be inside the repository's ${d}/ directory`);
  let st;
  try { st = lstatSync(out); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw e;
  }
  if (!st.isDirectory()) throw new SiteError('--out exists and is not a directory');
  const { names, over } = readDirBounded(out, 1000);
  if (!over && names.length === 0) return { kind: 'empty' };
  const m = kindOf(join(out, MARKER));
  if (m?.kind === 'file' && m.size === Buffer.byteLength(MARKER_TEXT) && readFileSync(join(out, MARKER), 'utf8') === MARKER_TEXT) return { kind: 'ours' };
  throw new SiteError('--out exists, is not empty and was not written by this builder; choose another directory');
}

/** Write `files` into a fresh sibling of `out`, then move it into place. Removes only directories this call created or that carry the marker. */
export function publish(out: string, state: OutState, files: Map<string, string>): void {
  const parent = dirname(out);
  mkdirSync(parent, { recursive: true });
  const tag = randomBytes(6).toString('hex');
  const fresh = join(parent, `.${basename(out)}.new-${tag}`);
  mkdirSync(fresh);
  try {
    for (const rel of [...files.keys()].sort(compareStrings)) {
      const path = join(fresh, ...rel.split('/'));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, files.get(rel)!, { flag: 'wx' });
    }
  } catch (e) {
    rmSync(fresh, { recursive: true });
    throw e;
  }
  if (state.kind === 'missing') { renameSync(fresh, out); return; }
  if (state.kind === 'empty') { rmdirSync(out); renameSync(fresh, out); return; }
  const old = join(parent, `.${basename(out)}.old-${tag}`);
  renameSync(out, old);
  renameSync(fresh, out);
  // `old` carried the marker when checked, and this call moved it aside itself.
  if (kindOf(join(old, MARKER))?.kind === 'file') rmSync(old, { recursive: true });
}

/** The whole build: read, check, gate, render, publish. Returns lines to print. */
export function buildSite(opts: BuildOptions): string[] {
  const viewer = opts.viewer === null ? null : parseViewerPath(opts.viewer);
  const results = realish(opts.results);
  const out = realish(opts.out);
  const tasksDir = realish(opts.tasksDir ?? join(REPO_ROOT, 'tasks'));
  if (kindOf(results)?.kind !== 'dir') throw new SiteError('--results is not a directory');
  const state = checkOut(out, results, tasksDir);
  const loaded = loadRuns(results);
  const refused = gate(loaded.map((l) => l.run));
  if (refused.length > 0 && !opts.preview) {
    throw new SiteError(`refused to build a publishable site, nothing written; these records cannot be published (use --preview for a marked preview):\n${refused.map((x) => `  ${x}`).join('\n')}`);
  }
  const files = renderSite(loaded, { preview: opts.preview, viewer, tasksDir });
  publish(out, state, files);
  return [`wrote ${files.size} files for ${loaded.length} runs${opts.preview ? ' (preview)' : ''}`];
}
