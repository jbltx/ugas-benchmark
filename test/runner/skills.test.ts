import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hashSkill, installSkills, listSkills } from '../../src/runner/skills.ts';
import { fakeSkills, tmp } from './helpers.ts';

describe('skills copy', () => {
  it('copies each skill without tests, evals, caches and dot files', () => {
    const src = fakeSkills();
    expect(listSkills(src)).toEqual(['ugas-author']);
    const work = tmp();
    installSkills(src, work);
    const dest = join(work, '.claude', 'skills', 'ugas-author');
    expect(readdirSync(join(work, '.claude', 'skills'))).toEqual(['ugas-author']);
    expect(readdirSync(dest).sort()).toEqual(['SKILL.md', 'scripts']);
    expect(readdirSync(join(dest, 'scripts'))).toEqual(['validate.py']);
  });

  it('gives a stable hash across two copies and a new one when a file changes', () => {
    const src = fakeSkills();
    const [a] = installSkills(src, tmp());
    const [b] = installSkills(src, tmp());
    expect(a!.sha256).toBe(b!.sha256);
    expect(hashSkill(join(src, 'ugas-author'))).toBe(a!.sha256);
    writeFileSync(join(src, 'ugas-author', 'tests', 'test_x.py'), 'changed\n');
    expect(installSkills(src, tmp())[0]!.sha256).toBe(a!.sha256);
    writeFileSync(join(src, 'ugas-author', 'scripts', 'validate.py'), 'print("changed")\n');
    expect(installSkills(src, tmp())[0]!.sha256).not.toBe(a!.sha256);
  });

  it('refuses a directory with no skill', () => {
    expect(() => installSkills(tmp(), tmp())).toThrow(/holds no skill/);
  });
});
