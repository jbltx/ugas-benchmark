/*
 * PROPOSAL: the shapes below follow the proposed ugas-js grading API
 * (`gradeScenarioDir` from `@ugas/runtime/node`, `runtimeInfo` from `@ugas/runtime`).
 * They are not final. Recheck every type here when the ugas-js branch lands.
 */
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ScenarioPlayer } from '../player.ts';
import type { RuntimeInfo, ScenarioResult } from '../result.ts';

interface GradeOptions { step?: number; relTol?: number; absTol?: number; trace?: boolean }
/** `not-implemented` always comes with `status: 'unsupported'`. */
export type GradeErrorCode = 'data-invalid' | 'data-refused' | 'not-implemented' | 'scenario-invalid' | 'scenario-missing' | 'runtime-error';
export interface GradeError { stage: 'data' | 'scenario' | 'runtime'; code: GradeErrorCode; message: string; issues?: { path: string; message: string }[] }
interface NodeModule { gradeScenarioDir(dataDir: string, scenario: unknown, options?: GradeOptions): ScenarioResult }
interface RootModule { runtimeInfo(): { version: string; spec: string } }

const PACKAGE = '@ugas/runtime';

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** The real checkout directory of the package, through any pnpm link. */
function packageDir(): string | null {
  try {
    const require = createRequire(import.meta.url);
    return realpathSync(dirname(require.resolve(`${PACKAGE}/package.json`)));
  } catch {
    try {
      const url = import.meta.resolve(PACKAGE);
      let dir = dirname(fileURLToPath(url));
      for (let i = 0; i < 5; i += 1) {
        try {
          realpathSync(join(dir, 'package.json'));
          return realpathSync(dir);
        } catch {
          dir = dirname(dir);
        }
      }
    } catch {
      // not resolvable
    }
    return null;
  }
}

function gitState(dir: string | null): { commit: string | null; dirty: boolean | null } {
  if (dir === null) return { commit: null, dirty: null };
  try {
    const commit = git(dir, ['rev-parse', 'HEAD']).trim();
    const dirty = git(dir, ['status', '--porcelain']).trim() !== '';
    return { commit, dirty };
  } catch {
    return { commit: null, dirty: null };
  }
}

/** Returns null when `@ugas/runtime` cannot be resolved. */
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

  const { version } = rootModule.runtimeInfo();
  const info: RuntimeInfo = { name: PACKAGE, version, ...gitState(packageDir()) };
  return {
    info: () => ({ ...info }),
    // Stored as given, never rewritten.
    play: (dataDir, scenario) => nodeModule.gradeScenarioDir(dataDir, scenario, { trace: true }),
  };
}
