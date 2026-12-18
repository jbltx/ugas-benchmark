import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SkillInfo } from '../result.ts';

const EXCLUDED = new Set(['tests', 'evals', '__pycache__', 'node_modules']);

function excluded(name: string): boolean {
  return name.startsWith('.') || EXCLUDED.has(name);
}

/** The skill folders in `skillsDir`: each holds a `SKILL.md`. Sorted. */
export function listSkills(skillsDir: string): string[] {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !excluded(e.name))
    .filter((e) => { try { return statSync(join(skillsDir, e.name, 'SKILL.md')).isFile(); } catch { return false; } })
    .map((e) => e.name)
    .sort();
}

/** Relative paths of the files that are copied, sorted, with `/` separators. */
function files(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    if (excluded(e.name)) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...files(dir, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}

/** sha256 over each file's relative path and contents, in sorted path order. */
export function hashSkill(dir: string): string {
  const h = createHash('sha256');
  for (const rel of files(dir)) {
    const body = readFileSync(join(dir, rel));
    h.update(`${rel}\0${body.length}\0`);
    h.update(body);
  }
  return h.digest('hex');
}

/** Copy every skill to `<workdir>/.claude/skills/<name>/`, leaving out tests, evals, caches and dot files. */
export function installSkills(skillsDir: string, workdir: string): SkillInfo[] {
  const names = listSkills(skillsDir);
  if (names.length === 0) throw new Error(`${skillsDir}: holds no skill folder with a SKILL.md`);
  return names.map((name) => {
    const src = join(skillsDir, name);
    const dest = join(workdir, '.claude', 'skills', name);
    for (const rel of files(src)) {
      mkdirSync(join(dest, rel, '..'), { recursive: true });
      copyFileSync(join(src, rel), join(dest, rel));
    }
    return { name, sha256: hashSkill(dest) };
  });
}
