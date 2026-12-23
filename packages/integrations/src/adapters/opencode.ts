import { agentsBlock, devCommandFile, MCP_ARGS, roleBody, skillFiles, yamlString } from '../content.js';
import type { Desired, HostAdapter, Role } from '../types.js';

const DENIED_COMMANDS = ['git push *', 'git reset --hard *', 'git clean *', 'git checkout -- .'];

/**
 * OpenCode appends the rules of an agent after those of the project and the last match wins: a bare `edit: allow`
 * would cancel every `deny` of opencode.json. A role that edits repeats them after its own broad rule.
 */
function rules(broad: 'allow' | 'ask', denied: string[]): string[] {
  return [`    "*": ${broad}`, ...denied.map((pattern) => `    ${yamlString(pattern)}: deny`)];
}

function agent(role: Role, model: string | undefined, protectedPaths: string[]): string {
  const edits = role.native === 'edit';
  return [
    '---',
    `description: ${yamlString(role.description)}`,
    'mode: subagent',
    ...(model ? [`model: ${yamlString(model)}`] : []),
    'permission:',
    ...(edits ? ['  edit:', ...rules('allow', protectedPaths)] : ['  edit: deny']),
    ...(edits ? ['  bash:', ...rules('ask', DENIED_COMMANDS)] : ['  bash: deny']),
    '---',
    '',
    roleBody(role),
  ].join('\n');
}

export const opencode: HostAdapter = {
  id: 'opencode',
  detect: (exists) => exists('opencode.json') || exists('.opencode'),
  plan(input) {
    const desired: Desired[] = [
      { kind: 'block', path: 'AGENTS.md', body: agentsBlock(input.language) },
      {
        kind: 'json',
        path: 'opencode.json',
        set: [
          {
            pointer: ['mcp', 'foker'],
            // timeout: el valor por defecto de OpenCode (5 s) corta foker_task_submit (RIESGO R-09).
            value: { type: 'local', command: ['npx', ...MCP_ARGS, '.'], enabled: true, timeout: 600000 },
          },
          ...input.protectedPaths.map((glob) => ({ pointer: ['permission', 'edit', glob], value: 'deny' as const })),
          ...input.secretGlobs.map((glob) => ({ pointer: ['permission', 'read', glob], value: 'deny' as const })),
          ...DENIED_COMMANDS.map((cmd) => ({
            pointer: ['permission', 'bash', cmd],
            value: 'deny' as const,
          })),
        ],
        arrays: [],
      },
    ];
    for (const skill of input.skills) {
      for (const file of skillFiles('.agents/skills', skill)) desired.push({ kind: 'file', ...file });
    }
    desired.push({ kind: 'file', path: '.opencode/commands/foker.md', content: devCommandFile() });
    for (const role of input.roles) {
      desired.push({
        kind: 'file',
        path: `.opencode/agents/${role.name}.md`,
        content: agent(role, input.models?.opencode?.[role.name], input.protectedPaths),
      });
    }
    return desired;
  },
};
