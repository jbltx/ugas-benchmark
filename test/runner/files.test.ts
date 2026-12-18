import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BatchExistsError, reserveBatchDir, writeAtomic } from '../../src/runner/files.ts';
import { tmp } from './helpers.ts';

describe('reserveBatchDir', () => {
  it('lets only one of two reservations of the same id succeed', () => {
    const out = tmp();
    const results = [0, 1].map(() => {
      try { return reserveBatchDir(out, 'same', () => 'unused'); } catch (e) { return e; }
    });
    expect(results.filter((r) => r === 'same')).toHaveLength(1);
    expect(results.filter((r) => r instanceof BatchExistsError)).toHaveLength(1);
    expect(readdirSync(out)).toEqual(['same']);
  });

  it('draws a new default id on a collision, so two default reservations get two directories', () => {
    const out = tmp();
    const ids = ['a', 'a', 'b'];
    const makeId = () => ids.shift()!;
    expect(reserveBatchDir(out, null, makeId)).toBe('a');
    expect(reserveBatchDir(out, null, makeId)).toBe('b');
    expect(readdirSync(out).sort()).toEqual(['a', 'b']);
  });

  it('gives up after a few collisions instead of looping', () => {
    const out = tmp();
    mkdirSync(join(out, 'x'));
    expect(() => reserveBatchDir(out, null, () => 'x')).toThrow(/could not reserve/);
  });
});

describe('writeAtomic', () => {
  it('replaces the file whole and leaves no temporary file', () => {
    const dir = tmp();
    const path = join(dir, 'summary.json');
    writeFileSync(path, 'old');
    writeAtomic(path, 'new content');
    expect(readFileSync(path, 'utf8')).toBe('new content');
    expect(readdirSync(dir)).toEqual(['summary.json']);
  });
});
