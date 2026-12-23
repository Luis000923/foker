import { isAbsolute, relative } from 'node:path';
import { FokerError, loadConfig, matchGlobs, normalizePath, TaskStore } from '@foker/engine';
import { findProjectRoot } from '../root.js';
import { type Command, flag } from '../types.js';

/** Comandos de shell que Foker niega siempre (T14). */
const DANGEROUS = [/\bgit\s+push\b/, /\bgit\s+reset\s+--hard\b/, /\bgit\s+clean\b/, /\bgit\s+checkout\s+--\s+\./];
const WRITE_OPS = /(>|\brm\b|\bmv\b|\bcp\b|\btee\b|\bsed\s+-i|\btruncate\b|\bchmod\b|\bln\b)/;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface Decision {
  allowed: boolean;
  reason?: string;
}

export function evaluatePath(root: string, path: string, protectedPaths: string[]): Decision {
  const rel = isAbsolute(path) ? relative(root, path) : path;
  let id: string;
  try {
    id = normalizePath(root, rel);
  } catch {
    return { allowed: false, reason: `Ruta fuera del proyecto o inválida: ${path}` };
  }
  if (matchGlobs(id, protectedPaths)) {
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
  /^(cat|less|more|head|tail|bat|find|git|grep|egrep|fgrep|rg|ag|awk|sed|cut|sort|uniq|strings|xxd|od|hexdump|base64|nl|tac|source|\.|env|export|set|printenv|python3?|node|ruby|perl|cp|scp|rsync|curl|tar|zip|diff|cmp|code|vi|vim|nano|open|xargs|tr|jq|yq|wc)$/;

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
    if (matchGlobs(candidate, secretGlobs)) return candidate;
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
  for (const segment of command.split(/&&|\|\||;|\||\n|\$\(|`/)) {
    const tokens = segment.match(/"[^"]*"|'[^']*'|[^\s<>()]+/g) ?? [];
    const words = tokens.map((t) => t.replace(/^['"]|['"]$/g, ''));
    const program = words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && w !== 'sudo') ?? '';
    const name = program.split('/').pop() ?? '';
    // Redirección de entrada (`< .env`) también lee.
    const redirected = /<\s*\S/.test(segment);
    if (!READERS.test(name) && !redirected && !/^(sh|bash|zsh|dash|ksh|eval)$/.test(name)) continue;
    // `sh -c "…"`, `bash -c`, `eval "…"`: el texto interior es otro comando y se analiza igual.
    if (/^(sh|bash|zsh|dash|ksh|eval)$/.test(name)) {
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

/** A path-reading tool of the host (not a shell command): same matching as the arguments of a command. */
export function evaluateSecretPath(path: string, secretGlobs: string[]): Decision {
  const hit = secretPathIn(path, secretGlobs);
  return hit
    ? {
        allowed: false,
        reason: `${hit} es un archivo de secretos (secret_globs). Usa «foker env describe» para conocer las variables sin sus valores.`,
      }
    : { allowed: true };
}

const HOOK_HOSTS = ['claude-code', 'codex', 'antigravity'];

/** What a host tool call does, in host-neutral terms. */
interface ToolAction {
  command?: string | undefined;
  /** Files the tool writes, checked against protected_paths. */
  writes: string[];
  /** Files the tool reads by itself, checked against secret_globs. */
  reads: string[];
}

/** Files named by the headers of an `apply_patch` body. The body itself is content, never a shell command. */
function patchPaths(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)].map(
    (m) => m[1] as string,
  );
}

/** Path-like arguments of an Antigravity tool; the names of its keys vary by tool (TargetFile, AbsolutePath…). */
function pathArguments(args: Record<string, unknown>): string[] {
  return Object.entries(args)
    .filter(([key]) => /(path|file|uri|directory)s?$/i.test(key))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .map((value) => value.replace(/^file:\/\/(?=\/)/, ''));
}

/** Antigravity also writes its own artifacts outside the workspace: only paths inside the project are judged. */
function insideProject(root: string, path: string): boolean {
  const rel = isAbsolute(path) ? relative(root, path) : path;
  return !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..';
}

export function toolAction(hook: string, root: string, input: HookInput): ToolAction {
  if (hook === 'antigravity') {
    const { name = '', args = {} } = input.toolCall ?? {};
    const command = args['CommandLine'];
    if (name === 'run_command')
      return { command: typeof command === 'string' ? command : undefined, writes: [], reads: [] };
    const paths = pathArguments(args);
    return /^(write|edit|replace|multi_replace)_/.test(name)
      ? { writes: paths.filter((p) => insideProject(root, p)), reads: [] }
      : { writes: [], reads: paths };
  }
  const { command, file_path: file, path } = input.tool_input ?? {};
  if (hook === 'codex') {
    if (input.tool_name === 'apply_patch') return { writes: patchPaths(command ?? ''), reads: [] };
    return { command, writes: [], reads: path ? [path] : [] };
  }
  return { command, writes: file ? [file] : [], reads: [] };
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
  tool_input?: { file_path?: string; command?: string; path?: string };
  /** Antigravity. */
  toolCall?: { name?: string; args?: Record<string, unknown> };
  cwd?: string;
  stop_hook_active?: boolean;
}

export const policyCheckCommand: Command = {
  name: 'policy check',
  description: 'Evalúa una acción contra la política (lo usan los hooks generados por sync)',
  maxArgs: 0,
  flags: [
    flag(
      'hook',
      'string',
      'Formato del anfitrión que llama (claude-code, codex, antigravity); lee el JSON del hook por stdin',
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
    const loaded = await loadConfig(root);
    const { config } = loaded;
    const protectedPaths = config.policy.protected_paths ?? [];
    const secretGlobs = loaded.policy.secret_globs;

    if (hook && (ctx.flags['event'] === 'stop' || input.hook_event_name === 'Stop')) {
      if (input.stop_hook_active) return { data: { allowed: true }, warnings: [], human: '', exitCode: 0 };
      const running = (await new TaskStore(root).list()).filter((t) => t.state === 'RUNNING');
      if (running.length === 0) return { data: { allowed: true }, warnings: [], human: '', exitCode: 0 };
      const reason = `Hay tareas de Foker en RUNNING sin enviar (${running.map((t) => t.task_id).join(', ')}). Llama a foker_task_submit, o abandónalas con foker_task_cancel (MCP) o «foker task cancel <task_id>» (CLI) antes de terminar. Si no puedes avanzar, cancela y avisa a la persona del bloqueo.`;
      return {
        data: { allowed: false, reason },
        warnings: [],
        human: `${JSON.stringify({ decision: 'block', reason })}\n`,
        exitCode: 0,
      };
    }

    const flagged = (name: string) => (ctx.flags[name] as string | undefined) || undefined;
    const path = flagged('path');
    const action: ToolAction = hook
      ? toolAction(hook, root, input)
      : { command: flagged('command'), writes: path ? [path] : [], reads: [] };
    const checks = [
      ...action.writes.map((p) => () => evaluatePath(root, p, protectedPaths)),
      ...action.reads.map((p) => () => evaluateSecretPath(p, secretGlobs)),
      ...(action.command
        ? [
            () => evaluateCommand(action.command as string, protectedPaths),
            () => evaluateSecretRead(root, action.command as string, secretGlobs),
          ]
        : []),
    ];
    let decision: Decision = { allowed: true };
    for (const check of checks) {
      decision = check();
      if (!decision.allowed) break;
    }

    if (hook) return { data: decision, warnings: [], human: hookAnswer(hook, decision), exitCode: 0 };
    return { data: decision, warnings: [], exitCode: decision.allowed ? 0 : 5 };
  },
};
