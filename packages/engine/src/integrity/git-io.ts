import { spawn } from 'node:child_process';
import { readlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { FokerError } from '@foker/core';

/**
 * Git para la captura del candidato.
 *
 * - Desactiva fsmonitor (ejecutaría un proceso configurable), la caché de no rastreados y los locks
 *   opcionales (`GIT_OPTIONAL_LOCKS=0`): ningún comando de la captura reescribe el índice real.
 * - Nunca usa `git add`: evitaría ejecutar filtros clean configurados. Los blobs se escriben con
 *   `hash-object --no-filters`.
 */
/**
 * Destino de un enlace simbólico con los bytes que Git guarda en el blob. En Windows Node crea los
 * enlaces con `\` y `readlink` los devuelve así, pero Git for Windows los lee normalizados a `/`; sin
 * esta conversión el árbol aprobado difiere del índice y del commit que haría Git.
 */
export async function readLinkGit(path: string, platform: NodeJS.Platform = process.platform): Promise<Buffer> {
  const bytes = await readlink(path, { encoding: 'buffer' });
  if (platform === 'win32') for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x5c) bytes[i] = 0x2f;
  return bytes;
}

const SAFE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.hooksPath=/dev/null'];

export interface GitRun {
  stdout: Buffer;
  code: number;
}

export function gitRaw(
  root: string,
  args: string[],
  options: { input?: Buffer | string; env?: NodeJS.ProcessEnv; allow?: number[]; timeoutMs?: number } = {},
): Promise<GitRun> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', [...SAFE_CONFIG, ...args], {
      cwd: root,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 60_000);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new FokerError('FKR-MAP-001', `git ${args[0]}: ${error.message}`, { cause: error }));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const status = code ?? -1;
      if (signal || !(status === 0 || options.allow?.includes(status)))
        return reject(
          new FokerError(
            'FKR-MAP-001',
            `git ${args[0]} falló (${signal ?? status}): ${Buffer.concat(err).toString('utf8').trim().slice(0, 300)}`,
          ),
        );
      resolvePromise({ stdout: Buffer.concat(out), code: status });
    });
    // Si Git termina sin leer stdin (EPIPE), el resultado lo decide su código de salida.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

export async function gitText(root: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await gitRaw(root, args, env ? { env } : {})).stdout.toString('utf8').trim();
}

/** The folder that all the worktrees share. `--path-format` is newer than some Git, which repeats it as if it were a path. */
export async function gitCommonDir(root: string): Promise<string | null> {
  const dir = await gitOptional(root, ['rev-parse', '--git-common-dir']);
  return dir ? resolve(root, dir) : null;
}

/** `null` si la revisión no existe (salida 1 o 128 con `--verify -q`). */
export async function gitOptional(root: string, args: string[]): Promise<string | null> {
  const run = await gitRaw(root, args, { allow: [1, 128] });
  return run.code === 0 ? run.stdout.toString('utf8').trim() : null;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/** Divide salida `-z` en rutas UTF-8; una ruta no UTF-8 se rechaza (fail-closed). */
export function splitZ(buffer: Buffer): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] !== 0) continue;
    if (i > start) {
      try {
        parts.push(decoder.decode(buffer.subarray(start, i)));
      } catch {
        throw new FokerError('FKR-INP-001', 'Ruta no UTF-8 en el árbol: no se admite en un candidato');
      }
    }
    start = i + 1;
  }
  return parts;
}
