import { join } from 'node:path';
import { writeOutputs, type Output } from './outputs.ts';
import { stableStringify, type ScenarioResult } from './result.ts';

/**
 * The replay files for `scenarios`: `<dir>/<scenario-id>.json`, the file the ugas-js viewer's replay
 * page loads, holding the result object as graded. Throws when a scenario id cannot be a file name.
 */
export function replayOutputs(dir: string, scenarios: ScenarioResult[], label: string = dir): Output[] {
  return scenarios.map((s) => {
    if (!/^[A-Za-z0-9._-]+$/.test(s.scenario) || s.scenario.startsWith('.')) throw new Error(`scenario id ${JSON.stringify(s.scenario)} cannot be a file name`);
    return { path: join(dir, `${s.scenario}.json`), label: join(label, `${s.scenario}.json`), text: stableStringify(s) };
  });
}

/** Write the replay files, refusing before writing anything when one exists or two collide. Returns the paths. */
export function writeReplays(dir: string, scenarios: ScenarioResult[]): string[] {
  const outputs = replayOutputs(dir, scenarios);
  writeOutputs(outputs);
  return outputs.map((o) => o.path);
}
