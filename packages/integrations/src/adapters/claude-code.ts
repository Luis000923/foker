import {
  agentsBlock,
  CLAUDE_LANGUAGE,
  claudeBlock,
  devCommandFile,
  MCP_ARGS,
  OBSERVED,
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

/** Skills that say how to administer a task. */
const ADMINISTRATION = ['foker-workflow', 'autofoker'];
/** Tools that can write. A server of the project can do anything, so its tools count as a command. */
const WRITERS = 'Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell|Monitor|mcp__.*';
/**
 * Hooks of the experimental observer (ADR-081). Without a shell and without npx: node starts in 20 ms and npx in 150.
 * They give no decision about a permission: the policy hook above stays as it is.
 */
export function observerHooks() {
  const at = (event: string, moment: string, extra: { matcher?: string; timeout?: number } = {}) => ({
    pointer: ['hooks', event],
    values: [
      {
        ...(extra.matcher ? { matcher: extra.matcher } : {}),
        hooks: [
          {
            type: 'command',
            command: 'node',
            // biome-ignore lint/suspicious/noTemplateCurlyInString: a placeholder of the host
            args: ['${CLAUDE_PROJECT_DIR}/node_modules/@foker/cli/dist/observe/claude-code.js', moment],
            timeout: extra.timeout ?? 60,
          },
        ],
      },
    ],
  });
  return [
    at('SessionStart', 'session'),
    at('UserPromptSubmit', 'prompt'),
    at('PreToolUse', 'before', { matcher: WRITERS }),
    at('PostToolUse', 'after', { matcher: WRITERS }),
    at('PostToolUseFailure', 'after', { matcher: WRITERS }),
    at('Stop', 'stop', { timeout: 600 }),
  ];
}

export const claudeCode: HostAdapter = {
  id: 'claude-code',
  detect: (exists) => exists('CLAUDE.md') || exists('.claude') || exists('.mcp.json'),
  plan(input) {
    const observer = input.observer === true && input.launcher?.kind !== 'external';
    // The other hosts have no observer: their instructions stay in the file that they share, and this one says its own.
    const alone = observer && input.targets.length === 1;
    const own = !observer
      ? claudeBlock()
      : alone
        ? 'The Foker section of AGENTS.md applies here.\n'
        : ['In Claude Code, instead of the steps above:', '', ...OBSERVED].join('\n');
    const desired: Desired[] = [
      { kind: 'block', path: 'AGENTS.md', body: agentsBlock(input.language, alone) },
      { kind: 'block', path: 'CLAUDE.md', body: own, header: '@AGENTS.md' },
      {
        kind: 'json',
        path: '.mcp.json',
        // The command line still has every operation.
        set: observer
          ? []
          : [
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
          ...(observer ? ADMINISTRATION : [])
            .filter((name) => input.skills.some((s) => s.name === name))
            .map((name) => ({ pointer: ['skillOverrides', name], value: 'off', soft: true as const })),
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
          ...(observer ? observerHooks() : []),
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
