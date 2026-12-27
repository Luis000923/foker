/**
 * Optional use of a Caveman engine that the person installed (https://github.com/JuliusBrussee/caveman, Apache-2.0).
 * Foker has no code of it here, never downloads it and works the same without it.
 *
 * Only `caveman-engine` is started, because it is a filter: no account, network, proxy or telemetry in its sources. It
 * gets text that is already redacted, an environment without the variables of the session, and a folder of its own that
 * is deleted: it keeps the original of what it shortens, and that copy must not stay outside Foker.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FokerError } from '@foker/core';
import { findInterpreter } from '../syntax.js';

export const CAVEMAN_BINARY = 'caveman-engine';
const TIMEOUT_MS = 10_000;
const STALE_MS = 60 * 60 * 1000;
const MAX_OUTPUT = 32 * 1024 * 1024;

export interface CavemanApproval {
  path: string;
  sha256: string;
  version: string;
  approved_at: string;
}
export type CavemanState =
  | { state: 'not_installed' | 'not_enabled'; path?: string }
  | { state: 'changed'; path: string }
  | { state: 'ready'; approval: CavemanApproval };

/** Outside the project, beside the trust of the person: an agent that edits the project does not reach it. */
function approvalPath(baseDir?: string): string {
  const base =
    baseDir ??
    (process.platform === 'win32'
      ? (process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'))
      : (process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config')));
  return join(base, 'foker', 'caveman.json');
}
async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
async function approval(baseDir?: string): Promise<CavemanApproval | undefined> {
  try {
    const v = JSON.parse(await readFile(approvalPath(baseDir), 'utf8')) as CavemanApproval;
    return [v.path, v.sha256, v.version, v.approved_at].every((x) => typeof x === 'string') ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The program in the PATH and its digest, without starting it. Never one inside the project. */
export async function findCaveman(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<{ path: string; sha256: string } | undefined> {
  const found = await findInterpreter(root, [CAVEMAN_BINARY], env);
  if (!found) return undefined;
  const path = await realpath(found);
  return { path, sha256: await sha256(path) };
}

export async function cavemanState(root: string, env: NodeJS.ProcessEnv, baseDir?: string): Promise<CavemanState> {
  const found = await findCaveman(root, env);
  if (!found) return { state: 'not_installed' };
  const saved = await approval(baseDir);
  if (!saved) return { state: 'not_enabled', path: found.path };
  return saved.path === found.path && saved.sha256 === found.sha256
    ? { state: 'ready', approval: saved }
    : { state: 'changed', path: found.path };
}

/** The program to use now, or nothing. Who never accepted one pays for no search and no digest. */
export async function acceptedCaveman(
  root: string,
  env: NodeJS.ProcessEnv,
  baseDir?: string,
): Promise<CavemanApproval | undefined> {
  if (!(await approval(baseDir))) return undefined;
  const now = await cavemanState(root, env, baseDir);
  return now.state === 'ready' ? now.approval : undefined;
}

/** Records the program that the person has just accepted. Another file in its place needs their answer again. */
export async function enableCaveman(
  found: { path: string; sha256: string },
  baseDir?: string,
): Promise<CavemanApproval> {
  const answer = await start(found, ['version', '--json'], '');
  let version: unknown;
  try {
    const value = JSON.parse(answer) as { schema?: unknown; version?: unknown; capabilities?: unknown };
    if (
      value.schema === 'caveman.engine.version.v1' &&
      Array.isArray(value.capabilities) &&
      value.capabilities.includes('compress')
    )
      version = value.version;
  } catch {
    // Not the program that is expected.
  }
  if (typeof version !== 'string' || !/^[\w.+-]{1,60}$/.test(version))
    throw new FokerError('FKR-VAL-004', `${found.path} does not answer as ${CAVEMAN_BINARY}.`);
  const entry = { ...found, version, approved_at: new Date().toISOString() };
  const path = approvalPath(baseDir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
  return entry;
}
export async function disableCaveman(baseDir?: string): Promise<void> {
  await rm(approvalPath(baseDir), { force: true });
}

/** The type is given because Foker knows it: left to guess, the engine takes many logs for source code. */
export function runCaveman(entry: CavemanApproval, text: string): Promise<string> {
  return start(entry, ['compress', '--type', 'log'], text);
}

const HOME_PREFIX = 'foker-caveman-';
/** A run that was killed leaves its folder, with a copy of the redacted text. The next one deletes it. */
async function sweep(): Promise<void> {
  const uid = process.getuid?.();
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    if (!/^foker-caveman-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(tmpdir(), name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory() || (uid !== undefined && info.uid !== uid)) continue;
    if (Date.now() - info.mtimeMs > STALE_MS) await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Runs a private copy, and only after its digest is the expected one: the file of the path may change between the check
 * and the start.
 */
async function start(
  program: { path: string; sha256: string },
  args: readonly string[],
  input: string,
  timeoutMs = TIMEOUT_MS,
): Promise<string> {
  await sweep();
  const home = await mkdtemp(join(tmpdir(), HOME_PREFIX));
  try {
    const path = join(home, process.platform === 'win32' ? `${CAVEMAN_BINARY}.exe` : CAVEMAN_BINARY);
    await copyFile(program.path, path);
    if ((await sha256(path)) !== program.sha256) throw new Error('the program changed');
    await chmod(path, 0o500);
    return await new Promise<string>((done, fail) => {
      const child = spawn(path, [...args], {
        cwd: home,
        shell: false,
        // Its own group, so that what it starts ends with it.
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: {
          HOME: home,
          USERPROFILE: home,
          TMPDIR: home,
          TEMP: home,
          TMP: home,
          CAVEMAN_HOME: home,
          CAVEMAN_CCR_DB: join(home, 'ccr.db'),
          CAVEMAN_TELEMETRY: '0',
          DO_NOT_TRACK: '1',
          ...(process.env['SystemRoot'] ? { SystemRoot: process.env['SystemRoot'] } : {}),
        },
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let problem: string | undefined;
      const stop = (why: string) => {
        if (problem) return;
        problem = why;
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
        // `close` waits for whoever holds the pipe, so it is not waited for.
        child.stdout.destroy();
        fail(new Error(why));
      };
      const timer = setTimeout(() => stop('timeout'), timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) stop('output too large');
        else chunks.push(chunk);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        fail(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (problem || code !== 0) {
          fail(new Error(problem ?? `exit ${code}`));
          return;
        }
        try {
          done(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
          fail(new Error('invalid UTF-8'));
        }
      });
      // It may end without reading everything.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
