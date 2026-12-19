// The runner's results layout, shared with the results site so both read one definition.
//
//   <out>/<batch>/summary.json              the batch summary (runner)
//   <out>/<batch>/<task>/<n>/record.json    one run's record (runner)
//   <out>/<batch>/<task>/<n>/ugas/          the archived agent output (agent-written content)
//   <out>/<batch>/<task>/.snapshot-*/       a snapshot kept when archiving failed (agent-written content)
//   .<name>.<pid>.<hex>.tmp, .ugas-tmp.*    temporary files of an interrupted write (runner scratch)
//
// The directories the runner names itself (batch id, task id, run number) never start with a dot and are
// never `ugas`. Everything the runner leaves beside them on failure or interrupt starts with a dot.

/** A run's record, written by the runner in the run directory. */
export const RECORD_FILE = 'record.json';
/** The archive of the agent's output inside a run directory. Its contents are agent-written. */
export const ARCHIVE_DIR = 'ugas';
/** Prefix of the snapshot directory made beside a run directory; kept when archiving fails. Its contents are agent-written. */
export const SNAPSHOT_PREFIX = '.snapshot-';

/**
 * Whether a directory entry named `name` can be part of the runner's own path to a run (a batch, task or
 * run number directory). False for the archive and for every dot name: snapshots, temporary files and any
 * other leftover. A task whose id is `ugas` would be taken for an archive and is not supported.
 */
export const isLayoutDir = (name: string): boolean => !name.startsWith('.') && name !== ARCHIVE_DIR;
