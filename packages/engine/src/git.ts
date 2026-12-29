import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { FokerError } from '@foker/core';

const exec = promisify(execFile);
/** Salidas con las que Git informa un resultado negativo esperado: 128 = no es repositorio, revisión o ruta inexistente; 1 = sin coincidencias. */
export const EXPECTED_GIT_EXIT_CODES: ReadonlySet<number> = new Set([1, 128]);

/** `true` si el fallo es una respuesta de Git; `false` si es del entorno (binario ausente, timeout, buffer). */
export function isExpectedGitFailure(error: unknown): boolean {
  const { code, killed, signal } = (error ?? {}) as { code?: unknown; killed?: boolean; signal?: unknown };
  return typeof code === 'number' && EXPECTED_GIT_EXIT_CODES.has(code) && !killed && !signal;
}

/** Aviso visible cuando `git` no está en el PATH (p. ej. Windows sin Git instalado). */
export const GIT_UNAVAILABLE_WARNING =
  'git no está instalado o no está en el PATH: se omiten los cambios locales (dirty_files) y las comparaciones con git; los gates usan instantáneas de hashes. Instala Git y reinicia el terminal.';

const pendingWarnings = new Set<string>();

/** Devuelve y vacía los avisos acumulados desde la última llamada (los emiten la CLI y el servidor MCP). */
export function drainGitWarnings(): string[] {
  const warnings = [...pendingWarnings];
  pendingWarnings.clear();
  return warnings;
}

export interface GitLimits {
  timeoutMs: number;
  maxBufferBytes: number;
}
const DEFAULT_LIMITS: GitLimits = { timeoutMs: 5000, maxBufferBytes: 16 * 1024 * 1024 };

/**
 * Snapshots de validación (FTIE-2): en sus raíces Git corre sin configuración global ni de sistema,
 * para que filtros, fsmonitor o hooks configurados por la persona no se ejecuten sobre el candidato.
 */
const isolatedRoots = new Set<string>();
export function registerIsolatedGitRoot(root: string): void {
  isolatedRoots.add(root);
}
export function unregisterIsolatedGitRoot(root: string): void {
  isolatedRoots.delete(root);
}
const ISOLATED_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
function gitEnv(root: string): NodeJS.ProcessEnv | undefined {
  for (const isolated of isolatedRoots)
    if (root === isolated || root.startsWith(`${isolated}/`)) return { ...process.env, ...ISOLATED_ENV };
  return undefined;
}

/**
 * Ejecuta Git de solo lectura.
 * - Salida 1 o 128 (resultado negativo de Git): `null`.
 * - `git` ausente (ENOENT con el directorio existente): modo degradado explícito: `null` y un aviso en
 *   `drainGitWarnings()`. Foker funciona sin git (los gates usan instantáneas de hashes).
 * - Timeout, `maxBuffer` y el resto de fallos del entorno: se propagan como `FKR-MAP-001`.
 */
/** Subcommands `gitRead` runs: read-only queries only (`config`, `fetch`, `commit`… are refused). */
const READ_ONLY_SUBCOMMANDS = new Set([
  '--version',
  'cat-file',
  'diff',
  'log',
  'ls-files',
  'merge-base',
  'rev-list',
  'rev-parse',
  'show',
  'status',
]);

/**
 * Options `gitRead` accepts (before `--`): those its callers use. Any other option is refused, so no option
 * that runs a program (textconv, filters, signature verification, external diff…) or writes a file can be
 * reached, abbreviated or not. Add an option here when a caller needs it, after checking it only reads.
 */
const ALLOWED_OPTIONS = new Set([
  '--abbrev-ref',
  '--batch',
  '--directory',
  '--exclude-per-directory',
  '--exclude-standard',
  '--format',
  '--git-dir',
  '--ignore-submodules',
  '--ignored',
  '--is-ancestor',
  '--max-count',
  '--max-parents',
  '--name-only',
  '--name-status',
  '--no-color',
  '--no-merges',
  '--no-renames',
  '--others',
  '--porcelain',
  '--quiet',
  '--relative',
  '--show-prefix',
  '--show-toplevel',
  '--stage',
  '--text',
  '--untracked-files',
  '--verify',
  '-q',
  '-U0',
  '-z',
]);

const isAllowedOption = (arg: string) => ALLOWED_OPTIONS.has(arg.startsWith('--') ? (arg.split('=')[0] ?? arg) : arg);

/**
 * `gitRead` is public API: callers pass fixed subcommands, but a value taken from data (a commit id, a path)
 * must never turn it into a command that writes or runs another program: read-only subcommands and allowed
 * options only. Option checks stop at `--` (paths follow); revisions never start with '-'. Throws FKR-INP-001.
 */
export function assertSafeGitArgs(args: readonly string[]): void {
  const refuse = (arg: string) => new FokerError('FKR-INP-001', `Unsafe git argument refused: ${arg.slice(0, 40)}`);
  const [subcommand] = args;
  if (!subcommand || !READ_ONLY_SUBCOMMANDS.has(subcommand)) throw refuse(subcommand ?? '(none)');
  for (const arg of args.slice(1)) {
    if (arg === '--') return;
    // Its value would be the next argument, which is not looked at as a format.
    if (arg === '--format') throw refuse(arg);
    if (arg.startsWith('-') && !isAllowedOption(arg)) throw refuse(arg);
    // `%G…`, also as `%+G…`, verifies signatures, which runs the program that the configuration names. A format
    // without `%` can be the name of one that the configuration defines.
    if (/^--format=(?:.*%[-+ ]?G|[^%]+$)/s.test(arg)) throw refuse(arg);
  }
}

export async function gitRead(
  root: string,
  args: string[],
  limits: GitLimits = DEFAULT_LIMITS,
): Promise<string | null> {
  assertSafeGitArgs(args);
  try {
    // GIT_OPTIONAL_LOCKS=0: `git status` y similares no reescriben el índice de la persona (FTIE-2).
    // GIT_NO_LAZY_FETCH=1: reading a partial clone never goes to the network.
    const env = { ...(gitEnv(root) ?? { ...process.env, GIT_OPTIONAL_LOCKS: '0' }), GIT_NO_LAZY_FETCH: '1' };
    // diff/show never run an external diff or a textconv driver configured in the repository or environment.
    const [sub, ...rest] = args;
    // status/diff never start a file-system monitor configured in the repository (core.fsmonitor).
    const argv = [
      '-c',
      'core.fsmonitor=false',
      ...(sub === 'diff' || sub === 'show' || sub === 'log'
        ? // log.showSignature would run the program that verifies signatures.
          ['-c', 'log.showSignature=false', sub, '--no-ext-diff', '--no-textconv', ...rest]
        : args),
    ];
    return (await exec('git', argv, { cwd: root, timeout: limits.timeoutMs, maxBuffer: limits.maxBufferBytes, env }))
      .stdout;
  } catch (error) {
    if (isExpectedGitFailure(error)) return null;
    const { code, killed } = (error ?? {}) as { code?: unknown; killed?: boolean };
    if (code === 'ENOENT') {
      // Node informa ENOENT igual si falta el binario o el cwd: solo lo primero es «git no disponible».
      if (
        await stat(root).then(
          () => true,
          () => false,
        )
      ) {
        pendingWarnings.add(GIT_UNAVAILABLE_WARNING);
        return null;
      }
      throw new FokerError(
        'FKR-MAP-001',
        `git ${args[0] ?? ''} falló: el directorio de trabajo no existe (ENOENT): ${root}`,
        {
          cause: error,
        },
      );
    }
    // maxBuffer también mata al proceso (killed = true): se comprueba antes que el timeout.
    const reason =
      code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        ? `salida mayor de ${limits.maxBufferBytes} bytes`
        : killed || code === 'ETIMEDOUT'
          ? `timeout de ${limits.timeoutMs} ms`
          : `${String(code ?? 'error')}: ${error instanceof Error ? error.message : String(error)}`;
    throw new FokerError('FKR-MAP-001', `git ${args[0] ?? ''} falló: ${reason}`, { cause: error });
  }
}
/** Exclusiones procedentes exclusivamente de los .gitignore del árbol. */
export interface GitIgnored {
  files: Set<string>;
  directories: Set<string>;
}
const separators = (value: string) => (process.platform === 'win32' ? value.replaceAll('\\', '/') : value);
export async function gitIgnoredPaths(root: string): Promise<GitIgnored | null> {
  const output = await gitRead(root, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-per-directory=.gitignore',
    '--directory',
    '-z',
    '--',
    '.',
  ]);
  if (output === null) return null;
  const files = new Set<string>();
  const directories = new Set<string>();
  for (const value of output.split('\0').filter(Boolean)) {
    const path = posix.normalize(separators(value));
    if (path.endsWith('/')) directories.add(path.slice(0, -1));
    else files.add(path);
  }
  return { files, directories };
}

/** Git did not answer, and a task cannot be judged without that answer. */
export const gitSilent = (command: string) =>
  new FokerError(
    'FKR-MAP-001',
    `${command} failed, so the changes of the task cannot be told. Run it in the project: it says what is wrong with the repository or its configuration.`,
  );

/**
 * What `git status` lists. For a task (`everything`) also the source of a rename, and a submodule whatever its
 * configuration hides.
 */
export async function gitDirtyFiles(root: string, everything = false): Promise<string[]> {
  const prefixOut = await gitRead(root, ['rev-parse', '--show-prefix']);
  if (prefixOut === null) return [];
  const prefix = separators(prefixOut.trim());
  const listed = await gitRead(root, [
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=all',
    ...(everything ? ['--ignore-submodules=none'] : []),
    '--',
    '.',
  ]);
  // For a task, no answer is not the same as no changes.
  if (listed === null && everything) throw gitSilent('git status');
  const entries = listed?.split('\0') ?? [];
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const paths = [entry.slice(3)];
    if (/^[RC]|^.[RC]/.test(entry)) {
      const source = entries[++i] ?? '';
      if (everything) paths.push(source);
    }
    for (const value of paths) {
      // A repository inside this one, without a submodule, is listed with a final slash.
      const path = posix.normalize(separators(value)).replace(/\/$/, '');
      if (path.startsWith(prefix)) files.push(path.slice(prefix.length));
    }
  }
  return [...new Set(files)].sort();
}

/** Earlier changes that the Context Engine compares with a request. */
const HISTORY_COMMITS = 500;

/**
 * Subject and files of the last changes, newest first (ADR-069). It only helps to order files: without Git, or
 * when it takes too long, there is no history and the request goes on.
 */
export async function gitHistory(root: string): Promise<{ subject: string; files: string[] }[]> {
  const output = await gitRead(
    root,
    [
      'log',
      '--no-merges',
      `--max-count=${HISTORY_COMMITS}`,
      '--format=%x01%s%x00',
      '--name-only',
      '--relative',
      '-z',
      '--',
      '.',
    ],
    { timeoutMs: 2000, maxBufferBytes: 8 * 1024 * 1024 },
  ).catch(() => null);
  if (!output) return [];
  const changes: { subject: string; files: string[] }[] = [];
  for (const record of output.split('\x01').slice(1)) {
    const [subject = '', ...paths] = record.split('\0');
    const files = paths.map((p) => separators(p.replace(/^\n/, ''))).filter(Boolean);
    // A sweep over the project says nothing of one request, and its list may be very long.
    if (files.length && files.length <= 20) changes.push({ subject: subject.slice(0, 200), files });
  }
  return changes;
}
