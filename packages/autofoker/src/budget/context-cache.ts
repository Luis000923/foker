import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicJson, FokerError } from '@foker/engine';
import { BUDGET_PATHS } from './ledger.js';

/**
 * Incremental context delivery (issue #26).
 * Per session, remembers which path was delivered with which content hash so an unchanged item
 * can be sent as a reference. Metadata only: no file contents are stored.
 */
export interface DeliveredRef {
  path: string;
  content_hash: string;
  tokens: number;
  at: string;
  /** Session that delivered it; only set on a shared run scope (a session id, never content). */
  by?: string;
}

/** Where a reusable delivery was found: the caller's own session or a shared run scope. */
export type ReuseSource = 'session' | 'run';
export interface ReusedRef extends DeliveredRef {
  source: ReuseSource;
}

export interface ContextItem {
  path: string;
  content_hash: string;
  tokens: number;
  /** Rules, acceptance criteria, security policy, task contract. Always sent, never replaced. */
  essential?: boolean;
}

export interface ContextPlan {
  send: { path: string; content_hash: string; tokens: number }[];
  reuse: ReusedRef[];
  invalidated: { path: string; previous: string; current: string }[];
  tokens_saved: number;
}

interface SessionFile {
  schema: 'foker.budget.context/1';
  /** Session id, or `run~<id>` for a shared run scope (the `~` can never be part of a session id). */
  session: string;
  entries: Record<string, DeliveredRef>;
}

export const CONTEXT_CACHE_DIR = `${BUDGET_PATHS.dir}/context`;
export const MAX_CONTEXT_ENTRIES = 5000;
const SESSION_ID = /^[A-Za-z0-9._-]{1,64}$/;

const RUN_PREFIX = 'run~';

export function runKey(run: string): string {
  return `${RUN_PREFIX}${checkedSession(run)}`;
}

function checkedSession(session: string): string {
  if (!SESSION_ID.test(session) || session === '.' || session === '..')
    throw new FokerError('FKR-INP-001', 'Invalid session id: use 1-64 of A-Z a-z 0-9 . _ -');
  return session;
}

export class ContextLedger {
  constructor(
    private readonly root: string,
    private readonly clock: () => number = Date.now,
  ) {}

  private file(session: string): string {
    // `session` is already a validated id or a `run~<id>` key built by `runKey`.
    return join(this.root, CONTEXT_CACHE_DIR, `${session}.json`);
  }

  private async load(session: string): Promise<SessionFile> {
    const empty: SessionFile = { schema: 'foker.budget.context/1', session, entries: {} };
    let text: string;
    try {
      text = await readFile(this.file(session), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
      throw error;
    }
    try {
      const data = JSON.parse(text) as Partial<SessionFile>;
      if (data.schema !== 'foker.budget.context/1' || !data.entries || typeof data.entries !== 'object') return empty;
      return { ...empty, entries: data.entries };
    } catch {
      // A corrupt cache only costs a resend; never block the task on it.
      return empty;
    }
  }

  private async save(data: SessionFile): Promise<void> {
    await mkdir(join(this.root, CONTEXT_CACHE_DIR), { recursive: true });
    const paths = Object.keys(data.entries);
    if (paths.length > MAX_CONTEXT_ENTRIES) {
      const oldest = paths
        .sort((a, b) => (data.entries[a]?.at ?? '').localeCompare(data.entries[b]?.at ?? '') || a.localeCompare(b))
        .slice(0, paths.length - MAX_CONTEXT_ENTRIES);
      for (const path of oldest) delete data.entries[path];
    }
    await atomicJson(this.file(data.session), data);
  }

  /**
   * Splits items into send / reuse. An item is reused only when its content hash equals the one delivered
   * earlier (selective invalidation: a changed hash invalidates just that path) and it is not essential.
   * With `run`, a delivery made by another session of the same run (same project, same hash) also counts:
   * use it only when those agents share the delivered context, because the reference points at that copy.
   */
  async plan(session: string, items: ContextItem[], run?: string): Promise<ContextPlan> {
    checkedSession(session);
    const { entries } = await this.load(session);
    const shared = run === undefined ? {} : (await this.load(runKey(run))).entries;
    const plan: ContextPlan = { send: [], reuse: [], invalidated: [], tokens_saved: 0 };
    const seen = new Set<string>();
    for (const item of items) {
      const key = `${item.path}@${item.content_hash}`;
      // The same path and hash twice in one pack is delivered once.
      if (seen.has(key) && item.essential !== true) continue;
      seen.add(key);
      const sent = { path: item.path, content_hash: item.content_hash, tokens: item.tokens };
      const own = Object.hasOwn(entries, item.path) ? entries[item.path] : undefined;
      const common = Object.hasOwn(shared, item.path) ? shared[item.path] : undefined;
      const hit: ReusedRef | undefined =
        own && own.content_hash === item.content_hash
          ? { ...own, source: 'session' }
          : common && common.content_hash === item.content_hash
            ? { ...common, source: 'run' }
            : undefined;
      const prior = own ?? common;
      if (!hit && prior && prior.content_hash !== item.content_hash)
        plan.invalidated.push({ path: item.path, previous: prior.content_hash, current: item.content_hash });
      if (hit && item.essential !== true) {
        plan.reuse.push(hit);
        plan.tokens_saved += item.tokens;
      } else plan.send.push(sent);
    }
    return plan;
  }

  /** Records what was delivered. `adopted` are run-scope references the session now holds too. */
  async commit(
    session: string,
    sent: { path: string; content_hash: string; tokens: number }[],
    options: { run?: string; adopted?: DeliveredRef[] } = {},
  ): Promise<void> {
    checkedSession(session);
    const adopted = options.adopted ?? [];
    if (sent.length === 0 && adopted.length === 0) return;
    const at = new Date(this.clock()).toISOString();
    const own = await this.load(session);
    for (const item of sent) {
      if (item.path === '__proto__') continue;
      own.entries[item.path] = { path: item.path, content_hash: item.content_hash, tokens: item.tokens, at };
    }
    for (const ref of adopted) {
      if (ref.path === '__proto__') continue;
      own.entries[ref.path] = { path: ref.path, content_hash: ref.content_hash, tokens: ref.tokens, at };
    }
    await this.save(own);
    if (options.run !== undefined && sent.length > 0) {
      const common = await this.load(runKey(options.run));
      for (const item of sent) {
        if (item.path === '__proto__') continue;
        common.entries[item.path] = {
          path: item.path,
          content_hash: item.content_hash,
          tokens: item.tokens,
          at,
          by: session,
        };
      }
      await this.save(common);
    }
  }

  /** Forgets paths so they are sent again. Returns how many were known. */
  async invalidate(session: string, paths: string[]): Promise<number> {
    checkedSession(session);
    const data = await this.load(session);
    let removed = 0;
    for (const path of paths) {
      if (Object.hasOwn(data.entries, path)) {
        delete data.entries[path];
        removed += 1;
      }
    }
    if (removed > 0) await this.save(data);
    return removed;
  }

  async clear(session: string): Promise<void> {
    checkedSession(session);
    const data = await this.load(session);
    data.entries = {};
    await this.save(data);
  }
}
