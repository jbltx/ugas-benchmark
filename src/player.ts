import type { RuntimeInfo, ScenarioResult } from './result.ts';

export type { RuntimeInfo, ScenarioResult } from './result.ts';

/** The boundary between the benchmark and a runtime that plays scenarios. */
export interface ScenarioPlayer {
  info(): RuntimeInfo;
  /**
   * Play one scenario against the data in `dataDir` (`<solutionRoot>/<pack>`, the
   * directory that holds `entities/`). Synchronous. Bad data gives `status: 'error'`,
   * never a throw.
   */
  play(dataDir: string, scenario: unknown): ScenarioResult;
}
