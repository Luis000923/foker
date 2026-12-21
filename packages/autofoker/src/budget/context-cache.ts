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
  reuse: DeliveredRef[];
  invalidated: { path: string; previous: string; current: string }[];
  tokens_saved: number;
}

interface SessionFile {
  schema: 'foker.budget.context/1';
  session: string;
  entries: Record<string, DeliveredRef>;
}

export const CONTEXT_CACHE_DIR = `${BUDGET_PATHS.dir}/context`;
export const MAX_CONTEXT_ENTRIES = 5000;
const SESSION_ID = /^[A-Za-z0-9._-]{1,64}$/;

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
    return join(this.root, CONTEXT_CACHE_DIR, `${checkedSession(session)}.json`);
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

  async plan(session: string, items: ContextItem[]): Promise<ContextPlan> {
    const { entries } = await this.load(session);
    const plan: ContextPlan = { send: [], reuse: [], invalidated: [], tokens_saved: 0 };
    for (const item of items) {
      const sent = { path: item.path, content_hash: item.content_hash, tokens: item.tokens };
      const prior = Object.hasOwn(entries, item.path) ? entries[item.path] : undefined;
      if (prior && prior.content_hash !== item.content_hash)
        plan.invalidated.push({ path: item.path, previous: prior.content_hash, current: item.content_hash });
      if (prior && prior.content_hash === item.content_hash && item.essential !== true) {
        plan.reuse.push(prior);
        plan.tokens_saved += item.tokens;
      } else plan.send.push(sent);
    }
    return plan;
  }

  async commit(session: string, sent: { path: string; content_hash: string; tokens: number }[]): Promise<void> {
    if (sent.length === 0) return;
    const data = await this.load(session);
    const at = new Date(this.clock()).toISOString();
    for (const item of sent) {
      if (item.path === '__proto__') continue;
      data.entries[item.path] = { path: item.path, content_hash: item.content_hash, tokens: item.tokens, at };
    }
    await this.save(data);
  }

  /** Forgets paths so they are sent again. Returns how many were known. */
  async invalidate(session: string, paths: string[]): Promise<number> {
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
    const data = await this.load(session);
    data.entries = {};
    await this.save(data);
  }
}
