import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify, type ScenarioResult } from './result.ts';

/**
 * Write each scenario result to `<dir>/<scenario-id>.json`, the file the ugas-js viewer's replay page
 * loads: the result object as graded. Throws before writing anything when a file already exists or a
 * scenario id cannot be a file name. Returns the written paths.
 */
export function writeReplays(dir: string, scenarios: ScenarioResult[]): string[] {
  const files = scenarios.map((s) => {
    if (!/^[A-Za-z0-9._-]+$/.test(s.scenario) || s.scenario.startsWith('.')) throw new Error(`scenario id ${JSON.stringify(s.scenario)} cannot be a file name`);
    return { path: join(dir, `${s.scenario}.json`), result: s };
  });
  const seen = new Set<string>();
  for (const { path } of files) {
    if (seen.has(path)) throw new Error(`two scenarios would write ${path}`);
    seen.add(path);
    if (existsSync(path)) throw new Error(`refusing to overwrite ${path}`);
  }
  mkdirSync(dir, { recursive: true });
  for (const { path, result } of files) writeFileSync(path, stableStringify(result), { flag: 'wx' });
  return files.map((f) => f.path);
}
