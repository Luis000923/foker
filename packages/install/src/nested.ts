import { relative, resolve } from 'node:path';

/**
 * Opening an agent below the project root (issue #47). Only Claude Code loses configuration there: it reads
 * `.claude/settings.json` from the directory where the session starts (code.claude.com/docs/en/settings).
 */
export interface NestedStart {
  directory: string;
  root: string;
  hosts: Record<string, string>;
}

export function nestedStart(root: string, cwd: string): NestedStart | undefined {
  const directory = relative(root, resolve(cwd));
  if (!directory || directory.startsWith('..')) return undefined;
  return {
    directory,
    root,
    hosts: {
      'claude-code': `open the agent at ${root}: from a subdirectory Claude Code does not load the root's session hook, policy hooks or permission rules, and it asks before importing the root AGENTS.md`,
      codex: 'loads the root configuration from a subdirectory (project trust and hook review still apply)',
      opencode: 'loads the root configuration from a subdirectory',
      antigravity: 'loads the root configuration from a subdirectory',
    },
  };
}
