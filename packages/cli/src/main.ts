import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import { type ParseArgsConfig, parseArgs } from 'node:util';
import { FokerError } from '@foker/core';
import { commands, globalFlags, groupHelp, help, isGroup, overview, suggest, topLevelNames } from './registry.js';
import { findAutofokerRoot, findProjectRoot } from './root.js';
import type { Message, Result } from './types.js';
export interface IO {
  stdout(text: string): void;
  stderr(text: string): void;
  isTTY: boolean;
  /** stderr es un terminal: habilita color en diagnósticos (nunca en stdout ni en JSON). */
  stderrIsTTY?: boolean;
  confirm?: (message: string) => Promise<boolean>;
  prompt?: (message: string) => Promise<string>;
  trustBaseDir?: string;
  stdin?: () => Promise<string>;
  bytes?: { read(): Promise<Buffer>; write(data: Uint8Array): void };
}
const withHint = (error: FokerError, hint: string) => Object.assign(error, { hint });
/** Errores del sistema de archivos: no son fallos de Foker, así que el hint dice qué revisar. */
function systemHint(error: unknown): string | undefined {
  const { code, path } = (error ?? {}) as { code?: unknown; path?: unknown };
  const where = typeof path === 'string' ? ` (${path})` : '';
  if (code === 'EACCES' || code === 'EPERM')
    return `Sin permiso de escritura${where}: revisa propietario y permisos; ejecuta Foker con el mismo usuario que creó .foker/`;
  if (code === 'EROFS') return `Sistema de archivos de solo lectura${where}`;
  if (code === 'ENOSPC') return `Disco lleno${where}: libera espacio y repite el comando`;
  return undefined;
}
/** Comandos que crean un proyecto o fijan su raíz explícitamente: usan el directorio actual tal cual. */
const ROOTLESS = new Set(['init', 'spec', 'mcp']);
/**
 * Keeps the last whole answer of a command in the local state of Foker, for whoever got the compact one. Only where that
 * state already exists, one file for each command and subject, and never as a reason to fail.
 */
async function keepWhole(result: Result, command: string, root: string): Promise<string | undefined> {
  try {
    const { lstat, mkdir } = await import('node:fs/promises');
    const { join } = await import('node:path');
    if (!(await lstat(join(root, '.foker'))).isDirectory()) return undefined;
    await mkdir(join(root, '.foker', 'out'), { recursive: true, mode: 0o700 });
    const { atomicJson } = await import('@foker/engine');
    const path = `.foker/out/${command.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 80)}.json`;
    if (!(await lstat(join(root, '.foker', 'out'))).isDirectory()) return undefined;
    await atomicJson(join(root, path), { data: result.data, warnings: result.warnings });
    return path;
  } catch {
    return undefined;
  }
}
/**
 * Git warnings live in a light engine entry point (no engine barrel): it loads only when a command is about to
 * run; the schema catalogue loads only when an error needs its exit code. Never for --version or --help.
 */
const loadGitWarnings = () => import('@foker/engine/git');
const version = (createRequire(import.meta.url)('../package.json') as { version: string }).version;
export async function main(argv: string[], env: NodeJS.ProcessEnv, io: IO): Promise<number> {
  const start = performance.now();
  // Reconocer el primer posicional sin depender de que parseArgs acepte todos los flags.
  const stringFlags = new Set(
    [...globalFlags, ...commands.flatMap((c) => c.flags)]
      .filter((f) => f.type !== 'boolean')
      .flatMap((f) => [`--${f.name}`, ...(f.short ? [`-${f.short}`] : [])]),
  );
  let firstPositional: string | undefined;
  // `--` sin nada detrás no separa ningún posicional: es un error de uso explícito, no un `undefined` implícito.
  const danglingSeparator = argv.at(-1) === '--';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--') {
      if (i + 1 < argv.length) firstPositional = argv[i + 1];
      break;
    }
    if (!arg.startsWith('-')) {
      firstPositional = arg;
      break;
    }
    if (stringFlags.has(arg) && argv[i + 1] && !argv[i + 1]?.startsWith('-')) i++;
  }
  const mcpMode = firstPositional === 'mcp';
  let commandName = mcpMode ? 'mcp' : 'foker';
  let json = argv.includes('--json');
  let ci = env['CI'] === 'true' || argv.includes('--ci');
  let debug = argv.includes('--debug');
  let quiet = argv.includes('--quiet');
  let result: Result = { data: null, warnings: [], exitCode: 0 };
  const errors: Message[] = [];
  let human: string | undefined;
  let workingRoot = process.cwd();
  let drainGitWarnings: (() => string[]) | undefined;
  try {
    if (danglingSeparator)
      throw new FokerError('FKR-INP-001', 'El separador -- debe ir seguido de al menos un argumento posicional.');
    const options: NonNullable<ParseArgsConfig['options']> = {};
    // Flags of the selected command go last: two commands may use one name with different types
    // (`auth --revoke <id>`, `trust --revoke`), and the command being run decides.
    const selected = commands.filter((c) => c.name.split(' ')[0] === firstPositional).flatMap((c) => c.flags);
    for (const f of [...commands.flatMap((c) => c.flags), ...globalFlags, ...selected]) {
      options[f.name] = {
        type: f.type === 'boolean' ? 'boolean' : 'string',
        ...(f.type === 'string[]' ? { multiple: true } : {}),
        ...(f.short ? { short: f.short } : {}),
      };
    }
    options['help'] = { type: 'boolean', short: 'h' };
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
    } catch (error) {
      throw new FokerError('FKR-INP-001', error instanceof Error ? error.message : String(error));
    }
    json = Boolean(parsed.values['json']);
    ci = env['CI'] === 'true' || Boolean(parsed.values['ci']);
    debug = Boolean(parsed.values['debug']);
    quiet = Boolean(parsed.values['quiet']);
    const command = [...commands]
      .sort((a, b) => b.name.length - a.name.length)
      .find((c) => c.name.split(' ').every((part, i) => parsed.positionals[i] === part));
    commandName = command?.name ?? parsed.positionals[0] ?? 'foker';
    json ||= commandName === 'context' && parsed.values['format'] === 'json';
    const allowed = new Set([...globalFlags, ...(command?.flags ?? [])].map((f) => f.name));
    for (const token of parsed.tokens ?? []) {
      if (token.kind === 'option' && !allowed.has(token.name))
        throw new FokerError('FKR-INP-001', `Flag inválido para ${commandName}: --${token.name}`);
    }
    const args = parsed.positionals.slice(command?.name.split(' ').length ?? 0);
    // `foker task` sin subcomando: ayuda del grupo, como `gh pr`. Con un subcomando inexistente, error de uso.
    const groupOnly = !command && parsed.positionals.length === 1 && isGroup(commandName);
    if (parsed.positionals.length && !command && !groupOnly) {
      const group = isGroup(commandName) ? commands.filter((c) => c.name.startsWith(`${commandName} `)) : [];
      const wanted = group.length ? parsed.positionals.slice(0, 2).join(' ') : commandName;
      const guess = suggest(wanted, group.length ? group.map((c) => c.name) : topLevelNames());
      throw withHint(
        new FokerError(
          'FKR-INP-001',
          group.length
            ? `Subcomando desconocido: ${wanted}. Subcomandos: ${group.map((c) => c.name).join(', ')}`
            : `Comando desconocido: ${commandName}`,
        ),
        guess ? `¿Quisiste decir «foker ${guess}»? Lista completa: foker --help` : 'Lista de comandos: foker --help',
      );
    }
    if (command && args.length > command.maxArgs)
      throw withHint(
        new FokerError(
          'FKR-INP-001',
          `Demasiados argumentos para ${command.name}: admite ${command.maxArgs}, recibió ${args.length}`,
        ),
        `Uso: foker ${command.name} --help (entrecomilla los textos con espacios)`,
      );
    if (parsed.values['version']) {
      result.data = { version };
      human = `${version}\n`;
    } else if (parsed.values['help'] || !command) {
      human = groupOnly
        ? groupHelp(commandName)
        : command || (parsed.values['help'] && parsed.values['verbose'])
          ? help(command?.name)
          : overview(version);
      result.data = { help: human };
    } else {
      const flags: Record<string, boolean | string | string[]> = {};
      for (const f of [...globalFlags, ...command.flags]) {
        const value = parsed.values[f.name] ?? f.default;
        flags[f.name] = Array.isArray(value) ? value.map(String) : value;
      }
      drainGitWarnings = (await loadGitWarnings()).drainGitWarnings;
      drainGitWarnings(); // descarta avisos de ejecuciones previas en el mismo proceso
      // --cwd es explícito y se respeta; sin él, se sube hasta la raíz del proyecto (foker.config.yaml)
      // para que `foker map`, `foker task …` o los hooks funcionen igual desde cualquier subdirectorio.
      const here = process.cwd();
      const cwd = flags['cwd']
        ? resolve(String(flags['cwd']))
        : ROOTLESS.has(command.name)
          ? here
          : command.name === 'autofoker'
            ? findAutofokerRoot(here, args, flags)
            : findProjectRoot(here);
      workingRoot = cwd;
      // Autofoker writes plans and tasks: say which project they go to when it is not the current directory.
      if (command.name === 'autofoker' && !quiet && !flags['cwd'] && relative(here, cwd))
        io.stderr(`foker autofoker: ${cwd} (--cwd)\n`);
      result = await command.run({
        env,
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.prompt ? { prompt: io.prompt } : {}),
        ...(io.trustBaseDir ? { trustBaseDir: io.trustBaseDir } : {}),
        ...(io.stdin ? { stdin: io.stdin } : {}),
        ...(io.bytes ? { bytes: io.bytes } : {}),
        display: io.stderr,
        cwd,
        flags,
        args,
        nonInteractive: ci || Boolean(flags['non-interactive']) || !io.isTTY,
        color: !ci && !flags['no-color'] && env['NO_COLOR'] === undefined && io.isTTY,
        log: (message) => {
          if (!quiet && (debug || flags['verbose'])) io.stderr(`${message}\n`);
        },
      });
    }
  } catch (error) {
    const failure =
      error instanceof FokerError
        ? error
        : error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('FKR-')
          ? new FokerError(error.code as ConstructorParameters<typeof FokerError>[0], error.message)
          : new FokerError('FKR-INT-001', error instanceof Error ? error.message : String(error));
    result.exitCode = (await import('@foker/schemas')).errorCode(failure.code)?.exit ?? 10;
    const hint = (error as { hint?: unknown }).hint ?? systemHint(error);
    errors.push({ code: failure.code, message: failure.message, ...(typeof hint === 'string' ? { hint } : {}) });
    if (debug && !mcpMode) io.stderr(`${failure.stack ?? failure.message}\n`);
  }
  // Modo degradado: `git` ausente no rompe el comando, pero el aviso debe verse.
  for (const message of drainGitWarnings?.() ?? [])
    result.warnings.push({ code: 'FKR-MAP-001', message, hint: 'foker doctor' });
  errors.push(...(result.errors ?? []));
  const duration = Math.max(0, Math.round(performance.now() - start));
  if (mcpMode && (errors.length || (!argv.includes('--help') && !argv.includes('-h') && !argv.includes('--version')))) {
    for (const error of errors)
      io.stderr(
        `${JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'startup', code: error.code, message: error.message })}\n`,
      );
    return result.exitCode;
  }
  if (argv.includes('--compact') && !mcpMode) {
    const { compact } = await import('./compact.js');
    const small = compact(result.compact ?? result.data);
    const message = ({ code, message, hint }: Message) => ({ code, message, ...(hint ? { hint } : {}) });
    // What the command chose to leave out counts too: the whole answer stays one read away.
    const ref =
      (small.lossy || result.compact !== undefined) && !argv.includes('--dry-run')
        ? await keepWhole(
            result,
            result.keepAs ?? [commandName, ...argv.slice(1, 3).filter((a) => !a.startsWith('-'))].join(' '),
            workingRoot,
          )
        : undefined;
    const line = `${JSON.stringify({
      ok: result.exitCode === 0,
      ...(result.exitCode ? { exit: result.exitCode } : {}),
      ...(small.data === undefined
        ? {}
        : typeof small.data === 'object' && !Array.isArray(small.data)
          ? (small.data as Record<string, unknown>)
          : { data: small.data }),
      ...(result.warnings.length ? { warnings: result.warnings.map(message) } : {}),
      ...(errors.length ? { errors: errors.map(message) } : {}),
      ...(ref ? { ref } : {}),
    })}\n`;
    // The shorter of two texts that say the same, so that asking for less never gives more.
    const said = [...errors, ...result.warnings]
      .map((m) => `${m.code}: ${m.message}\n${m.hint ? `  ${m.hint}\n` : ''}`)
      .join('');
    const human = result.human === undefined || result.human.endsWith('\n') ? result.human : `${result.human}\n`;
    const plain = result.whole && human !== undefined ? `${said}${human}` : undefined;
    io.stdout(plain !== undefined && Buffer.byteLength(plain) < Buffer.byteLength(line) ? plain : line);
  } else if (json || result.json || (ci && errors.length > 0))
    io.stdout(
      `${JSON.stringify({ schema: 'foker.cli/v1', command: commandName, ok: result.exitCode === 0, exit_code: result.exitCode, data: result.data, warnings: result.warnings, errors, duration_ms: duration })}\n`,
    );
  else {
    // El hint dice cómo resolverlo: sin él, el mensaje humano solo dice qué falló.
    const colored =
      Boolean(io.stderrIsTTY) &&
      !ci &&
      !argv.includes('--no-color') &&
      env['NO_COLOR'] === undefined &&
      env['TERM'] !== 'dumb';
    const paint = (code: string, text: string) => (colored ? `\x1b[${code}m${text}\x1b[0m` : text);
    const line = (m: Message, tone: string) =>
      `${paint(tone, m.code)}: ${m.message}\n${m.hint ? `${paint('2', `  ayuda: ${m.hint}`)}\n` : ''}`;
    for (const error of errors) io.stderr(line(error, '31'));
    if (!quiet) {
      for (const warning of result.warnings) io.stderr(line(warning, '33'));
      if (!errors.length) {
        const data = result.data as { files?: number; symbols?: number; plannedFiles?: string[] } | null;
        const summary = data?.plannedFiles
          ? `Crearía: ${data.plannedFiles.join(', ')}`
          : commandName === 'map'
            ? `${data?.files} archivos, ${data?.symbols} símbolos; ${result.exitCode === 1 ? 'desactualizado' : 'correcto'}`
            : 'correcto';
        io.stdout(result.human ?? human ?? `${commandName}: ${summary}\n`);
      }
    }
  }
  if (debug) io.stderr(`Duración: ${duration} ms\n`);
  return result.exitCode;
}
