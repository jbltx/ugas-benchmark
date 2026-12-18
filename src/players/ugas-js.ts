/*
 * Adapter for the ugas-js grading API (`gradeScenarioDir` from `@ugas/runtime/node`,
 * `runtimeInfo` from `@ugas/runtime`), checked against ugas-js b18b190.
 * The runtime is linked from the pinned clone made by `pnpm runtime:setup`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '@ugas/spec';
import type { ScenarioPlayer } from '../player.ts';
import type { RuntimeInfo, ScenarioResult } from '../result.ts';

interface GradeOptions { step?: number; relTol?: number; absTol?: number; trace?: boolean }
/** `not-implemented` always comes with `status: 'unsupported'`. */
export type GradeErrorCode = 'data-invalid' | 'data-refused' | 'not-implemented' | 'scenario-invalid' | 'scenario-missing' | 'runtime-error';
export interface GradeError { stage: 'data' | 'scenario' | 'runtime'; code: GradeErrorCode; message: string; issues?: { path: string; message: string }[] }
export type { RefusedGrant } from '../result.ts';
interface NodeModule { gradeScenarioDir(dataDir: string, scenario: unknown, options?: GradeOptions): ScenarioResult }
interface RootModule { runtimeInfo(): { name: string; version: string; spec: string } }

const PACKAGE = '@ugas/runtime';

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** The real directory of the package, through the pnpm link. */
function packageDir(): string | null {
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve(PACKAGE)));
    while (!existsSync(join(dir, 'package.json'))) {
      const up = dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
    return realpathSync(dir);
  } catch {
    return null;
  }
}

function gitState(dir: string | null): { commit: string | null; dirty: boolean | null } {
  if (dir === null) return { commit: null, dirty: null };
  try {
    const top = git(dir, ['rev-parse', '--show-toplevel']);
    return { commit: git(top, ['rev-parse', 'HEAD']), dirty: git(top, ['status', '--porcelain']) !== '' };
  } catch {
    return { commit: null, dirty: null };
  }
}

/**
 * Returns null when `@ugas/runtime` cannot be resolved. Throws when it runs another spec
 * version than this repo, since a result must name one spec version.
 */
export async function loadUgasJsPlayer(): Promise<ScenarioPlayer | null> {
  // Variable specifiers keep typecheck independent of the absent package.
  const rootSpec: string = PACKAGE;
  const nodeSpec: string = `${PACKAGE}/node`;
  let nodeModule: NodeModule;
  let rootModule: RootModule;
  try {
    nodeModule = (await import(nodeSpec)) as NodeModule;
    rootModule = (await import(rootSpec)) as RootModule;
  } catch {
    return null;
  }
  if (typeof nodeModule.gradeScenarioDir !== 'function' || typeof rootModule.runtimeInfo !== 'function') return null;

  const { version, spec } = rootModule.runtimeInfo();
  if (spec !== VERSION) {
    throw new Error(`${PACKAGE} ${version} runs @ugas/spec ${spec}, but this benchmark grades ${VERSION}; run pnpm runtime:setup or update the pin`);
  }
  const info: RuntimeInfo = { name: PACKAGE, version, ...gitState(packageDir()) };
  return {
    info: () => ({ ...info }),
    // Stored as given, never rewritten.
    play: (dataDir, scenario) => nodeModule.gradeScenarioDir(dataDir, scenario, { trace: true }),
  };
}
