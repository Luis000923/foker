import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { policyError } from './policy.js';

export interface TrustEntry {
  root_realpath: string;
  commands_hash: string;
  approved_at: string;
  approved_by: string;
  /** ADR-056: digest of the command binding (effective definitions of the validation commands) at grant time. */
  binding_digest?: string;
  /** ADR-056: locator -> digest of each binding input, so a later check can explain what changed. */
  binding_sources?: Record<string, string>;
}
/** Binding recorded with a trust entry (ADR-056). */
export interface TrustBinding {
  digest: string;
  sources: Record<string, string>;
}
const LOCK_WAIT_MS = 15_000;
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
export function assertCanTrust(origin: string): void {
  if (origin === 'mcp') throw policyError('FKR-POL-010', 'MCP nunca puede conceder confianza');
}
export class TrustStore {
  readonly path: string;
  private readonly lockWaitMs: number;
  constructor(
    baseDir = process.platform === 'win32'
      ? (process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'))
      : (process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config')),
    options: { lockWaitMs?: number } = {},
  ) {
    this.path = join(baseDir, 'foker', 'trust.json');
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  }
  async entries(): Promise<TrustEntry[]> {
    try {
      const entries: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      if (
        !Array.isArray(entries) ||
        !entries.every(
          (e) =>
            e &&
            ['root_realpath', 'commands_hash', 'approved_at', 'approved_by'].every((k) => typeof e[k] === 'string'),
        )
      )
        return [];
      return entries as TrustEntry[];
    } catch {
      return [];
    }
  }
  /**
   * Raw record match. ADR-056: a record also needs the binding digest of the current commands; records written
   * before it (no `binding_digest`) never match. Consumers use the engine's binding-aware check, which computes
   * that digest; this method only compares it.
   */
  async isTrusted(root: string, commandsHash: string, bindingDigest: string): Promise<boolean> {
    if (!bindingDigest) return false;
    const canonical = await realpath(root);
    return (await this.entries()).some(
      (e) => e.root_realpath === canonical && e.commands_hash === commandsHash && e.binding_digest === bindingDigest,
    );
  }
  /** Entry of a root, or undefined. Does not check the hash. */
  async find(root: string): Promise<TrustEntry | undefined> {
    const canonical = await realpath(root);
    return (await this.entries()).find((e) => e.root_realpath === canonical);
  }
  /**
   * Registro legacy (L0/L1): guarda quién lo declaró, no lo prueba. Con un registro de autorización activo
   * (FTIE-3) los consumidores ignoran estas entradas y exigen una entrada firmada (`put`).
   * ADR-056: `binding` registers the effective-command binding the person saw; without it the entry is
   * reported as `binding_missing` by the trust check.
   */
  async approve(
    root: string,
    commandsHash: string,
    approvedBy = userInfo().username,
    origin = 'cli',
    binding?: TrustBinding,
  ): Promise<void> {
    assertCanTrust(origin);
    await this.put({
      root_realpath: await realpath(root),
      commands_hash: commandsHash,
      approved_at: new Date().toISOString(),
      approved_by: approvedBy,
      ...(binding ? { binding_digest: binding.digest, binding_sources: binding.sources } : {}),
    });
  }
  /** Sustituye la entrada de una raíz. La validez de una entrada firmada la decide quien la lee. */
  async put(entry: TrustEntry): Promise<void> {
    const canonical = await realpath(entry.root_realpath);
    await this.locked(async (fence) => {
      const entries = (await this.entries()).filter((e) => e.root_realpath !== canonical);
      entries.push({ ...entry, root_realpath: canonical });
      await this.write(entries, fence);
    });
  }
  /** Removes the record of a root (lowering privilege). Returns whether a record existed. */
  async revoke(root: string): Promise<boolean> {
    const canonical = await realpath(root).catch(() => resolve(root));
    return this.locked(async (fence) => {
      const entries = await this.entries();
      const kept = entries.filter((e) => e.root_realpath !== canonical);
      if (kept.length === entries.length) return false;
      await this.write(kept, fence);
      return true;
    });
  }
  private async write(entries: TrustEntry[], fence: () => Promise<void>): Promise<void> {
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(entries)}\n`, { mode: 0o600, flag: 'wx' });
      await fence();
      await rename(temp, this.path);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  /**
   * Serializes read-modify-write cycles with a lock file next to trust.json.
   * - A lock is created whole and atomically (temp file + `link`, which fails if the path exists) and holds
   *   `{ pid, hostname, token, created }`; only its owner (matching token) releases it.
   * - A lock is removed by someone else only when its owner is provably gone: same host and no such process.
   *   Age never makes a lock stale, so a live but paused owner can never be displaced; a lock from another host,
   *   or one whose owner cannot be checked, fails closed with the path to remove by hand.
   * - Removal of a dead owner's lock is claimed first with an exclusive `<lock>.<token>.claim`: only the claim
   *   holder may delete that token, and the dead owner cannot release it, so the deleted file is always the dead
   *   lock and never a fresh one. A claim whose holder died is recovered with the same rule.
   * - Before replacing trust.json the writer checks it still holds the lock (defence in depth).
   */
  private async locked<T>(action: (fence: () => Promise<void>) => Promise<T>): Promise<T> {
    await mkdir(dirname(this.path), { recursive: true });
    const lock = `${this.path}.lock`;
    const token = randomUUID();
    await this.acquire(lock, token, Date.now() + this.lockWaitMs);
    const fence = async () => {
      if ((await readLock(lock))?.token !== token)
        throw policyError('FKR-POL-010', `Se perdió el bloqueo de trust.json (${lock}); no se escribió nada`);
    };
    try {
      return await action(fence);
    } finally {
      // Never delete a lock that is not ours.
      if ((await readLock(lock))?.token === token) await unlink(lock).catch(() => {});
    }
  }
  private async acquire(lock: string, token: string, deadline: number): Promise<void> {
    let wait = 2;
    for (;;) {
      if (await createExclusive(lock, token)) return;
      const observed = await readLock(lock);
      // Recovery of a dead owner's lock is one bounded attempt per round: the deadline and the back-off below
      // always apply, so a live claimer, an unreadable claim or a failed unlink can only make us wait, then fail.
      if (observed && ownerIsGone(observed)) await removeDeadLock(lock, observed.token, 0);
      else if (Date.now() <= deadline) {
        await sleep(wait);
        wait = Math.min(wait * 2, 50);
        continue;
      }
      if (Date.now() > deadline) {
        const who =
          observed?.hostname && observed.hostname !== hostname()
            ? `lo creó ${observed.hostname}`
            : observed && !observed.token
              ? 'no se puede comprobar su dueño'
              : 'su dueño sigue activo o no se pudo retirar';
        throw policyError(
          'FKR-POL-010',
          `trust.json está bloqueado por otro proceso (${who}); inténtalo de nuevo. Si no hay otro foker en marcha, borra ${lock}`,
        );
      }
      await sleep(wait);
      wait = Math.min(wait * 2, 50);
    }
  }
}

/** Creates `path` whole with this process as owner, or returns false if it exists. */
async function createExclusive(path: string, token: string): Promise<boolean> {
  const temp = `${path}.${token}.${randomUUID()}.tmp`;
  const body = `${JSON.stringify({ pid: process.pid, hostname: hostname(), token, created: Date.now() })}\n`;
  try {
    await writeFile(temp, body, { flag: 'wx', mode: 0o600 });
    await link(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw policyError('FKR-POL-010', `No se pudo bloquear trust.json (${path}): ${(error as Error).message}`);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

const MAX_CLAIM_DEPTH = 8;

/**
 * Deletes the lock at `path` if it still holds `deadToken`, whose owner is gone. Exactly one process can hold the
 * claim for a token, so no two processes ever race on the same deletion.
 */
async function removeDeadLock(path: string, deadToken: string, depth: number): Promise<void> {
  if (!deadToken || depth > MAX_CLAIM_DEPTH) return;
  const claim = `${path}.${deadToken}.claim`;
  const mine = randomUUID();
  if (!(await createExclusive(claim, mine))) {
    const holder = await readLock(claim);
    // A claimer that died mid-recovery is recovered the same way; a live one is left to finish.
    if (holder && ownerIsGone(holder)) await removeDeadLock(claim, holder.token, depth + 1);
    return;
  }
  try {
    // Only the claim holder may delete `deadToken` and its owner cannot release it: if the path still holds it
    // now, it holds it until our unlink. If not, an earlier claimer already removed it: leave the new lock alone.
    if ((await readLock(path))?.token === deadToken) await unlink(path).catch(() => {});
  } finally {
    if ((await readLock(claim))?.token === mine) await unlink(claim).catch(() => {});
  }
}
interface LockInfo {
  pid: number;
  hostname: string;
  token: string;
}
async function readLock(path: string): Promise<LockInfo | null> {
  try {
    const text = await readFile(path, 'utf8');
    let parsed: Partial<LockInfo> = {};
    try {
      parsed = JSON.parse(text) as Partial<LockInfo>;
    } catch {
      // Unparseable (not written by this version): its owner cannot be checked, so it is never removed.
    }
    return {
      pid: Number(parsed.pid),
      hostname: String(parsed.hostname ?? ''),
      token: typeof parsed.token === 'string' ? parsed.token : '',
    };
  } catch {
    return null;
  }
}
/** True only when the owner provably no longer exists: it ran on this host and the process is gone. */
function ownerIsGone(lock: LockInfo): boolean {
  if (!lock.token || lock.hostname !== hostname() || !Number.isInteger(lock.pid) || lock.pid <= 0) return false;
  try {
    process.kill(lock.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
export async function isTrusted(
  root: string,
  commandsHash: string,
  bindingDigest: string,
  baseDir?: string,
): Promise<boolean> {
  return new TrustStore(baseDir).isTrusted(root, commandsHash, bindingDigest);
}
