import { agentsBlock, devCommandFile, MCP_ARGS, roleBody, skillFiles, yamlString } from '../content.js';
import { readRules } from '../opencode-paths.js';
import { OPENCODE_PLUGIN, OPENCODE_PLUGIN_PATH } from '../opencode-plugin.js';
import type { Desired, HostAdapter, Role } from '../types.js';

const DENIED_COMMANDS = ['git push *', 'git reset --hard *', 'git clean *', 'git checkout -- .'];

/**
 * OpenCode appends the rules of an agent after those of the project and the last match wins: a broad `edit: allow`
 * would cancel every `deny` of opencode.json, also those a person added. A role that edits declares no edit rule and
 * inherits them. Its commands still ask, so Foker's own denials are repeated after that broad rule.
 */
function agent(role: Role, model: string | undefined): string {
  const edits = role.native === 'edit';
  return [
    '---',
    `description: ${yamlString(role.description)}`,
    'mode: subagent',
    ...(model ? [`model: ${yamlString(model)}`] : []),
    'permission:',
    ...(edits
      ? ['  bash:', '    "*": ask', ...DENIED_COMMANDS.map((command) => `    ${yamlString(command)}: deny`)]
      : ['  edit: deny', '  bash: deny']),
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
          ...readRules(input.secretGlobs).map(([glob, value]) => ({ pointer: ['permission', 'read', glob], value })),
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
    desired.push({ kind: 'file', path: OPENCODE_PLUGIN_PATH, content: OPENCODE_PLUGIN });
    for (const role of input.roles) {
      desired.push({
        kind: 'file',
        path: `.opencode/agents/${role.name}.md`,
        content: agent(role, input.models?.opencode?.[role.name]),
      });
    }
    return desired;
  },
};
