import {
  agentsBlock,
  CLAUDE_LANGUAGE,
  claudeBlock,
  devCommandFile,
  MCP_ARGS,
  roleBody,
  skillFiles,
  yamlString,
} from '../content.js';
import type { Desired, HostAdapter, Role, SyncInput } from '../types.js';

const HOOK = 'npx --no-install foker policy check --hook claude-code';

function agent(role: Role, model: string | undefined, effort: string | undefined): string {
  // No role lists `Agent`: a subagent cannot spawn another one, so delegation has a single level.
  // The host shows this list to the model in every session. A role with Bash already reaches every operation of Foker
  // through its command line, under the same gates, so naming the tools one by one limited nothing (ADR-074). A role
  // that only reads keeps the exact list: there it is a limit.
  const tools = (
    role.native === 'edit'
      ? ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'mcp__foker__*']
      : ['Read', 'Glob', 'Grep', ...role.fokerTools.map((t) => `mcp__foker__${t}`)]
  ).join(', ');
  return [
    '---',
    `name: ${role.name}`,
    `description: ${yamlString(role.description)}`,
    `tools: ${tools}`,
    ...(model ? [`model: ${yamlString(model)}`] : []),
    ...(effort ? [`effort: ${effort}`] : []),
    '---',
    '',
    roleBody(role),
  ].join('\n');
}

/** Reglas `permissions.deny` de Claude Code derivadas de la política (capa C1, FOKER-SPEC §11.1). */
export function claudeDenyRules(input: SyncInput): string[] {
  const relative = (glob: string) => (glob.startsWith('**/') || glob.includes('/') ? `./${glob}` : `./**/${glob}`);
  return [
    ...input.secretGlobs.map((g) => `Read(${relative(g)})`),
    ...input.protectedPaths.map((g) => `Edit(${relative(g)})`),
    'Bash(git push *)',
    'Bash(git reset --hard *)',
    'Bash(git clean *)',
    'Bash(git checkout -- .)',
  ];
}

export const claudeCode: HostAdapter = {
  id: 'claude-code',
  detect: (exists) => exists('CLAUDE.md') || exists('.claude') || exists('.mcp.json'),
  plan(input) {
    const desired: Desired[] = [
      { kind: 'block', path: 'AGENTS.md', body: agentsBlock(input.language) },
      { kind: 'block', path: 'CLAUDE.md', body: claudeBlock(), header: '@AGENTS.md' },
      {
        kind: 'json',
        path: '.mcp.json',
        set: [
          // Claude Code 2.1.289 no expande ${CLAUDE_PROJECT_DIR} al lanzar el servidor (smoke FKR-011):
          // la raíz es el directorio de trabajo del anfitrión, como en los demás targets.
          { pointer: ['mcpServers', 'foker'], value: { command: 'npx', args: [...MCP_ARGS, '.'] } },
        ],
        arrays: [],
      },
      {
        kind: 'json',
        path: '.claude/settings.json',
        // `language` de Claude Code: la configuración de proyecto prevalece sobre la de usuario.
        set: [
          ...(input.language ? [{ pointer: ['language'], value: CLAUDE_LANGUAGE[input.language] }] : []),
          // Listed by name: the model can still load them, and `foker skill list` tells what each one is for.
          ...input.skills
            .filter((s) => s.listing === 'name')
            .map((s) => ({ pointer: ['skillOverrides', s.name], value: 'name-only', soft: true as const })),
        ],
        arrays: [
          { pointer: ['permissions', 'deny'], values: claudeDenyRules(input) },
          {
            pointer: ['hooks', 'PreToolUse'],
            values: [
              { matcher: 'Edit|MultiEdit|Write|Bash', hooks: [{ type: 'command', command: HOOK }] },
              // A delegation that asks for another model than the assigned one (ADR-073).
              { matcher: 'Agent', hooks: [{ type: 'command', command: HOOK }] },
            ],
          },
          { pointer: ['hooks', 'Stop'], values: [{ hooks: [{ type: 'command', command: `${HOOK} --event stop` }] }] },
        ],
      },
    ];
    for (const skill of input.skills) {
      for (const file of skillFiles('.claude/skills', skill)) desired.push({ kind: 'file', ...file });
    }
    desired.push({ kind: 'file', path: '.claude/commands/foker.md', content: devCommandFile() });
    for (const role of input.roles) {
      desired.push({
        kind: 'file',
        path: `.claude/agents/${role.name}.md`,
        content: agent(role, input.models?.['claude-code']?.[role.name], input.claudeEffort?.[role.name]),
      });
    }
    return desired;
  },
};
