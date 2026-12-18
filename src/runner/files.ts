// Published files and batch directories are created so two runners never share one and a killed
// runner never leaves a half-written file: directories by exclusive create, files by rename.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Write `data` to a fresh temporary file beside `path`, then rename it over `path`. Readers see the old file or the whole new one. */
export function writeAtomic(path: string, data: string): void {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw e;
  }
  closeSync(fd);
  try {
    renameSync(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

export class BatchExistsError extends Error {
  override name = 'BatchExistsError';
}

/**
 * Create `<outRoot>/<id>` exclusively and return the id. With a given id, an existing directory is a
 * `BatchExistsError`. With `makeId`, a collision draws a new id, a few times, so two runners started
 * together never share a batch.
 */
export function reserveBatchDir(outRoot: string, id: string | null, makeId: () => string): string {
  mkdirSync(outRoot, { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    const candidate = id ?? makeId();
    try {
      mkdirSync(join(outRoot, candidate));
      return candidate;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (id !== null) throw new BatchExistsError(`${join(outRoot, candidate)} already exists; use another --run-id or --out`);
      if (attempt >= 4) throw new Error(`could not reserve a fresh run directory under ${outRoot}`);
    }
  }
}
