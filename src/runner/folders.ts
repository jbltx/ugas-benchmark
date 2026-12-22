// Where a driver's agent finds its project configuration and skills, relative to the run's work directory.
import type { AgentDriver } from './types.ts';

export interface AgentFolders {
  /** The agent's project configuration folder, one name at the top of the work directory: snapshotted, hashed before and after, and read only to the agent. */
  readonly configDir: string;
  /** Where the skills are installed, relative to the work directory, inside `configDir`. */
  readonly skillsDir: string;
}

/** Claude Code reads project skills from `.claude/skills` (https://code.claude.com/docs/en/skills.md). */
export const CLAUDE_CODE_FOLDERS: AgentFolders = { configDir: '.claude', skillsDir: '.claude/skills' };

/** The driver's folders; a driver that declares none (the fake driver) gets Claude Code's. */
export function driverFolders(driver: Pick<AgentDriver, 'folders'>): AgentFolders {
  return driver.folders ?? CLAUDE_CODE_FOLDERS;
}
