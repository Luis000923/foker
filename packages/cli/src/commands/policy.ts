import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  FokerError,
  interactionLanguage,
  loadConfig,
  matchGlobs,
  normalizePath,
  resolveConfig,
  standsRefused,
  TaskStore,
} from '@foker/engine';
import type { TaskRecord } from '@foker/schemas';
import { findProjectRoot, PROJECT_MARKER } from '../root.js';
import { type Command, flag } from '../types.js';
import { judgeSearch, SAFE_FORMS } from './search-guard.js';

/** Comandos de shell que Foker niega siempre (T14). */
const DANGEROUS = [/\bgit\s+push\b/, /\bgit\s+reset\s+--hard\b/, /\bgit\s+clean\b/, /\bgit\s+checkout\s+--\s+\./];
const WRITE_OPS = /(>|\brm\b|\bmv\b|\bcp\b|\btee\b|\bsed\s+-i|\btruncate\b|\bchmod\b|\bln\b)/;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface Decision {
  allowed: boolean;
  reason?: string;
}

/** The default file systems of macOS and Windows open `.ENV` as `.env`: there names are compared without case. */
const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';
const matches = (id: string, globs: string[]) =>
  FOLD_CASE
    ? matchGlobs(
        id.toLowerCase(),
        globs.map((g) => g.toLowerCase()),
      )
    : matchGlobs(id, globs);

/** The path with the symbolic links of its existing part resolved; the rest, if any, does not exist yet. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

const inside = (rel: string) => !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..';

/**
 * The names a file has inside the project, as written and with its links resolved; none if it is outside. The host
 * may have opened the project through a link, and a link in the project may lead to a protected file.
 */
function projectNames(root: string, cwd: string, path: string): string[] {
  const full = resolve(cwd, path);
  return [relative(root, full), relative(realPath(root), realPath(full))].filter(inside);
}

export function evaluatePath(root: string, path: string, protectedPaths: string[], cwd = root): Decision {
  const names = projectNames(root, cwd, path);
  if (!names.length) return { allowed: false, reason: `Ruta fuera del proyecto o inválida: ${path}` };
  for (const name of names) {
    let id: string;
    try {
      id = normalizePath(root, name);
    } catch {
      return { allowed: false, reason: `Ruta fuera del proyecto o inválida: ${path}` };
    }
    if (matches(id, protectedPaths))
      return { allowed: false, reason: `${id} es una ruta protegida de Foker; requiere intervención humana.` };
  }
  return { allowed: true };
}

export function evaluateCommand(command: string, protectedPaths: string[]): Decision {
  for (const pattern of DANGEROUS) {
    if (pattern.test(command))
      return { allowed: false, reason: `Comando no permitido por la política de Foker: ${command}` };
  }
  // Escrituras de shell sobre rutas protegidas literales (.foker/, foker.config.yaml…).
  const literals = protectedPaths
    .map((g) => g.replace(/\/?\*\*.*$/, '').replace(/^\*\*\//, ''))
    .filter((l) => l.length > 1);
  // Cada segmento (&&, ||, ;, |, saltos de línea) se evalúa por separado: un `cat` o `grep` que lee una
  // ruta protegida no debe bloquearse porque otro segmento del mismo comando escriba en otro sitio.
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    // `2>&1`, `>/dev/null` y `2>/dev/null` descartan salida; no escriben en el proyecto.
    const text = segment.replace(/\d*>&\d+/g, ' ').replace(/\d*>>?\s*\/dev\/null/g, ' ');
    if (!WRITE_OPS.test(text)) continue;
    // La ruta debe aparecer como token completo: «.git» no casa con «.github» ni «.gitignore».
    const hit = literals.find((l) => new RegExp(`(^|[\\s'"=/])${escapeRegExp(l)}(?=$|[\\s'"/;|&<>)])`).test(text));
    if (hit)
      return {
        allowed: false,
        reason: `El comando modifica la ruta protegida «${hit}» (regla protected_paths); tramo: ${segment.trim()}`,
      };
  }
  return { allowed: true };
}

/** Programas que vuelcan o copian contenido: leer con ellos un archivo de secretos lo expone al agente. */
const READERS =
  /^(cat|less|more|head|tail|bat|find|git|grep|egrep|fgrep|rg|ag|awk|sed|cut|sort|uniq|strings|xxd|od|hexdump|base64|nl|tac|source|\.|env|export|set|printenv|python3?|node|ruby|perl|cp|scp|rsync|curl|tar|zip|diff|cmp|code|vi|vim|nano|open|xargs|tr|jq|yq|wc|dd|paste|rev|fold|fmt|pr|column|expand|join|comm|split|gzip|zcat|bzip2|xz|openssl|php|deno|bun|mv|ln|install)$/;
/** Words that run the command that follows them. With one of these in front, any reader in the segment counts. */
const WRAPPERS =
  /^(\{|!|if|then|elif|else|do|while|until|time|timeout|command|builtin|exec|nice|ionice|nohup|setsid|stdbuf|sudo|doas|env)$/;

/**
 * Normalización léxica (sin E/S): un argumento casa si casa cualquiera de sus sufijos de ruta, de modo que
 * `../.env`, `/abs/proj/.env` o `sub/.env.local` se reconocen aunque estén fuera del proyecto o no existan.
 */
function secretPathIn(arg: string, secretGlobs: string[]): string | null {
  const parts = arg
    .replaceAll('\\', '/')
    // `git show HEAD:.env`, `scp host:.env`: lo que sigue a «:» también es ruta.
    .replaceAll(':', '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..');
  for (let i = 0; i < parts.length; i++) {
    const candidate = parts.slice(i).join('/');
    // Plantillas versionadas (`.env.example`…) documentan variables sin valores: se leen libremente.
    if (/\.(example|sample|template)$/.test(candidate)) continue;
    if (matches(candidate, secretGlobs)) return candidate;
  }
  return null;
}

/**
 * Issue #24 (ADR-051): `permissions.deny Read(...)` no cubre `cat .env` por Bash. Un segmento cuyo programa
 * lee o copia contenido y que nombra un archivo de `secret_globs` se deniega. `foker env describe` es la vía
 * prevista para conocer el entorno. Es una heurística (C1), no un sandbox: no ve rutas construidas en tiempo
 * de ejecución.
 */
export function evaluateSecretRead(_root: string, command: string, secretGlobs: string[]): Decision {
  for (const segment of command.split(/&&|\|\||;|\||\n|\$\(|`|(?<![<>&])&(?![>&])/)) {
    const tokens = segment.match(/"[^"]*"|'[^']*'|[^\s<>()]+/g) ?? [];
    const words = tokens.map((t) => t.replace(/^['"]|['"]$/g, ''));
    const names = words.filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)).map((w) => w.split('/').pop() ?? '');
    const SHELL = /^(sh|bash|zsh|dash|ksh|eval)$/;
    const name = WRAPPERS.test(names[0] ?? '')
      ? (names.find((n) => SHELL.test(n)) ?? names.find((n) => READERS.test(n)) ?? '')
      : (names[0] ?? '');
    // Redirección de entrada (`< .env`) también lee.
    const redirected = /<\s*\S/.test(segment);
    if (!READERS.test(name) && !redirected && !SHELL.test(name)) continue;
    // `sh -c "…"`, `bash -c`, `eval "…"`: el texto interior es otro comando y se analiza igual.
    if (SHELL.test(name)) {
      for (const word of words.slice(1)) {
        const inner = evaluateSecretRead(_root, word, secretGlobs);
        if (!inner.allowed) return inner;
      }
    }
    for (const word of words) {
      if (!word || word.startsWith('-')) continue;
      const hit = secretPathIn(word.replace(/^[A-Za-z_][A-Za-z0-9_]*=/, ''), secretGlobs);
      if (hit)
        return {
          allowed: false,
          reason: `El comando lee ${hit}, archivo de secretos (secret_globs). Usa «foker env describe» para conocer las variables sin sus valores.`,
        };
    }
  }
  return { allowed: true };
}

/** A path-reading tool of the host (not a shell command): the path as written and the file a link leads to. */
export function evaluateSecretPath(root: string, path: string, secretGlobs: string[], cwd: string): Decision {
  const full = resolve(cwd, path);
  // Inside the project only its own part counts: a project kept in a directory called `secrets` is readable.
  const local = (base: string, file: string) => (inside(relative(base, file)) ? relative(base, file) : file);
  const hit =
    secretPathIn(local(root, full), secretGlobs) ?? secretPathIn(local(realPath(root), realPath(full)), secretGlobs);
  return hit
    ? {
        allowed: false,
        reason: `${hit} es un archivo de secretos (secret_globs). Usa «foker env describe» para conocer las variables sin sus valores.`,
      }
    : { allowed: true };
}

const HOOK_HOSTS = ['claude-code', 'codex', 'antigravity', 'opencode'];

/** What a host tool call does, in host-neutral terms. */
interface ToolAction {
  command?: string | undefined;
  /** Files the tool writes, checked against protected_paths. */
  writes: string[];
  /** Files the tool reads by itself, checked against secret_globs. */
  reads: string[];
  /** Why the call cannot be judged. It is denied: guessing could let a protected path through. */
  unclear?: string;
  /** A search over a directory that the host runs by itself: every file it walks is read. */
  search?: { path: string; include: string | undefined };
}

const UNCLEAR_PATCH =
  'No se puede saber en qué directorio se aplica el parche. Usa la herramienta apply_patch, o «cd <directorio> && apply_patch» sin nada más delante.';

/**
 * Directory where the patches of a shell command apply, or null when the text does not make it certain. Only
 * `cd <literal> && apply_patch` at the start, with no other patch, is followed: a `cd` in a subshell, in a quoted text,
 * after a failed command or before a second patch may or may not move a patch. A `cd` after the last patch is harmless.
 */
function patchDirectory(command: string, cwd: string): string | null {
  // The body of a here-document is content, not shell text.
  const shell = command.replace(
    /\b(apply_?patch\s*<<-?\s*(['"]?)([\w-]+)\2[^\n]*)\n[\s\S]*?\n[^\S\n]*\3(?=\s|$)/g,
    (_, start: string) => start,
  );
  const before = shell.slice(0, Math.max(...[...shell.matchAll(/\bapply_?patch\b/g)].map((m) => m.index)));
  if (!/(?<![\w.-])(?:cd|chdir|pushd|popd)(?![\w.-])|\benv\s[^\n]*?(?:-C|--chdir)/.test(before)) return cwd;
  const lead = /^\s*cd\s+(?:--\s+)?("[^"$`\\]+"|'[^']+'|[^\s;&|()<>"'$`\\*?[\]{}~]+)\s*&&\s*$/.exec(before);
  const target = lead?.[1]?.replace(/^['"]|['"]$/g, '');
  return target && !target.startsWith('-') ? resolve(cwd, target) : null;
}

/**
 * Files named by the headers of an `apply_patch` body. The body itself is content, never a shell command. Codex
 * accepts headers with leading spaces.
 */
function patchPaths(patch: string): string[] {
  return [
    ...patch.matchAll(/^[^\S\n]*\*\*\*[^\S\n]*(?:Add File|Update File|Delete File|Move to):[^\S\n]*(.+?)\s*$/gm),
  ].map((m) => m[1] as string);
}

/** Path-like arguments of an Antigravity tool; the names of its keys vary by tool (TargetFile, AbsolutePath…). */
function pathArguments(args: Record<string, unknown>): string[] {
  return Object.entries(args)
    .filter(([key]) => /(path|file|uri|directory)s?$/i.test(key))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .map((value) => value.replace(/^file:\/\/(?=\/)/, ''));
}

/** File filters of a search (`Includes`): a filter that names a secret file reads it. */
function includeArguments(args: Record<string, unknown>): string[] {
  return Object.entries(args)
    .filter(([key]) => /^includes?$/i.test(key))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === 'string' && !value.startsWith('!'))
    .map((value) => value.replaceAll('*', ''))
    .filter(Boolean);
}

/** Tools of OpenCode, as its plugin passes them on: `shell`, `read`, `grep`, `edit`, `write`, `patch`. */
function opencodeAction(input: HookInput): ToolAction {
  const args = (input.tool_input ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof args[key] === 'string' && args[key] !== '' ? (args[key] as string) : undefined);
  const path = text('path') ?? text('filePath');
  const paths = path ? [path] : [];
  switch (input.tool_name) {
    case 'shell':
    case 'bash':
      return { command: text('command'), writes: [], reads: [] };
    case 'edit':
    case 'write':
      return { writes: paths, reads: [] };
    case 'patch':
    case 'apply_patch':
      return { writes: patchPaths(text('patchText') ?? text('patch') ?? ''), reads: [] };
    case 'grep':
      return {
        writes: [],
        reads: [...paths, ...includeArguments({ include: args['include'] })],
        search: { path: path ?? '.', include: text('include') },
      };
    default:
      return { writes: [], reads: paths };
  }
}

export function toolAction(hook: string, root: string, input: HookInput, cwd = root): ToolAction {
  if (hook === 'antigravity') {
    const { name = '', args = {} } = input.toolCall ?? {};
    const command = args['CommandLine'];
    if (name === 'run_command')
      return { command: typeof command === 'string' ? command : undefined, writes: [], reads: [] };
    const paths = pathArguments(args);
    return /^(write|edit|replace|multi_replace)_/.test(name)
      ? // Antigravity also writes its own artifacts outside the workspace: only the project is judged.
        { writes: paths.filter((p) => projectNames(root, cwd, p).length > 0), reads: [] }
      : { writes: [], reads: [...paths, ...includeArguments(args)] };
  }
  if (hook === 'opencode') return opencodeAction(input);
  const { command, file_path: file, path } = input.tool_input ?? {};
  if (hook === 'codex') {
    if (input.tool_name === 'apply_patch') return { writes: patchPaths(command ?? ''), reads: [] };
    // Codex also applies a patch written as a shell command (`apply_patch <<EOF`).
    const patched = /\bapply_?patch\b/.test(command ?? '') ? patchPaths(command ?? '') : [];
    const dir = patched.length ? patchDirectory(command ?? '', cwd) : cwd;
    if (dir === null) return { command, writes: [], reads: [], unclear: UNCLEAR_PATCH };
    return { command, writes: patched.map((p) => resolve(dir, p)), reads: path ? [path] : [] };
  }
  return { command, writes: file ? [file] : [], reads: [] };
}

async function evaluateSearch(
  root: string,
  search: { path: string; include: string | undefined },
  secretGlobs: string[],
  cwd: string,
): Promise<Decision> {
  const verdict = await judgeSearch(
    root,
    resolve(cwd, search.path),
    search.include,
    secretGlobs,
    FOLD_CASE,
    (file) => !evaluateSecretPath(root, file, secretGlobs, cwd).allowed,
  );
  if (!verdict) return { allowed: true };
  const why =
    verdict.hit === 'too-large'
      ? 'No se puede comprobar que la búsqueda no lea secretos'
      : `La búsqueda podría leer ${verdict.hit}, archivo de secretos (secret_globs)`;
  return { allowed: false, reason: `${why}. Acota «path» o usa un «include» que no lo abarque: ${SAFE_FORMS}.` };
}

/** Answer in the format of each host. Without an objection the host keeps its own permission flow. */
function hookAnswer(hook: string, decision: Decision): string {
  // Antigravity: `{}` has no decision; "allow" would skip the permission prompts of the person.
  if (hook === 'antigravity')
    return `${JSON.stringify(decision.allowed ? {} : { decision: 'deny', reason: decision.reason })}\n`;
  if (decision.allowed) return '';
  return `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: decision.reason,
    },
  })}\n`;
}

interface HookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { file_path?: string; command?: string; path?: string; subagent_type?: string; model?: string };
  /** Antigravity. */
  toolCall?: { name?: string; args?: Record<string, unknown> };
  cwd?: string;
  stop_hook_active?: boolean;
}

interface PolicyScope {
  /** The paths of this policy are relative to this directory. */
  root: string;
  /** The scope of the project of the call: it judges everything, also what lies outside it. */
  primary: boolean;
  protectedPaths: string[];
  secretGlobs: string[];
}

/**
 * Directories with a `foker.config.yaml` from `start` up to the Git root, which a nested repository or submodule
 * sets. Without Git only those up to `project` count, so that a stray file in the home directory or above is not
 * picked up.
 */
function configRoots(start: string, project: string): string[] {
  const found: string[] = [];
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, PROJECT_MARKER))) found.push(dir);
    if (existsSync(join(dir, '.git'))) return found;
    if (dirname(dir) === dir) return found.filter((config) => inside(relative(project, config)));
  }
}

/**
 * The policies a call must satisfy: the project's and those of every configuration above the session, so that a
 * configuration in a subfolder can tighten the filter but never relax it. An invalid one counts as the defaults.
 * Outside a hook, a single invalid configuration is an error, as for every other command.
 */
export async function policyScopes(root: string, base: string, hook = false): Promise<PolicyScope[]> {
  const project = resolve(root);
  const roots = [...new Set([project, ...configRoots(base, project), ...configRoots(project, project)])];
  const alone = roots.every((dir) => dir === project || !existsSync(join(dir, PROJECT_MARKER)));
  return Promise.all(
    roots.map(async (dir) => {
      let policy: { protected_paths: string[]; secret_globs: string[] };
      try {
        policy = (await loadConfig(dir)).policy;
      } catch (error) {
        if (alone && !hook) throw error;
        policy = resolveConfig({ version: 1 }).policy;
      }
      return {
        root: dir,
        primary: dir === project,
        protectedPaths: policy.protected_paths,
        secretGlobs: policy.secret_globs,
      };
    }),
  );
}

/**
 * The decision on one tool call, in two steps. First the scope of the project, which comes first in `scopes`, judges
 * the whole call, paths outside it included. Every other scope can then only add a denial, on paths inside it.
 */
export async function decide(
  scopes: PolicyScope[],
  base: string,
  action: (root: string) => ToolAction,
): Promise<Decision> {
  for (const { root, primary, protectedPaths, secretGlobs } of scopes) {
    const call = action(root);
    const within = (path: string) => primary || projectNames(root, base, path).length > 0;
    let search = call.search;
    if (search && !within(search.path)) {
      // A search from above also walks this scope; one elsewhere does not.
      search = inside(relative(resolve(base, search.path), root)) ? { ...search, path: root } : undefined;
    }
    const searched = search ? await evaluateSearch(root, search, secretGlobs, base) : undefined;
    const checks: (() => Decision)[] = [
      ...(call.unclear ? [() => ({ allowed: false, reason: call.unclear as string })] : []),
      ...(searched ? [() => searched] : []),
      ...call.writes.filter(within).map((p) => () => evaluatePath(root, p, protectedPaths, base)),
      ...call.reads.filter(within).map((p) => () => evaluateSecretPath(root, p, secretGlobs, base)),
      // The text of a command names no root: every scope reads it whole.
      ...(call.command
        ? [
            () => evaluateCommand(call.command as string, protectedPaths),
            () => evaluateSecretRead(root, call.command as string, secretGlobs),
          ]
        : []),
    ];
    for (const check of checks) {
      const decision = check();
      if (!decision.allowed) return decision;
    }
  }
  return { allowed: true };
}

/** A delegation of a claimed item must ask for its model. Any doubt lets it through: it is a cost, not a danger. */
async function judgeDelegation(root: string, input: HookInput, env: NodeJS.ProcessEnv): Promise<string | null> {
  const { subagent_type: agent, model } = input.tool_input ?? {};
  if (!agent?.startsWith('foker-')) return null;
  try {
    const { agentCall, refuseAgentCall } = await import('@foker/autofoker');
    const language = (await interactionLanguage(root, (await loadConfig(root)).config)) ?? 'es';
    return refuseAgentCall(await agentCall(root, { agent, ...(model ? { model } : {}) }, env), language);
  } catch {
    return null;
  }
}

/**
 * Work of a migration that is proven but not closed. The agent may believe that it finished, so it is told once: what
 * only a person can do is left out, because repeating it to the agent would not help.
 */
async function unfinishedMigration(root: string): Promise<string | null> {
  if (!existsSync(join(root, '.foker', 'autofoker', 'migrations', 'index.json'))) return null;
  try {
    const { migrationStatus, nextItems, StateStore } = await import('@foker/autofoker');
    const s = await migrationStatus(root);
    if (s.migration.stage !== 'started' || s.completion.equivalence !== 'VERIFIED') return null;
    // Only what an agent can close now: what is paused, blocked or waits for a person is not asked for.
    const state = await new StateStore(root).load();
    const able = new Set([
      ...nextItems(state, Number.POSITIVE_INFINITY).ready.map((i) => i.id),
      ...state.items.filter((i) => i.status === 'claimed').map((i) => i.id),
    ]);
    const mine = s.completion.open.filter((id) => able.has(id) && !s.completion.blocked.includes(id));
    if (!mine.length) return null;
    return `La migración está comprobada pero NO está completa: quedan tareas abiertas (${mine.join(', ')}). Ciérralas con «foker autofoker claim <id>» y «foker autofoker finish <id> --next», o di a la persona exactamente qué queda sin cerrar.`;
  } catch {
    return null;
  }
}

export const policyCheckCommand: Command = {
  name: 'policy check',
  description: 'Evalúa una acción contra la política (lo usan los hooks generados por sync)',
  maxArgs: 0,
  flags: [
    flag(
      'hook',
      'string',
      'Formato del anfitrión que llama (claude-code, codex, antigravity, opencode); lee el JSON del hook por stdin',
    ),
    flag('event', 'string', 'Evento del hook (stop)'),
    flag('path', 'string', 'Ruta a evaluar'),
    flag('command', 'string', 'Comando de shell a evaluar'),
  ],
  async run(ctx) {
    const hook = String(ctx.flags['hook'] ?? '');
    if (hook && !HOOK_HOSTS.includes(hook)) throw new FokerError('FKR-INP-001', `Hook no soportado: ${hook}`);
    let input: HookInput = {};
    if (hook) {
      const text = ctx.stdin ? await ctx.stdin() : '';
      try {
        input = text.trim() ? (JSON.parse(text) as HookInput) : {};
      } catch {
        throw new FokerError('FKR-INP-001', 'Entrada del hook no es JSON');
      }
    }
    // El anfitrión informa su directorio actual, que puede ser un subdirectorio del proyecto.
    const root = ctx.flags['cwd'] ? ctx.cwd : input.cwd ? findProjectRoot(input.cwd) : ctx.cwd;
    // The paths of a tool call are relative to the directory of the session; those of --path, to the project.
    const base = hook && input.cwd ? resolve(root, input.cwd) : root;
    const scopes = await policyScopes(root, base, Boolean(hook));

    if (hook && (ctx.flags['event'] === 'stop' || input.hook_event_name === 'Stop')) {
      if (input.stop_hook_active) return { data: { allowed: true }, warnings: [], human: '', exitCode: 0 };
      const running: TaskRecord[] = [];
      // The observer submits its own tasks, while it is on.
      const observed = await loadConfig(root)
        .then(({ config }) => config.experimental?.observer === true)
        .catch(() => false);
      // A task whose submission would be refused again for the same reason waits for a person: asking for it is no use.
      for (const t of await new TaskStore(root).list())
        if (
          t.state === 'RUNNING' &&
          !(observed && t.client_token?.startsWith('observer:')) &&
          !(await standsRefused(root, t))
        )
          running.push(t);
      const unfinished = running.length ? null : await unfinishedMigration(root);
      if (running.length === 0 && !unfinished) return { data: { allowed: true }, warnings: [], human: '', exitCode: 0 };
      const reason =
        unfinished ??
        `Hay tareas de Foker en RUNNING sin enviar (${running.map((t) => t.task_id).join(', ')}). Envíalas con foker_task_submit (MCP) o «foker task submit <task_id>» (CLI), también si falta una validación: la tarea queda esperando a una persona con su trabajo y su evidencia, y eso no es un error. Cancela con foker_task_cancel o «foker task cancel <task_id>» solo para abandonar el trabajo, y avisa a la persona de lo que falta.`;
      return {
        data: { allowed: false, reason },
        warnings: [],
        human: `${JSON.stringify({ decision: 'block', reason })}\n`,
        exitCode: 0,
      };
    }

    if (hook === 'claude-code' && input.tool_name === 'Agent') {
      const reason = await judgeDelegation(root, input, ctx.env);
      const decision: Decision = reason ? { allowed: false, reason } : { allowed: true };
      return { data: decision, warnings: [], human: hookAnswer(hook, decision), exitCode: 0 };
    }

    const flagged = (name: string) => (ctx.flags[name] as string | undefined) || undefined;
    const path = flagged('path');
    const decision = await decide(scopes, base, (scope) =>
      hook
        ? toolAction(hook, scope, input, base)
        : { command: flagged('command'), writes: path ? [path] : [], reads: [] },
    );

    if (hook) return { data: decision, warnings: [], human: hookAnswer(hook, decision), exitCode: 0 };
    return { data: decision, warnings: [], exitCode: decision.allowed ? 0 : 5 };
  },
};
