import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, link, lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { FokerError } from '@foker/engine';
import { type ExecutionHost, executionConfig, executionPaths, type Registration } from '@foker/integrations';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from '../fs-bounded.js';

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const conflict = () => new FokerError('FKR-SYN-001', 'Configuración ajena o modificada; no se sobrescribe.');
async function directory(path: string, create: boolean) {
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
  const info = await lstat(path).catch((e: unknown) => {
    if (!missing(e)) throw e;
  });
  if (info && (!info.isDirectory() || (await realpath(path)) !== path)) throw conflict();
}

async function inspect(path: string): Promise<{ text: string; mode: number } | null> {
  await directory(dirname(path), false);
  let fd: FileHandle;
  try {
    fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const failed = await classifyFailedOpen(e, path);
    if (failed === 'missing') return null;
    if (failed === 'symlink' || failed === 'directory') throw conflict();
    if (missing(e)) return null;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EISDIR') throw conflict();
    throw e;
  }
  try {
    // Every check runs on the open descriptor, so the path cannot be swapped between check and read.
    const opened = await fd.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.size > 65536n) throw conflict();
    // Platforms without O_NOFOLLOW (Windows) follow links on open: detect them after the fact.
    if (!(await assertOpenedPathIsRegular(fd, path))) throw conflict();
    const bytes = await readHandleBounded(fd, 65536);
    if (!bytes) throw conflict();
    return { text: bytes.toString('utf8'), mode: Number(opened.mode) & 0o777 };
  } finally {
    await fd.close();
  }
}

async function read(path: string): Promise<string | null> {
  return (await inspect(path))?.text ?? null;
}

async function replace(path: string, before: string | null, after: string | null) {
  if (before === after) return;
  await directory(dirname(path), true);
  const existing = await inspect(path);
  if ((existing?.text ?? null) !== before) throw conflict();
  const mode = existing === null ? 0o600 : existing.mode;
  if (process.platform !== 'win32' && !(mode & 0o200)) throw conflict();
  if (after === null) {
    await unlink(path);
    return;
  }
  const tmp = join(dirname(path), `.foker-${randomUUID()}.tmp`);
  await writeFile(tmp, after, { flag: 'wx', mode: mode & 0o600 });
  try {
    if (before === null)
      await link(tmp, path); // Publicación exclusiva: EEXIST nunca pisa al usuario.
    else {
      if ((await read(path)) !== before) throw conflict();
      await rename(tmp, path);
    }
  } finally {
    await unlink(tmp).catch((e: unknown) => {
      if (!missing(e)) throw e;
    });
  }
}

export async function manageExecution(
  project: string,
  host: ExecutionHost,
  bin: string,
  desired?: Registration,
  apply = false,
  remove = false,
) {
  const root = await realpath(project);
  const relative = executionPaths[host];
  const target = join(root, relative);
  const state = join(root, '.foker');
  const receipt = join(state, `agent-${host}.json`);
  const render = (r: Registration) => executionConfig(host, root, process.execPath, bin, r);
  const plan = async () => {
    const current = await read(target);
    const previous = await read(receipt);
    let owned: Registration | undefined;
    if (previous !== null) {
      const p = JSON.parse(previous) as Registration;
      if (
        !p ||
        typeof p.hash !== 'string' ||
        !Array.isArray(p.checks) ||
        !p.checks.length ||
        !p.checks.every((c) => typeof c === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(c))
      )
        throw conflict();
      if (current === render(p)) owned = p;
    }
    const proposed = desired ? render(desired) : undefined;
    const status = owned ? 'managed' : previous === null && current === null ? 'absent' : 'conflict';
    const action =
      status === 'conflict'
        ? 'conflict'
        : remove
          ? owned
            ? 'remove'
            : 'none'
          : !desired || current === proposed
            ? 'none'
            : owned
              ? 'update'
              : 'create';
    if (apply) {
      if (action === 'conflict') throw conflict();
      if (action !== 'none') {
        await replace(target, current, remove ? null : (proposed as string));
        await replace(receipt, previous, remove ? null : JSON.stringify(desired));
      }
    }
    return { path: relative, status, action, ...(owned ? { binding: owned } : {}), ...(proposed ? { proposed } : {}) };
  };
  if (!apply) return plan();
  await directory(state, true);
  const lock = join(state, `agent-${host}.lock`);
  const fd = await open(lock, 'wx', 0o600);
  try {
    return await plan();
  } finally {
    await fd.close();
    await unlink(lock);
  }
}
