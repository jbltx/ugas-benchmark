// The one place that knows the ugas-js replay viewer's link contract. The viewer page takes the whole
// object `gradeScenarioDir(dir, scenario, { trace: true })` returns, as JSON fetched same-origin, at
// `<viewer>/index.html?replay=1&result=<url of that JSON, relative to the viewer page>`.
// No viewer is built or copied here: `--viewer` names where one will be served beside the site.
import type { ScenarioResult } from '../result.ts';

/** Fields the viewer refuses an object without. */
export const REPLAY_FIELDS = ['scenario', 'status', 'pass', 'checks', 'replay', 'runtime'] as const;

/** Throws unless `input` is a relative URL path of plain segments: no scheme, no leading slash, no `.` or `..`. Returns it with one trailing `/`. */
export function parseViewerPath(input: string): string {
  const trimmed = input.endsWith('/') ? input.slice(0, -1) : input;
  const segments = trimmed.split('/');
  if (trimmed === '' || segments.some((s) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(s) || s === '.' || s === '..')) {
    throw new Error(`--viewer ${JSON.stringify(input)}: must be a relative URL path of plain names (letters, digits, ".", "_", "-"), with no scheme, no leading "/" and no "." or ".." segment`);
  }
  return `${trimmed}/`;
}

/** True when the stored scenario result is the whole grade result the viewer takes, not a trace alone. */
export function replayable(s: ScenarioResult): boolean {
  return REPLAY_FIELDS.every((f) => Object.hasOwn(s, f));
}

/**
 * The replay link for a scenario result written at `jsonPath` (relative to the site root), as an href
 * from a page `pageDepth` directories below the root; null when no viewer path was given.
 */
export function replayLink(viewer: string | null, jsonPath: string, pageDepth: number): string | null {
  if (viewer === null) return null;
  const viewerDepth = viewer.split('/').filter((s) => s !== '').length;
  const fromViewer = `${'../'.repeat(viewerDepth)}${jsonPath}`;
  return `${'../'.repeat(pageDepth)}${viewer}index.html?replay=1&result=${encodeURIComponent(fromViewer)}`;
}
