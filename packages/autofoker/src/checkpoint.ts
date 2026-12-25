import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import {
  atomicJson,
  FokerError,
  gitDirtyFiles,
  gitRead,
  isSharingError,
  retrySharing,
  taskId,
  withLock,
} from '@foker/engine';
import type { AutofokerCheckpoint, AutofokerCheckpointReason, AutofokerState } from '@foker/schemas';
import { validate } from '@foker/schemas';
import { recordFokerActivity } from './budget/activity-hook.js';
import { readHandleBounded } from './fs-bounded.js';
import { msg } from './messages.js';
import { minimizeActor, sanitizeText } from './protect.js';
import { loadModels, PATHS, readInside, StateStore } from './store.js';
import { computePhase, nextItems } from './workflow.js';

/**
 * Provider-independent checkpoints (issue #20, ADR-054). A checkpoint is a compact, hash-chained summary of
 * the run: repository position, item statuses, decisions and the next action. It references state.json and
 * the task ledger by hash and id; it never copies conversations, secrets or approvals, and it never grants
 * anything. Writers are serialized with a lock; files are written atomically and verified on read.
 */

export const DEFAULT_RETAIN = 20;
/**
 * A session lease whose heartbeat is older than this is stale: it was abandoned and another session may open the
 * run without --takeover. Every guarded write by the owner renews the heartbeat. A pid cannot prove liveness (CLI
 * calls are short-lived and sandboxed hosts use their own pid namespace), so only the heartbeat counts.
 */
export const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_CHECKPOINT_BYTES = 256 * 1024;
const MAX_DIRTY = 500;
const MAX_DECISION_REFS = 200;
const MAX_HASHED_BYTES = 8 * 1024 * 1024;
const SENSITIVE = /^(\.env.*|.*\.(pem|key|p12|pfx)|id_rsa.*|id_ed25519.*|credentials.*|\.npmrc|\.pypirc|\.netrc)$/i;

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** JSON with sorted keys: the integrity hash does not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

const newId = (prefix: 'ckp' | 'ses', now: number) => `${prefix}_${taskId(now).slice(4)}`;

export interface ProjectIdentity {
  id: string;
  git: boolean;
}

/**
 * Stable identity of the project. In git: the root commits, which every clone and worktree share. Without
 * git (or without commits): a random id kept in `.foker/autofoker/project-id`. A checkpoint copied into
 * another repository fails this check, so one project never resumes another project's state.
 */
export async function projectIdentity(root: string, options?: { create?: true }): Promise<ProjectIdentity>;
export async function projectIdentity(root: string, options: { create: false }): Promise<ProjectIdentity | null>;
export async function projectIdentity(
  root: string,
  options: { create?: boolean } = {},
): Promise<ProjectIdentity | null> {
  const roots = await gitRead(root, ['rev-list', '--max-parents=0', 'HEAD']);
  const commits =
    roots
      ?.split('\n')
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f]{40,64}$/.test(s))
      .sort() ?? [];
  if (commits.length) return { id: sha256(`git:${commits.join(',')}`), git: true };
  let local: string | undefined;
  try {
    const parsed = JSON.parse((await readInside(root, PATHS.projectId, 1024)) ?? 'null') as { id?: unknown } | null;
    if (typeof parsed?.id === 'string' && /^[0-9a-f]{64}$/.test(parsed.id)) local = parsed.id;
  } catch {
    // A corrupt id file is replaced: it only identifies a project without git history.
  }
  if (!local) {
    // Read-only callers (continuity validation) never create the id.
    if (options.create === false) return null;
    local = randomBytes(32).toString('hex');
    await mkdir(join(root, '.foker/autofoker'), { recursive: true });
    await atomicJson(join(root, PATHS.projectId), { id: local });
  }
  return { id: sha256(`local:${local}`), git: false };
}

export interface RepoSnapshot {
  branch: string | null;
  head: string | null;
  worktree: string;
  dirty: { path: string; hash: string | null }[];
  dirty_truncated: boolean;
}

/** Hash of a regular file's bytes, or null if it is missing, too large, a link or sensitive. */
async function fileHash(root: string, path: string): Promise<string | null> {
  if (SENSITIVE.test(basename(path)) || path.startsWith('.foker/')) return null;
  try {
    const handle = await open(join(root, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_HASHED_BYTES) return null;
      const bytes = await readHandleBounded(handle, MAX_HASHED_BYTES);
      return bytes ? sha256(bytes) : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Branch, HEAD, worktree and uncommitted files with content hashes (read-only git). */
export async function repoSnapshot(root: string): Promise<RepoSnapshot> {
  const [branchOut, headOut, topOut] = await Promise.all([
    gitRead(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    gitRead(root, ['rev-parse', '--verify', '-q', 'HEAD']),
    gitRead(root, ['rev-parse', '--show-toplevel']),
  ]);
  const head = headOut?.trim() || null;
  const top = topOut?.trim() || root;
  const real = await realpath(top).catch(() => top);
  const files = (await gitDirtyFiles(root)).filter((p) => !p.startsWith('.foker/')).sort();
  const dirty: RepoSnapshot['dirty'] = [];
  for (const path of files.slice(0, MAX_DIRTY)) dirty.push({ path, hash: await fileHash(root, path) });
  return {
    branch: branchOut?.trim() && branchOut.trim() !== 'HEAD' ? branchOut.trim() : null,
    head: head && /^[0-9a-f]{40,64}$/.test(head) ? head : null,
    worktree: sha256(real),
    dirty,
    dirty_truncated: files.length > MAX_DIRTY,
  };
}

export interface SessionRecord {
  schema_version: 1;
  /** Unique per agent session: two instances of one host, user and machine get different ids. */
  session_id: string;
  host: string | null;
  actor: string | null;
  pid: number;
  machine: string;
  started_at: string;
  heartbeat_at: string;
  /** Ownership generation: +1 on every new owner. Absent in records written before ADR-054 rev. 2 (= 0). */
  epoch?: number;
  /** Worktree (sha256 of its real path) the lease was opened in. */
  worktree?: string;
  /**
   * Hash of the conversation id the host exposes to its shell commands (see HOST_SESSION_ENV), when it
   * exposes one: later commands of the same conversation are recognised as the owner without --session.
   */
  host_session?: string;
}

/**
 * Conversation ids that hosts expose to the shell commands of one agent conversation. Only hashes are stored.
 * FOKER_HOST_SESSION is an explicit opt-in for any host or wrapper and wins. CLAUDE_CODE_SESSION_ID (Claude
 * Code) and CODEX_THREAD_ID (Codex CLI) were observed; child processes inherit them, so a host started from
 * another host's shell sees both and is ambiguous: then nothing is recognised and --session is required.
 * This is cooperative identity (like the session id itself), not authentication.
 */
export const HOST_SESSION_ENV = ['FOKER_HOST_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'] as const;

const usable = (value: string | undefined): value is string =>
  Boolean(value && value.length >= 8 && value.length <= 200);

const conversationRefs = new Map<string, string>();
/**
 * One-way reference to a host conversation id. A conversation id can act as a bearer value for its host, so
 * it goes through a key-derivation function (scrypt, low cost: the ids are long random values, the cost only
 * rules out cheap brute force of short ones) instead of a bare hash. Memoised per process.
 */
function conversationRef(name: string, value: string): string {
  const key = `${name}:${value}`;
  let ref = conversationRefs.get(key);
  if (!ref) {
    ref = scryptSync(value, `foker-host-session:${name}`, 16, { N: 1024, r: 8, p: 1 }).toString('hex');
    conversationRefs.set(key, ref);
  }
  return ref;
}

/** Hash of the current host conversation id, or null when the host exposes none or is ambiguous. */
export function hostSessionRef(env: NodeJS.ProcessEnv = process.env, explicitOnly = false): string | null {
  const explicit = env['FOKER_HOST_SESSION'];
  if (usable(explicit)) return conversationRef('FOKER_HOST_SESSION', explicit);
  if (explicitOnly) return null;
  const found = HOST_SESSION_ENV.slice(1).filter((name) => usable(env[name]));
  if (found.length !== 1) return null;
  const name = found[0] as string;
  return conversationRef(name, env[name] as string);
}

/** True when the lease was opened by the same host conversation as the current process. */
export function ownsByHostSession(
  lease: SessionRecord | null,
  env: NodeJS.ProcessEnv = process.env,
  explicitOnly = false,
): boolean {
  const ref = hostSessionRef(env, explicitOnly);
  return Boolean(lease?.host_session && ref && lease.host_session === ref);
}

/**
 * Session-kind label of a terminal used directly by a person. It is only a label: it is never evidence of a
 * human identity and grants no trust, approval, authorization or takeover. Its only effect is to NARROW
 * ownership: a human session is not recognised through agent conversation ids (CLAUDE_CODE_SESSION_ID,
 * CODEX_THREAD_ID), only through --session or FOKER_HOST_SESSION.
 */
export const HUMAN_SESSION_KIND = 'human';

/** True when the declared session kind must not bind or rejoin through agent conversation env vars. */
export const bindsExplicitlyOnly = (host: string | null | undefined): boolean => host === HUMAN_SESSION_KIND;

/** Agent conversation env vars present in this process (names only, never values). */
export function agentEnvPresent(env: NodeJS.ProcessEnv = process.env): string[] {
  return ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CLAUDECODE'].filter((name) => Boolean(env[name]));
}

const machineId = () => sha256(`machine:${hostname()}`).slice(0, 16);
const SESSION_ID = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value);
}

function parseSession(text: string | undefined): SessionRecord | null {
  if (!text) return null;
  try {
    const s = JSON.parse(text) as SessionRecord;
    const ok =
      s?.schema_version === 1 &&
      isSessionId(s.session_id) &&
      Number.isInteger(s.pid) &&
      typeof s.machine === 'string' &&
      !Number.isNaN(Date.parse(s.heartbeat_at)) &&
      (s.epoch === undefined || (Number.isInteger(s.epoch) && s.epoch >= 0));
    return ok ? s : null;
  } catch {
    return null;
  }
}

export async function readSession(root: string): Promise<SessionRecord | null> {
  return parseSession(
    await readInside(root, PATHS.session, 16 * 1024).catch((error) => {
      // A lease that exists but cannot be read now is not a missing lease: another session could be opened over it.
      if (isSharingError(error)) throw error;
      return undefined;
    }),
  );
}

/** True while the lease heartbeat is fresh. Ownership is decided by session id, never by pid or host name. */
export function sessionIsLive(session: SessionRecord, now: number): boolean {
  return now - Date.parse(session.heartbeat_at) < SESSION_TTL_MS;
}

export interface SessionOptions {
  host?: string | null;
  actor?: string | null;
  /** The caller's own session id (from a previous --resume), if it has one. */
  sessionId?: string | null;
  /** Explicit handover: the person chose to continue here although another session looks alive. */
  takeover?: boolean;
  clock?: () => number;
}

const describe = (s: SessionRecord) =>
  msg('session.describe', { host: s.host ?? msg('host.unknown'), session: s.session_id, heartbeat: s.heartbeat_at });

function activeError(lease: SessionRecord): FokerError {
  return new FokerError('FKR-TSK-002', msg('session.active', { who: describe(lease) }));
}

/**
 * A session id is a cooperative label, not a credential: a caller that declares another host than the one that
 * opened the lease is a different agent and must open its own session (a transfer is a new epoch: stale lease or
 * takeover), never continue under the other's id. Only declared hosts are compared; an undeclared one is unknown.
 */
function hostConflict(lease: SessionRecord, host: string | null | undefined): boolean {
  return Boolean(lease.host && host && lease.host !== host);
}

function otherHostError(sessionId: string, lease: SessionRecord, host: string): FokerError {
  return new FokerError(
    'FKR-TSK-002',
    msg('session.otherHost', { session: sessionId, owner: lease.host ?? msg('host.unknown'), host }),
  );
}

function lostError(sessionId: string, lease: SessionRecord | null): FokerError {
  return new FokerError(
    'FKR-TSK-002',
    lease
      ? msg('session.lost', { session: sessionId, who: describe(lease) })
      : msg('session.notOpen', { session: sessionId }),
  );
}

/**
 * Opens a new session lease (or rejoins the caller's own). Must run under the session lock. A live lease of
 * another session blocks unless `takeover`; the old owner then fails every guarded write (its id no longer
 * matches), so two writers never act at once. It never touches the ledger locks of other processes.
 */
export async function openSessionLocked(root: string, options: SessionOptions, now: number) {
  const iso = new Date(now).toISOString();
  const previous = await readSession(root);
  const live = Boolean(previous && sessionIsLive(previous, now));
  // Rejoin: the caller names its own lease, or is the same host conversation that opened it.
  if (
    previous &&
    options.sessionId &&
    previous.session_id === options.sessionId &&
    hostConflict(previous, options.host)
  )
    throw otherHostError(options.sessionId, previous, options.host as string);
  if (
    previous &&
    ((options.sessionId && previous.session_id === options.sessionId) ||
      (!options.sessionId && ownsByHostSession(previous, process.env, bindsExplicitlyOnly(options.host))))
  ) {
    const session: SessionRecord = { ...previous, pid: process.pid, heartbeat_at: iso };
    await atomicJson(join(root, PATHS.session), session);
    return { session, previous, takeover: false };
  }
  if (previous && live && !options.takeover) throw activeError(previous);
  const session: SessionRecord = {
    schema_version: 1,
    session_id: newId('ses', now),
    host: options.host ?? null,
    actor: minimizeActor(options.actor),
    pid: process.pid,
    machine: machineId(),
    started_at: iso,
    heartbeat_at: iso,
    epoch: (previous?.epoch ?? 0) + 1,
    worktree: sha256(await realpath(root)),
    ...(hostSessionRef(process.env, bindsExplicitlyOnly(options.host))
      ? { host_session: hostSessionRef(process.env, bindsExplicitlyOnly(options.host)) as string }
      : {}),
  };
  await atomicJson(join(root, PATHS.session), session);
  return { session, previous, takeover: live };
}

export async function openSession(
  root: string,
  options: SessionOptions = {},
): Promise<{ session: SessionRecord; previous: SessionRecord | null; takeover: boolean }> {
  await mkdir(join(root, '.foker/autofoker'), { recursive: true });
  return withLock(join(root, PATHS.sessionLock), () =>
    openSessionLocked(root, options, options.clock?.() ?? Date.now()),
  );
}

/** Runs `body` holding the session lock (for resume, which opens the lease and writes in one critical section). */
export async function withSessionLock<T>(root: string, body: () => Promise<T>): Promise<T> {
  await mkdir(join(root, '.foker/autofoker'), { recursive: true });
  return withLock(join(root, PATHS.sessionLock), body);
}

/**
 * Write fence for every Autofoker command that changes the run. Under the session lock (so a takeover cannot
 * interleave): the owner (matching id) renews its lease and writes; a caller whose id is not the owner has lost
 * ownership and is refused; a caller without id may write only while no live lease exists (single-agent use,
 * runs from before sessions).
 */
export async function withSessionWriter<T>(
  root: string,
  options: { sessionId?: string | null; host?: string | null; clock?: () => number },
  body: () => Promise<T>,
): Promise<T> {
  if (options.sessionId && !isSessionId(options.sessionId))
    throw new FokerError('FKR-INP-001', msg('session.invalidId', { value: String(options.sessionId).slice(0, 40) }));
  // Always under the lock, also for the first write of a run: a concurrent resume cannot open a lease meanwhile.
  await mkdir(join(root, '.foker/autofoker'), { recursive: true });
  return withLock(join(root, PATHS.sessionLock), async () => {
    const now = options.clock?.() ?? Date.now();
    const lease = await readSession(root);
    const sessionId =
      options.sessionId ||
      (ownsByHostSession(lease, process.env, bindsExplicitlyOnly(options.host)) ? (lease?.session_id ?? null) : null);
    if (sessionId) {
      if (!lease || lease.session_id !== sessionId) throw lostError(sessionId, lease);
      if (hostConflict(lease, options.host)) throw otherHostError(sessionId, lease, options.host as string);
      await atomicJson(join(root, PATHS.session), { ...lease, heartbeat_at: new Date(now).toISOString() });
    } else if (lease && sessionIsLive(lease, now)) throw activeError(lease);
    return body();
  });
}

export interface CheckpointRead {
  valid: AutofokerCheckpoint[];
  corrupt: { file: string; reason: string }[];
}

const FILE = /^(\d{6,})-(ckp_[0-9A-HJKMNP-TV-Z]{26})\.json$/;

async function readBounded(path: string): Promise<string | null> {
  try {
    const handle = await retrySharing(() => open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_CHECKPOINT_BYTES) return null;
      return (await readHandleBounded(handle, MAX_CHECKPOINT_BYTES))?.toString('utf8') ?? null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Verifies schema, file name and integrity hash. Returns the reason when the checkpoint must be ignored. */
export function verifyCheckpoint(value: unknown, file?: string): string | null {
  const result = validate('autofoker-checkpoint', value);
  if (!result.ok) return `schema: ${result.issues[0]?.path || '/'} ${result.issues[0]?.message ?? ''}`.trim();
  const checkpoint = value as AutofokerCheckpoint;
  const { integrity, ...body } = checkpoint;
  if (sha256(canonicalJson(body)) !== integrity) return 'integrity hash mismatch';
  if (file) {
    const m = FILE.exec(file);
    if (!m || Number(m[1]) !== checkpoint.seq || m[2] !== checkpoint.id) return 'file name does not match content';
  }
  return null;
}

/** All checkpoints, newest first, split into valid and ignored ones. Never throws on a bad file. */
export async function readCheckpoints(root: string): Promise<CheckpointRead> {
  const dir = join(root, PATHS.checkpoints);
  const names = await retrySharing(() => readdir(dir)).catch((error: NodeJS.ErrnoException) => {
    // Only a missing directory means "no checkpoints": reading an error as such would restart the sequence.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [] as string[];
    throw error;
  });
  const out: CheckpointRead = { valid: [], corrupt: [] };
  for (const file of names
    .filter((n) => n.endsWith('.json'))
    .sort()
    .reverse()) {
    if (!FILE.test(file)) {
      out.corrupt.push({ file, reason: 'unexpected file name' });
      continue;
    }
    const text = await readBounded(join(dir, file));
    if (text === null) {
      out.corrupt.push({ file, reason: 'unreadable, too large or not a regular file' });
      continue;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      out.corrupt.push({ file, reason: 'invalid JSON (partial write?)' });
      continue;
    }
    const reason = verifyCheckpoint(data, file);
    if (reason) out.corrupt.push({ file, reason });
    else out.valid.push(data as AutofokerCheckpoint);
  }
  // Sequence and chain: a duplicate seq, or a successor whose `prev` does not match its present predecessor,
  // cannot be a recovery point. Gaps are allowed only where retention removed the predecessor file.
  const bySeq = new Map<number, AutofokerCheckpoint[]>();
  for (const c of out.valid) bySeq.set(c.seq, [...(bySeq.get(c.seq) ?? []), c]);
  const damaged = new Set(out.corrupt.map((c) => Number(FILE.exec(c.file)?.[1] ?? 0)));
  const seqOf = new Map(out.valid.map((c) => [c.integrity, c.seq]));
  /**
   * First of its chain, or linked to a file that is here. A writer names the latest checkpoint that it could use,
   * which is an older one when the file just before was refused; it never skips a number, so that file must be here.
   * When that file cannot be read `prev` cannot be checked, and a whole checkpoint is not refused for the damage of
   * another one. A file without `prev` starts a chain: it is the first one, or its writer could use none of the files
   * that it found, so the one just before is here and cannot be used. The rule looks only at the neighbours: the
   * retention may have removed any older file.
   */
  const anchored = (c: AutofokerCheckpoint) => {
    const before = bySeq.get(c.seq - 1)?.length ?? 0;
    if (c.prev === null) return c.seq === 1 || before > 1 || (before === 0 && damaged.has(c.seq - 1));
    if (before === 0) return damaged.has(c.seq - 1);
    return (seqOf.get(c.prev) ?? c.seq) < c.seq;
  };
  const accepted: AutofokerCheckpoint[] = [];
  for (const [seq, group] of bySeq) {
    const candidates = group.filter((c) => anchored(c) || !bySeq.has(seq - 1));
    for (const c of group)
      if (!candidates.includes(c) || candidates.length > 1)
        out.corrupt.push({
          file: `${String(c.seq).padStart(6, '0')}-${c.id}.json`,
          reason: candidates.length > 1 ? 'duplicate sequence number' : 'broken chain: prev does not match predecessor',
        });
    if (candidates.length === 1 && candidates[0]) accepted.push(candidates[0]);
  }
  // The recovery point must be anchored. Retention keeps at least two checkpoints, so a newer checkpoint whose
  // predecessor is missing is isolated, not pruned history.
  const sorted = accepted.sort((x, y) => y.seq - x.seq);
  const anchor = sorted.findIndex(anchored);
  for (const c of anchor > 0 ? sorted.slice(0, anchor) : [])
    out.corrupt.push({
      file: `${String(c.seq).padStart(6, '0')}-${c.id}.json`,
      reason: 'isolated: predecessor missing',
    });
  out.valid = anchor > 0 ? sorted.slice(anchor) : sorted;
  return out;
}

export async function latestCheckpoint(root: string): Promise<AutofokerCheckpoint | null> {
  return (await readCheckpoints(root)).valid[0] ?? null;
}

export interface Decision {
  id: string;
  at: string;
  text: string;
  refs: string[];
  supersedes: string | null;
}

export async function readDecisions(root: string): Promise<Decision[]> {
  const rows = await new StateStore(root).readLog<Decision>(PATHS.decisions);
  return rows.filter((d) => typeof d.id === 'string' && /^DEC-\d{3,4}$/.test(d.id) && typeof d.text === 'string');
}

/** Decisions still in force: the latest of each chain, oldest first. */
export function activeDecisions(decisions: Decision[]): Decision[] {
  const superseded = new Set(decisions.map((d) => d.supersedes).filter(Boolean));
  return decisions.filter((d) => !superseded.has(d.id));
}

/** Appends a technical decision of the project (data, not instructions). */
export async function recordDecision(
  root: string,
  input: { text: string; refs?: string[]; supersedes?: string },
  options: { clock?: () => number } = {},
): Promise<Decision> {
  const text = sanitizeText(input.text, 500);
  if (!text) throw new FokerError('FKR-INP-001', msg('decision.emptyText'));
  const store = new StateStore(root, options.clock);
  return withLock(join(root, PATHS.checkpointLock), async () => {
    const all = await readDecisions(root);
    if (input.supersedes && !all.some((d) => d.id === input.supersedes))
      throw new FokerError('FKR-INP-001', msg('decision.unknown', { id: input.supersedes }));
    const n = Math.max(0, ...all.map((d) => Number(d.id.slice(4)))) + 1;
    const decision: Decision = {
      id: `DEC-${String(n).padStart(3, '0')}`,
      at: store.now(),
      text,
      refs: (input.refs ?? [])
        .map((r) => sanitizeText(r, 300))
        .filter(Boolean)
        .slice(0, 10),
      supersedes: input.supersedes ?? null,
    };
    await store.append(PATHS.decisions, decision as unknown as Record<string, unknown>);
    await store.event('decision.recorded', { id: decision.id });
    return decision;
  });
}

/** Next action derived from the backlog; deterministic and host-neutral. */
export function deriveNextAction(state: AutofokerState, host?: string | null): string {
  if (host === HUMAN_SESSION_KIND) return humanNextAction(state);
  const next = nextItems(state, 1);
  const claimed = state.items.find((i) => i.status === 'claimed');
  if (claimed)
    return `Continue ${claimed.id} (task ${claimed.task_id ?? '—'}): foker context --task ${claimed.task_id ?? '<id>'}, edit within scope, then foker task submit ${claimed.task_id ?? '<id>'} and foker autofoker reconcile`;
  const ready = next.ready[0];
  if (ready) return `foker autofoker claim ${ready.id}${host ? ` --host ${host}` : ''}${pendingHint(next)}`;
  if (next.awaiting_approval.length) return `A person approves ${next.awaiting_approval.join(', ')}`;
  if (next.blocked.length)
    return `Resolve blocked ${next.blocked.map((b) => b.id).join(', ')}: foker autofoker reconcile`;
  if (computePhase(state.items) === 'done') return 'Nothing left: the run is done';
  const paused = state.items.filter((i) => i.status === 'paused').map((i) => i.id);
  if (paused.length)
    return `No ready item: paused ${paused.join(', ')} (foker autofoker unpause <id> to retry), or check foker autofoker --status`;
  return 'No ready item: check paused or failed items with foker autofoker --status';
}

/**
 * Independent work continues while a person still has to decide: the checkpoint keeps both, so a session that
 * resumes later knows what is waiting for a person (`foker autonomy pending`) without re-deriving it.
 */
function pendingHint(next: ReturnType<typeof nextItems>): string {
  const stopped = [...next.awaiting_approval, ...next.blocked.map((b) => b.id)];
  return stopped.length
    ? ` (separately, ${stopped.length} stopped for a person: ${stopped.slice(0, 4).join(', ')}; see foker autonomy pending)`
    : '';
}

/** Manual steps for a terminal used directly by a person: plain localized text, no privilege implied. */
function humanNextAction(state: AutofokerState): string {
  const claimed = state.items.find((i) => i.status === 'claimed');
  const ready = nextItems(state, 1).ready[0];
  const head = claimed
    ? msg('human.next.continue', { id: claimed.id, task: claimed.task_id ?? '<id>' })
    : ready
      ? msg('human.next.claim', { id: ready.id })
      : msg('human.next.none');
  const paused = state.items.filter((i) => i.status === 'paused').map((i) => i.id);
  if (!claimed && !ready && paused.length)
    return `${msg('human.next.paused', { ids: paused.join(', ') })} ${msg('human.next.tail')}`.slice(0, 500);
  return `${head} ${msg('human.next.tail')}`.slice(0, 500);
}

export interface CheckpointOptions {
  host?: string | null;
  actor?: string | null;
  note?: string;
  clock?: () => number;
  takeover?: boolean;
}

/** Fields that define "the same position": a checkpoint that repeats them is not written again. */
function position(c: Pick<AutofokerCheckpoint, 'repo' | 'state' | 'next_action' | 'decisions' | 'objective'>) {
  return canonicalJson({
    repo: c.repo,
    // state.hash changes with every save (updated_at); item statuses and ledger references define the position.
    state: { phase: c.state.phase, mode: c.state.mode, items: c.state.items },
    next_action: c.next_action,
    decisions: c.decisions ?? [],
    objective: c.objective ?? null,
  });
}

const ALWAYS_WRITE = new Set<AutofokerCheckpointReason>(['pause', 'resume', 'manual']);

/**
 * Writes a checkpoint for the current run. Incremental: when nothing changed since the latest valid checkpoint
 * (same repo position, items, decisions and next action) it writes nothing, except for pause/resume/manual.
 * Applies retention afterwards. Returns the checkpoint in force.
 */
export async function writeCheckpoint(
  root: string,
  reason: AutofokerCheckpointReason,
  options: CheckpointOptions = {},
): Promise<{ written: boolean; checkpoint: AutofokerCheckpoint; pruned: string[] }> {
  const store = new StateStore(root, options.clock);
  if (!(await store.exists())) throw new FokerError('FKR-INP-001', msg('checkpoint.noRun'));
  return withLock(join(root, PATHS.checkpointLock), async () => {
    const now = options.clock?.() ?? Date.now();
    const stateText = (await readInside(root, PATHS.state)) ?? '';
    const state = await store.load();
    const [{ valid, corrupt }, project, repo, decisions, models] = await Promise.all([
      readCheckpoints(root),
      projectIdentity(root) as Promise<ProjectIdentity>,
      repoSnapshot(root),
      readDecisions(root),
      loadModels(root).catch(() => null),
    ]);
    const latest = valid[0] ?? null;
    // Records the current lease; it does not open one: writers are fenced by withSessionWriter / resume.
    // Without a lease (single-agent runs, runs from before sessions) the checkpoint gets a one-off session id.
    const lease = await readSession(root);
    const session = {
      session_id: lease?.session_id ?? newId('ses', now),
      host: options.host ?? lease?.host ?? latest?.session.host ?? null,
      actor: minimizeActor(options.actor ?? lease?.actor),
    };
    const body: Omit<AutofokerCheckpoint, 'integrity'> = {
      schema_version: 1,
      id: newId('ckp', now),
      seq: Math.max(latest?.seq ?? 0, ...corrupt.map((c) => Number(FILE.exec(c.file)?.[1] ?? 0))) + 1,
      created_at: new Date(now).toISOString(),
      reason,
      prev: latest?.integrity ?? null,
      project,
      session: { id: session.session_id, host: session.host, actor: session.actor },
      repo,
      state: {
        hash: sha256(stateText),
        phase: computePhase(state.items),
        mode: state.mode,
        items: state.items.map((i) => ({
          id: i.id,
          status: i.status,
          task_id: i.task_id,
          evidence_hash: i.evidence_hash,
        })),
      },
      objective: state.objective ?? null,
      next_action: deriveNextAction(state, session.host),
      // The schema caps references at 200: the newest active ones; older ones stay in decisions.jsonl.
      decisions: activeDecisions(decisions)
        .slice(-MAX_DECISION_REFS)
        .map((d) => d.id),
      note: options.note ? sanitizeText(options.note, 500) : null,
    };
    if (latest && !ALWAYS_WRITE.has(reason) && position(latest) === position(body))
      return { written: false, checkpoint: latest, pruned: [] };
    const checkpoint: AutofokerCheckpoint = { ...body, integrity: sha256(canonicalJson(body)) };
    const problem = verifyCheckpoint(checkpoint);
    if (problem) throw new FokerError('FKR-INT-002', msg('checkpoint.rejected', { problem }));
    const dir = join(root, PATHS.checkpoints);
    await mkdir(dir, { recursive: true });
    await atomicJson(join(dir, `${String(checkpoint.seq).padStart(6, '0')}-${checkpoint.id}.json`), checkpoint);
    await store.event('checkpoint.written', { id: checkpoint.id, seq: checkpoint.seq, reason });
    const pruned = await prune(root, [checkpoint, ...valid], models?.checkpoints?.retain ?? DEFAULT_RETAIN);
    await recordFokerActivity(root, {
      kind: 'checkpoint',
      ref: checkpoint.id,
      session_id: session.session_id,
      agent: 'foker',
      content_hash: checkpoint.integrity.slice(0, 32),
      refs: checkpoint.state.items.length,
    });
    return { written: true, checkpoint, pruned };
  });
}

/**
 * Retention: keeps the newest `retain` valid checkpoints and every pause checkpoint. Corrupt files are left in
 * place for inspection (they are skipped on read), so a bad write never deletes the evidence of what happened.
 */
async function prune(root: string, valid: AutofokerCheckpoint[], retain: number): Promise<string[]> {
  const pruned: string[] = [];
  const sorted = [...valid].sort((a, b) => b.seq - a.seq);
  for (const c of sorted.slice(Math.max(1, retain))) {
    if (c.reason === 'pause') continue;
    const file = `${String(c.seq).padStart(6, '0')}-${c.id}.json`;
    // A file that cannot be removed now (held open on Windows) stays valid and the next write tries again.
    const gone = await unlink(join(root, PATHS.checkpoints, file)).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
    if (gone) pruned.push(file);
  }
  return pruned;
}

/**
 * Best-effort checkpoint after an operation that already succeeded. A checkpoint failure must not undo or hide
 * the operation: it returns the error message instead of throwing.
 */
export async function autoCheckpoint(
  root: string,
  reason: AutofokerCheckpointReason,
  options: CheckpointOptions = {},
): Promise<{ id: string | null; written: boolean; error?: string }> {
  try {
    const result = await writeCheckpoint(root, reason, options);
    return { id: result.checkpoint.id, written: result.written };
  } catch (error) {
    return { id: null, written: false, error: error instanceof Error ? error.message.slice(0, 300) : 'error' };
  }
}
