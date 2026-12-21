import { agentCommands } from './commands/agent.js';
import { attributionCommand } from './commands/attribution.js';
import { authCommands } from './commands/auth.js';
import { autofokerCommand } from './commands/autofoker.js';
import { budgetCommands } from './commands/budget.js';
import { contextCommand } from './commands/context.js';
import { checkDepsCommand } from './commands/deps.js';
import { devCommand } from './commands/dev.js';
import { doctorCommand } from './commands/doctor.js';
import { execCommand, logCommand } from './commands/exec.js';
import { gitSanitizerCommand } from './commands/git-sanitizer.js';
import { initCommand } from './commands/init.js';
import { languageCommand } from './commands/language.js';
import { mapCommand } from './commands/map.js';
import { mcpCommand } from './commands/mcp.js';
import { pendingCommands } from './commands/pending.js';
import { policyCheckCommand } from './commands/policy.js';
import { requirementsCommand } from './commands/requirements.js';
import { resolveCommands } from './commands/resolve.js';
import { checkSecurityCommand } from './commands/security.js';
import { skillCommands, skillInstallCommand } from './commands/skills.js';
import { snapshotCommand } from './commands/snapshot.js';
import { specCommand } from './commands/spec.js';
import { syncCommand } from './commands/sync.js';
import { commitVerifyCommand, recoverCommand, taskCommands, validateCommand } from './commands/tasks.js';
import { trustCommand } from './commands/trust.js';
import { flag } from './types.js';
export const commands = [
  initCommand,
  specCommand,
  requirementsCommand,
  autofokerCommand,
  ...budgetCommands,
  devCommand,
  gitSanitizerCommand,
  attributionCommand,
  mapCommand,
  contextCommand,
  mcpCommand,
  ...pendingCommands
    .filter((c) => c.name !== 'validate' && !c.name.startsWith('task') && !c.name.startsWith('skill'))
    .map((c) => (c.name === 'trust' ? trustCommand : c)),
  validateCommand,
  ...taskCommands,
  ...resolveCommands,
  commitVerifyCommand,
  recoverCommand,
  ...skillCommands,
  skillInstallCommand,
  checkSecurityCommand,
  checkDepsCommand,
  syncCommand,
  languageCommand,
  policyCheckCommand,
  doctorCommand,
  execCommand,
  logCommand,
  snapshotCommand,
  ...authCommands,
  ...agentCommands,
];
export const globalFlags = [
  flag('dry-run', 'boolean', 'Previsualiza archivos sin escribir'),
  flag('cwd', 'string', 'Raíz del proyecto; por defecto, el directorio más cercano hacia arriba con foker.config.yaml'),
  flag('config', 'string', 'Ruta de configuración'),
  ...['json', 'quiet', 'debug', 'no-color', 'ci', 'non-interactive', 'version', 'help'].map((name) =>
    flag(
      name,
      'boolean',
      {
        json: 'Salida JSON',
        quiet: 'Suprime salida humana',
        debug: 'Trazas y tiempos en stderr',
        'no-color': 'Sin color (también NO_COLOR)',
        ci: 'No interactivo, sin color, JSON en errores (también CI=true)',
        'non-interactive': 'Nunca pregunta',
        version: 'Muestra versión',
        help: 'Muestra ayuda',
      }[name] ?? name,
    ),
  ),
  { ...flag('verbose', 'boolean', 'Logs detallados en stderr'), short: 'v' },
];
export const exitCodes = [
  [0, 'Éxito'],
  [1, 'Resultado negativo esperado'],
  [2, 'Argumentos inválidos'],
  [3, 'Configuración inválida'],
  [4, 'Mapa o parseo irrecuperable'],
  [5, 'Violación de política'],
  [6, 'Requiere intervención humana'],
  [7, 'Timeout'],
  [10, 'Error interno'],
] as const;
export function help(name?: string): string {
  const command = commands.find((c) => c.name === name);
  const selected = command ? [command] : commands;
  return `Uso: foker ${name ?? '<comando>'} [flags]\n${selected.map((c) => `${c.name}: ${c.description}\n${c.flags.map((f) => `  --${f.name}: ${f.description}`).join('\n')}`).join('\n')}\nFlags globales:\n${globalFlags.map((f) => `  --${f.name}${f.short ? ` (-${f.short})` : ''}: ${f.description}`).join('\n')}\n`;
}

/** Grupos con subcomandos (`foker task …`). */
export function isGroup(name: string): boolean {
  return commands.some((c) => c.name.startsWith(`${name} `));
}

/** Nombres que se escriben primero: comandos simples y grupos. */
export function topLevelNames(): string[] {
  return [...new Set(commands.map((c) => c.name.split(' ')[0] as string))];
}

/** Primera frase de la descripción, recortada para una línea de terminal. */
function summary(text: string, width = 64): string {
  const first = text.split(/(?<=[.:;])\s|\s\(/)[0]?.replace(/[.:;]$/, '') ?? text;
  return first.length > width ? `${first.slice(0, width - 3)}...` : first;
}

const SECTIONS: [string, string[]][] = [
  ['Primeros pasos', ['init', 'doctor', 'trust', 'sync']],
  ['Contexto para agentes', ['map', 'context', 'skill']],
  ['Tareas y validación', ['task', 'validate', 'exec', 'log', 'recover', 'snapshot', 'commit']],
  ['Seguridad', ['check-security', 'check-deps', 'policy', 'auth', 'git-sanitizer']],
  ['Integraciones', ['agent', 'mcp', 'spec', 'dev', 'autofoker', 'budget', 'attribution']],
];
const GROUP_SUMMARIES: Record<string, string> = {
  task: 'Ciclo de vida de una tarea: begin, submit, status, list...',
  skill: 'Skills: list, show, validate, new, install',
  auth: 'Autorización firmada: status, doctor, challenge, sign...',
  agent: 'Registro MCP por cliente: detect, status, install...',
  commit: 'Verifica la attestation Foker de un commit',
  budget: 'Presupuesto de tokens: status, set, report, estimate, request...',
  policy: 'Evalúa una acción contra la política (hooks)',
};

/** Pantalla de `foker` sin argumentos: qué es, comandos agrupados y por dónde empezar. */
export function overview(version: string): string {
  const known = new Set(SECTIONS.flatMap(([, names]) => names));
  const rest = topLevelNames().filter((n) => !known.has(n));
  const sections = rest.length ? [...SECTIONS, ['Otros', rest] as [string, string[]]] : SECTIONS;
  const width = Math.max(...topLevelNames().map((n) => n.length)) + 2;
  const row = (name: string) => {
    const text = GROUP_SUMMARIES[name] ?? summary(commands.find((c) => c.name === name)?.description ?? '');
    return `  ${name.padEnd(width)}${text}`;
  };
  return [
    `Foker ${version}: contexto, tareas y políticas deterministas para agentes de IA.`,
    '',
    'Uso: foker <comando> [flags]',
    ...sections.flatMap(([title, names]) => [
      '',
      `${title}:`,
      ...names.filter((n) => topLevelNames().includes(n)).map(row),
    ]),
    '',
    'Empieza aquí:',
    '  foker init                 configura Foker en el repositorio actual',
    '  foker doctor               comprueba el entorno y dice qué falta',
    '  foker context "objetivo"   contexto mínimo para una tarea',
    '',
    'Más: foker <comando> --help; flags globales: --json --quiet --verbose --debug --no-color --ci',
    '',
  ].join('\n');
}

/** Ayuda de un grupo (`foker task`): sus subcomandos, una línea cada uno. */
export function groupHelp(group: string): string {
  const members = commands.filter((c) => c.name.startsWith(`${group} `));
  const width = Math.max(...members.map((c) => c.name.length)) + 2;
  return [
    `Uso: foker ${group} <subcomando> [flags]`,
    '',
    ...members.map((c) => `  ${c.name.padEnd(width)}${summary(c.description, 72)}`),
    '',
    `Más: foker ${group} <subcomando> --help`,
    '',
  ].join('\n');
}

/** Comando más parecido (distancia de edición ≤ 2, o prefijo) para «¿quisiste decir…?». */
export function suggest(input: string, candidates: string[]): string | undefined {
  const distance = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0] as number;
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const current = row[j] as number;
        row[j] = Math.min((row[j] as number) + 1, (row[j - 1] as number) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = current;
      }
    }
    return row[b.length] as number;
  };
  const scored = candidates
    .map((c) => ({ c, d: c.startsWith(input) && input.length >= 3 ? 0 : distance(input, c) }))
    .sort((x, y) => x.d - y.d);
  const best = scored[0];
  return best && best.d <= (input.length <= 3 ? 1 : 2) ? best.c : undefined;
}
