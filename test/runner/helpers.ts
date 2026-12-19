import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A fresh directory under the OS temp directory, outside any checkout. */
export function tmp(prefix = 'ugas-bench-test-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** A skills dir with one skill, plus files the copy must leave out. */
export function fakeSkills(): string {
  const dir = tmp('ugas-bench-skills-');
  const s = join(dir, 'ugas-author');
  for (const sub of ['scripts', 'tests', 'evals', '__pycache__', 'node_modules', '.hidden']) mkdirSync(join(s, sub), { recursive: true });
  writeFileSync(join(s, 'SKILL.md'), '---\nname: ugas-author\n---\nWrite UGAS YAML.\n');
  writeFileSync(join(s, 'scripts', 'validate.py'), 'print("ok")\n');
  writeFileSync(join(s, 'tests', 'test_x.py'), 'x\n');
  writeFileSync(join(s, 'evals', 'e.json'), '{}\n');
  writeFileSync(join(s, '__pycache__', 'v.pyc'), 'x');
  writeFileSync(join(s, 'node_modules', 'm.js'), 'x');
  writeFileSync(join(s, '.hidden', 'h'), 'x');
  writeFileSync(join(s, '.DS_Store'), 'x');
  mkdirSync(join(dir, '.git'));
  mkdirSync(join(dir, 'tests'));
  return dir;
}

/** Write an executable Node script and return its path. */
export function stubExecutable(body: string): string {
  const path = join(tmp('ugas-bench-stub-'), 'claude');
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
