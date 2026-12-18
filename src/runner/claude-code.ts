/*
 * NOT YET RUN AGAINST A REAL MODEL. This driver has only been tested against a stub
 * executable. Check every flag, the stream format and the parsed fields on the first
 * approved run, and fix this comment then.
 *
 * Sources for flag and field names (checked 2026-12-18, Claude Code 2.1.352):
 * - Flags: `claude --help` and https://code.claude.com/docs/en/cli-reference.md
 *   (-p with the prompt as its argument, --output-format stream-json, --verbose, --model, --effort, --permission-mode,
 *   --allowedTools, --setting-sources, --strict-mcp-config, --no-session-persistence).
 *   `stream-json` needs `--verbose`: https://code.claude.com/docs/en/headless.md
 * - Permission rule syntax (`Edit(//abs/**)`, `Bash(python3 *)`, `WebFetch(domain:...)`):
 *   https://code.claude.com/docs/en/permissions.md#permission-rule-syntax
 * - Stream messages: `SDKSystemMessage` (type "system", subtype "init", `model`) and
 *   `SDKResultMessage` (type "result", subtype, is_error, duration_ms, num_turns,
 *   total_cost_usd, usage.input_tokens / output_tokens / cache_read_input_tokens /
 *   cache_creation_input_tokens, modelUsage keyed by model name):
 *   https://code.claude.com/docs/en/agent-sdk/typescript.md (SDKResultMessage, SDKSystemMessage, ModelUsage)
 * - Tool calls in assistant messages (content blocks of type "tool_use" with `name` and
 *   `input`) follow the Messages API; the input keys read by `touchedPaths` are a guess
 *   to verify on the first run.
 *
 * To check on the first approved run: the stream-json line shapes; the tool_use input keys;
 * that `dontAsk` with this allow list lets the agent read its skills, write YAML, run the
 * skills' scripts and fetch the spec site; and that `--setting-sources project` plus
 * `--strict-mcp-config` keep user skills, plugins, MCP servers and the global CLAUDE.md out
 * (read the init message's `skills`, `plugins`, `mcp_servers` and `tools`).
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TokenUsage } from '../result.ts';
import type { AgentDriver, AgentRunInfo, AgentRunRequest } from './types.ts';

export const TRANSCRIPT = 'transcript.jsonl';

export interface ClaudeCodeOptions {
  /** Path to the `claude` executable. Tests pass a stub. */
  bin?: string;
}

/** The permission settings for one work directory: write there, run Python, fetch the spec site, nothing else. */
export function claudePermissions(workdir: string): { mode: string; allowedTools: string[]; settingSources: string; strictMcpConfig: boolean } {
  const w = `/${workdir}/**`; // `//abs/path` anchors an absolute path.
  return {
    mode: 'dontAsk',
    allowedTools: [`Read(${w})`, `Glob(${w})`, `Grep(${w})`, `Edit(${w})`, `Write(${w})`, 'Skill', 'Bash(python3 *)', 'WebFetch(domain:ugas.jbltx.com)'],
    settingSources: 'project',
    strictMcpConfig: true,
  };
}

/**
 * The documented form `claude -p "<prompt>" --allowedTools "A,B"` (headless.md): the brief
 * is the prompt argument, verbatim, right after `-p`. Stdin is closed.
 */
export function claudeArgs(req: Pick<AgentRunRequest, 'workdir' | 'brief' | 'model' | 'effort'>): string[] {
  const p = claudePermissions(req.workdir);
  const args = ['-p', req.brief, '--output-format', 'stream-json', '--verbose', '--permission-mode', p.mode,
    '--allowedTools', p.allowedTools.join(','), '--setting-sources', p.settingSources, '--no-session-persistence'];
  if (p.strictMcpConfig) args.push('--strict-mcp-config');
  if (req.model) args.push('--model', req.model);
  if (req.effort) args.push('--effort', req.effort);
  return args;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

export interface ParsedStream {
  model: string | null;
  result: Record<string, unknown> | null;
  touchedPaths: string[];
}

/** Parse stream-json lines. Lines that are not JSON objects are skipped. */
export function parseStream(text: string): ParsedStream {
  let model: string | null = null;
  let result: Record<string, unknown> | null = null;
  const touched: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let msg: Record<string, unknown>;
    try {
      const v = JSON.parse(line);
      if (v === null || typeof v !== 'object' || Array.isArray(v)) continue;
      msg = v;
    } catch { continue; }
    if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.model === 'string') model = msg.model;
    if (msg.type === 'result') result = msg;
    if (msg.type === 'assistant') {
      const content = (msg.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as Array<{ type?: unknown; input?: Record<string, unknown> }>) {
        if (block?.type !== 'tool_use' || !block.input) continue;
        for (const key of ['file_path', 'path', 'notebook_path']) {
          if (typeof block.input[key] === 'string') touched.push(block.input[key] as string);
        }
        if (typeof block.input.command === 'string') {
          touched.push(...block.input.command.split(/[\s'"=]+/).filter((t) => t.startsWith('/') || t.startsWith('~')));
        }
      }
    }
  }
  return { model, result, touchedPaths: touched };
}

function tokens(usage: unknown): TokenUsage | null {
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === null || output === null) return null;
  const t: TokenUsage = { input, output };
  const read = num(u.cache_read_input_tokens);
  const write = num(u.cache_creation_input_tokens);
  if (read !== null) t.cache_read = read;
  if (write !== null) t.cache_write = write;
  return t;
}

/** The model with the most output tokens in `modelUsage`, when the init message named none. */
function modelFromUsage(modelUsage: unknown): string | null {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const entries = Object.entries(modelUsage as Record<string, { outputTokens?: unknown }>);
  entries.sort((a, b) => (num(b[1]?.outputTokens) ?? 0) - (num(a[1]?.outputTokens) ?? 0) || (a[0] < b[0] ? -1 : 1));
  return entries[0]?.[0] ?? null;
}

export class ClaudeCodeDriver implements AgentDriver {
  readonly name = 'claude-code';
  readonly callsModel = true;
  private readonly bin: string;
  private lastPermissions: Record<string, unknown> | null = null;

  constructor(options: ClaudeCodeOptions = {}) {
    this.bin = options.bin ?? 'claude';
  }

  get permissions(): Record<string, unknown> | null {
    return this.lastPermissions;
  }

  async version(): Promise<string> {
    const r = spawnSync(this.bin, ['--version'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${this.bin} --version failed: ${r.error?.message ?? r.stderr.trim()}`);
    return r.stdout.trim().split(/\s+/)[0] ?? '';
  }

  async run(req: AgentRunRequest): Promise<AgentRunInfo> {
    const p = claudePermissions(req.workdir);
    // Record the paths relative to the work directory so records do not hold machine paths.
    this.lastPermissions = { ...p, allowedTools: p.allowedTools.map((t) => t.replace(`/${req.workdir}`, '//<workdir>')) };
    const transcriptPath = join(req.runDir, TRANSCRIPT);
    const out = openSync(transcriptPath, 'w');
    const start = performance.now();
    let stderr = '';
    const { code, timedOut, spawnError } = await new Promise<{ code: number | null; timedOut: boolean; spawnError: string | null }>((done) => {
      const child = spawn(this.bin, claudeArgs(req), { cwd: req.workdir, stdio: ['ignore', out, 'pipe'] });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      }, req.timeoutMs);
      child.stderr!.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
      child.on('error', (e) => { clearTimeout(timer); done({ code: null, timedOut, spawnError: e.message }); });
      child.on('close', (c) => { clearTimeout(timer); done({ code: c, timedOut, spawnError: null }); });
    });
    closeSync(out);
    const wall = (performance.now() - start) / 1000;
    const parsed = parseStream(readFileSync(transcriptPath, 'utf8'));
    const r = parsed.result;

    let exit: AgentRunInfo['exit'] = 'ok';
    let error: string | null = null;
    if (timedOut) { exit = 'timeout'; error = `timed out after ${req.timeoutMs} ms`; }
    else if (spawnError) { exit = 'error'; error = `cannot start ${this.bin}: ${spawnError}`; }
    else if (code !== 0) { exit = 'error'; error = `exit code ${code}${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}`; }
    else if (r === null) { exit = 'error'; error = 'no result message in the output'; }
    else if (r.is_error === true || r.subtype !== 'success') { exit = 'error'; error = `result ${String(r.subtype)}${r.is_error === true ? ' (is_error)' : ''}`; }

    return {
      model: parsed.model ?? modelFromUsage(r?.modelUsage) ?? req.model,
      effort: req.effort,
      tokens: tokens(r?.usage),
      cost_usd: num(r?.total_cost_usd),
      wall_time_s: wall,
      turns: num(r?.num_turns),
      exit,
      error,
      transcript: TRANSCRIPT,
      // Without a result message the transcript is not trusted as complete: not checked.
      touchedPaths: r === null ? null : parsed.touchedPaths,
    };
  }
}
