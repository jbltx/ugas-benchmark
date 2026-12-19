// Every path the runner takes from the user, resolved once at the edge, the way the base runner did
// (`realish`: symlinks followed, a missing tail appended as names) except that `..` after a symlink is
// taken from where the symlink points (the kernel's reading), never cleaned as text. `--skills-dir` keeps
// its final name as given (`namedPath`), as before. The guards, the sandbox profile, the preflight
// probes, the leak check and every run then use these values and nothing else.
import { join } from 'node:path';
import { pythonEnvDir } from './python-env.ts';
import { defaultRunsRoot, namedPath, realish, REPO_ROOT, type NamedPath } from './workdir.ts';

export interface RunnerPaths {
  runsRoot: string;
  outRoot: string;
  protect: string[];
  /** Resolved whole: a symlink to a valid environment is used where it leads. */
  envDir: string;
  skillsDir: NamedPath | null;
}

/** Throws only on a file-system error other than the ones that prove a component is not there. */
export function runnerPaths(o: { runsDir?: string; out?: string; protect?: string[]; skillsDir?: string; env?: NodeJS.ProcessEnv; cwd?: string; platform?: NodeJS.Platform; home?: string }): RunnerPaths {
  const cwd = o.cwd ?? process.cwd();
  return {
    runsRoot: realish(o.runsDir ?? defaultRunsRoot(), cwd),
    outRoot: realish(o.out ?? join(REPO_ROOT, 'results'), cwd),
    protect: (o.protect ?? []).map((p) => realish(p, cwd)),
    envDir: realish(pythonEnvDir(o.env ?? process.env, o.platform, o.home)),
    skillsDir: o.skillsDir === undefined ? null : namedPath(o.skillsDir, cwd),
  };
}
