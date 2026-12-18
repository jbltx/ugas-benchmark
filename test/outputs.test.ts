import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkOutputs, publishOutputs, writeOutputs } from '../src/outputs.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'outputs-')); dirs.push(d); return d; };

function caseInsensitive(dir: string): boolean {
  writeFileSync(join(dir, 'CaseProbe'), '');
  const yes = existsSync(join(dir, 'caseprobe'));
  rmSync(join(dir, 'CaseProbe'));
  return yes;
}

describe('checkOutputs', () => {
  it('refuses names in one directory that differ only by case or Unicode normalisation, on every filesystem', () => {
    const d = tmp();
    expect(() => checkOutputs([{ path: join(d, 'r', 'G01.json'), text: '' }, { path: join(d, 'r', 'g01.json'), text: '' }])).toThrow(/same file/);
    expect(() => checkOutputs([{ path: join(d, 'caf\u00e9.json'), text: '' }, { path: join(d, 'cafe\u0301.json'), text: '' }])).toThrow(/same file/);
    expect(readdirSync(d)).toEqual([]);
  });

  it('refuses an output that is an ancestor of another output or of a required directory', () => {
    const d = tmp();
    expect(() => checkOutputs([{ path: join(d, 'r', 'a.json'), text: '' }, { path: join(d, 'r'), text: '' }])).toThrow(/inside/);
    expect(() => checkOutputs([{ path: join(d, 'r'), text: '' }], [join(d, 'r', 'sub')])).toThrow(/inside/);
    expect(readdirSync(d)).toEqual([]);
  });

  it('refuses an existing directory and a dangling symlink', () => {
    const d = tmp();
    mkdirSync(join(d, 'dir'));
    symlinkSync(join(d, 'missing'), join(d, 'link'));
    expect(() => checkOutputs([{ path: join(d, 'dir'), text: '' }])).toThrow(/refusing to overwrite/);
    expect(() => checkOutputs([{ path: join(d, 'link'), text: '' }])).toThrow(/refusing to overwrite/);
  });
});

describe('publishOutputs', () => {
  it('never replaces a dangling symlink, even without the preflight', () => {
    const d = tmp();
    symlinkSync(join(d, 'missing'), join(d, 'link'));
    expect(() => publishOutputs([{ path: join(d, 'link'), text: 'x' }])).toThrow(/EEXIST/);
    expect(readdirSync(d)).toEqual(['link']);
    expect(existsSync(join(d, 'missing'))).toBe(false);
  });

  it('fails on a destination another writer created after the preflight, leaving its file and nothing else', () => {
    const d = tmp();
    const outputs = [{ path: join(d, 'new', 'a.json'), text: 'mine-a' }, { path: join(d, 'new', 'b.json'), text: 'mine-b' }];
    checkOutputs(outputs);
    mkdirSync(join(d, 'new'));
    writeFileSync(join(d, 'new', 'b.json'), 'theirs');
    expect(() => publishOutputs(outputs)).toThrow(/EEXIST/);
    expect(readdirSync(join(d, 'new'))).toEqual(['b.json']);
    expect(readFileSync(join(d, 'new', 'b.json'), 'utf8')).toBe('theirs');
  });

  it('rolls back every output and created directory when a publication fails midway', () => {
    const d = tmp();
    const outputs = [{ path: join(d, 'x', 'y', 'a.json'), text: 'a' }, { path: join(d, 'x', 'y', 'b.json'), text: 'b' }, { path: join(d, 'x', 'c.json'), text: 'c' }];
    let calls = 0;
    const link = (from: string, to: string) => { calls += 1; if (calls === 3) throw new Error('disk full'); linkSync(from, to); };
    expect(() => writeOutputs(outputs, [], link)).toThrow(/disk full/);
    expect(readdirSync(d)).toEqual([]);
  });

  it('refuses a case alias on a case-insensitive filesystem without replacing it', (ctx) => {
    const d = tmp();
    if (!caseInsensitive(d)) ctx.skip();
    writeFileSync(join(d, 'G01.json'), 'old');
    expect(() => publishOutputs([{ path: join(d, 'g01.json'), text: 'new' }])).toThrow(/EEXIST/);
    expect(readdirSync(d)).toEqual(['G01.json']);
    expect(readFileSync(join(d, 'G01.json'), 'utf8')).toBe('old');
  });
});
