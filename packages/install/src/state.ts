import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const STATE_DIR = '.foker/install';
export const STATE_FILE = `${STATE_DIR}/state.json`;
/** Lock generations live here as `lock.<n>`; the highest generation is the current lock. */
const LOCK_PREFIX = 'lock.';
/** Raised when the session hooks change: the next session adds them even if the installer version did not. */
export const HOOKS_REVISION = 1;

export interface InstallState {
  schema: 1;
  version: string;
  stage: 'started' | 'complete';
  targets: string[];
  /** sha256 of foker.config.yaml after the last complete run; unchanged hash + version = nothing to do. */
  config_hash?: string;
  /** Files this installer created, with the hash it wrote. Only these may be purged by uninstall. */
  created: Record<string, string>;
  /** Hook entries this installer added, by file. */
  hooks: Record<string, string>;
  /** HOOKS_REVISION of the last complete run. */
  hooks_revision?: number;
  /** Paths that did not exist before this installer wrote them; uninstall deletes them if only residue is left. */
  new_files?: string[];
  /** Last SessionStart context and the key it is valid for (see fast.ts). */
  session?: { key: string; context: string };
  updated_at: string;
}

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function fileHash(path: string): string | undefined {
  try {
    return sha256(readFileSync(path));
  } catch {
    return undefined;
  }
}

export async function readState(root: string): Promise<InstallState | undefined> {
  try {
    const value = JSON.parse(await readFile(join(root, STATE_FILE), 'utf8')) as InstallState;
    return value.schema === 1 ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function writeState(root: string, state: InstallState): Promise<void> {
  const path = join(root, STATE_FILE);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`);
  await renameRetry(tmp, path);
}

/**
 * rename with a bounded retry. On Windows the destination cannot be replaced while another process has it open
 * (a concurrent reader of the lock record): EPERM/EACCES/EBUSY for a few milliseconds. Same approach as
 * graceful-fs; any other error, or a persistent one after ~2 s, is thrown.
 */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 40 || !(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) throw error;
      await new Promise((r) => setTimeout(r, 10 + attempt * 5));
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type Holder = { pid?: number; released?: boolean };

async function generations(dir: string): Promise<number[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names
    .filter((n) => n.startsWith(LOCK_PREFIX) && /^\d+$/.test(n.slice(LOCK_PREFIX.length)))
    .map((n) => Number(n.slice(LOCK_PREFIX.length)))
    .sort((a, b) => a - b);
}

/** True when generation `path` no longer protects anything: released, or its holder is gone. */
async function free(path: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return false; // Vanished between listing and reading: list again.
  }
  try {
    const holder = JSON.parse(text) as Holder;
    // A record without a pid was not written by this lock: it protects nothing.
    return holder.released === true || typeof holder.pid !== 'number' || !alive(holder.pid);
  } catch {
    // Generations are published complete (link) and rewritten atomically (rename): unreadable means foreign.
    return true;
  }
}

/** Writes `content` to a private temporary file next to `path` and returns its name. */
async function staged(dir: string, content: string): Promise<string> {
  const tmp = join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  await writeFile(tmp, content);
  return tmp;
}

/**
 * Exclusive per-project lock by generations. The current lock is the highest `lock.<n>`. A process acquires
 * generation n+1 by creating it with O_EXCL (exactly one winner), and only when generation n is released or its
 * holder is dead. Nobody ever deletes or rewrites another live process's generation: a slow holder keeps the
 * lock however long it takes. Release marks the own generation as released (idempotent). Superseded
 * generations are deleted by the new holder. Limitation: if the OS reuses a crashed holder's PID, the lock
 * looks held until that process ends; remove `.foker/install/lock.*` by hand then (see docs/install.md).
 */
export async function acquireLock(root: string, timeoutMs = 30_000): Promise<() => Promise<void>> {
  const dir = join(root, STATE_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const gens = await generations(dir);
    const current = gens.at(-1);
    if (current === undefined || (await free(join(dir, `${LOCK_PREFIX}${current}`)))) {
      const next = (current ?? 0) + 1;
      const path = join(dir, `${LOCK_PREFIX}${next}`);
      // Publish the generation complete in one step: link fails with EEXIST if another process won it.
      const tmp = await staged(dir, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      let won = false;
      try {
        await link(tmp, path);
        won = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      } finally {
        await rm(tmp, { force: true });
      }
      const release = async () => {
        const marker = await staged(dir, JSON.stringify({ pid: process.pid, released: true }));
        await renameRetry(marker, path); // Atomic replace: readers see the holder record or the release marker.
      };
      if (won) {
        // A process that paused may have recreated a superseded generation: only the highest one holds.
        if ((await generations(dir)).some((g) => g > next)) await release();
        else {
          for (const old of gens) await rm(join(dir, `${LOCK_PREFIX}${old}`), { force: true });
          let released = false;
          return async () => {
            if (released) return;
            await release();
            released = true;
          };
        }
      }
    }
    if (Date.now() > deadline)
      throw new Error(
        `another Foker install is running in this project (${STATE_DIR}/${LOCK_PREFIX}*); retry when it finishes`,
      );
    await new Promise((r) => setTimeout(r, 50));
  }
}
