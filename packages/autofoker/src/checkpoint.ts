import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import { atomicJson, FokerError, gitDirtyFiles, gitRead, taskId, withLock } from '@foker/engine';
import type { AutofokerCheckpoint, AutofokerCheckpointReason, AutofokerState } from '@foker/schemas';
import { validate } from '@foker/schemas';
import { readHandleBounded } from './fs-bounded.js';
import { loadModels, PATHS, readInside, StateStore } from './store.js';
import { sanitizeText } from './tasks.js';
import { computePhase, nextItems } from './workflow.js';

/**
 * Provider-independent checkpoints (issue #20, ADR-054). A checkpoint is a compact, hash-chained summary of
 * the run: repository position, item statuses, decisions and the next action. It references state.json and
 * the task ledger by hash and id; it never copies conversations, secrets or approvals, and it never grants
 * anything. Writers are serialized with a lock; files are written atomically and verified on read.
 */

export const DEFAULT_RETAIN = 20;
/**
 * A session whose heartbeat is older than this is stale: another host may take over without --takeover.
 * CLI calls are short-lived and sandboxed hosts run in their own pid namespace, so a pid cannot prove that a
 * session is alive; only a recent heartbeat (some command in the last two minutes) counts as concurrent use.
 */
export const SESSION_TTL_MS = 2 * 60 * 1000;
const MAX_CHECKPOINT_BYTES = 256 * 1024;
const MAX_DIRTY = 500;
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
  session_id: string;
  host: string | null;
  actor: string | null;
  pid: number;
  machine: string;
  started_at: string;
  heartbeat_at: string;
}

const machineId = () => sha256(`machine:${hostname()}`).slice(0, 16);

function parseSession(text: string | undefined): SessionRecord | null {
  if (!text) return null;
  try {
    const s = JSON.parse(text) as SessionRecord;
    const ok =
      s?.schema_version === 1 &&
      typeof s.session_id === 'string' &&
      /^ses_[0-9A-HJKMNP-TV-Z]{26}$/.test(s.session_id) &&
      Number.isInteger(s.pid) &&
      typeof s.machine === 'string' &&
      !Number.isNaN(Date.parse(s.heartbeat_at));
    return ok ? s : null;
  } catch {
    return null;
  }
}

export async function readSession(root: string): Promise<SessionRecord | null> {
  return parseSession(await readInside(root, PATHS.session, 16 * 1024).catch(() => undefined));
}

/** True when another live session holds the run: same machine with a live pid, or a fresh heartbeat. */
export function sessionIsLive(session: SessionRecord, now: number, self = process.pid): boolean {
  const fresh = now - Date.parse(session.heartbeat_at) < SESSION_TTL_MS;
  // The calling process itself is never "another" session; any other fresh heartbeat is concurrent use.
  if (session.machine === machineId() && session.pid === self) return false;
  return fresh;
}

export interface SessionOptions {
  host?: string | null;
  actor?: string | null;
  /** Explicit handover: the person chose to continue here although another session looks alive. */
  takeover?: boolean;
  clock?: () => number;
}

/**
 * Opens (or refreshes) the session that will write checkpoints. CLI calls are short-lived processes, so the
 * session is identified by host + actor, not by pid: the same host keeps its session id; a different host
 * starts a new one. A different live session blocks unless `takeover` is set. It never touches the ledger
 * locks of other processes.
 */
export async function openSession(
  root: string,
  options: SessionOptions = {},
): Promise<{ session: SessionRecord; previous: SessionRecord | null; takeover: boolean }> {
  const now = options.clock?.() ?? Date.now();
  const iso = new Date(now).toISOString();
  await mkdir(join(root, '.foker/autofoker'), { recursive: true });
  // Check and write under one lock: two processes cannot both pass the check and both open a session.
  return withLock(join(root, PATHS.sessionLock), async () => {
    const previous = await readSession(root);
    const host = options.host ?? null;
    const actor = options.actor ?? null;
    const same = previous && previous.host === host && previous.actor === actor && previous.machine === machineId();
    if (previous && !same && sessionIsLive(previous, now) && !options.takeover)
      throw new FokerError(
        'FKR-TSK-002',
        `Another session (${previous.host ?? 'unknown host'}, heartbeat ${previous.heartbeat_at}) is active on this run. Wait, or resume with --takeover once it has stopped.`,
      );
    const session: SessionRecord = same
      ? { ...previous, pid: process.pid, heartbeat_at: iso }
      : {
          schema_version: 1,
          session_id: newId('ses', now),
          host,
          actor,
          pid: process.pid,
          machine: machineId(),
          started_at: iso,
          heartbeat_at: iso,
        };
    await mkdir(join(root, '.foker/autofoker'), { recursive: true });
    await atomicJson(join(root, PATHS.session), session);
    return { session, previous, takeover: Boolean(previous && !same) };
  });
}

export interface CheckpointRead {
  valid: AutofokerCheckpoint[];
  corrupt: { file: string; reason: string }[];
}

const FILE = /^(\d{6,})-(ckp_[0-9A-HJKMNP-TV-Z]{26})\.json$/;

async function readBounded(path: string): Promise<string | null> {
  try {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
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
  const names = await readdir(dir).catch(() => [] as string[]);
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
  const accepted = new Map<number, AutofokerCheckpoint>();
  for (const seq of [...bySeq.keys()].sort((a, b) => a - b)) {
    const group = bySeq.get(seq) ?? [];
    const before = accepted.get(seq - 1);
    const linked = (c: AutofokerCheckpoint) =>
      bySeq.has(seq - 1) ? before !== undefined && c.prev === before.integrity : true;
    const candidates = group.filter(linked);
    for (const c of group)
      if (!candidates.includes(c) || candidates.length > 1)
        out.corrupt.push({
          file: `${String(c.seq).padStart(6, '0')}-${c.id}.json`,
          reason: candidates.length > 1 ? 'duplicate sequence number' : 'broken chain: prev does not match predecessor',
        });
    if (candidates.length === 1 && candidates[0]) accepted.set(seq, candidates[0]);
  }
  // The recovery point must be anchored: first of its chain or linked to a present predecessor. Retention keeps
  // at least two checkpoints, so a newer checkpoint whose predecessor is missing is isolated, not pruned history.
  const sorted = [...accepted.values()].sort((a, b) => b.seq - a.seq);
  const anchor = sorted.findIndex((c) => c.prev === null || accepted.get(c.seq - 1)?.integrity === c.prev);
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
  if (!text) throw new FokerError('FKR-INP-001', 'decide: empty text');
  const store = new StateStore(root, options.clock);
  return withLock(join(root, PATHS.checkpointLock), async () => {
    const all = await readDecisions(root);
    if (input.supersedes && !all.some((d) => d.id === input.supersedes))
      throw new FokerError('FKR-INP-001', `Unknown decision: ${input.supersedes}`);
    const n = Math.max(0, ...all.map((d) => Number(d.id.slice(4)))) + 1;
    const decision: Decision = {
      id: `DEC-${String(n).padStart(3, '0')}`,
      at: store.now(),
      text,
      refs: (input.refs ?? []).map((r) => r.slice(0, 300)).slice(0, 10),
      supersedes: input.supersedes ?? null,
    };
    await store.append(PATHS.decisions, decision as unknown as Record<string, unknown>);
    await store.event('decision.recorded', { id: decision.id });
    return decision;
  });
}

/** Next action derived from the backlog; deterministic and host-neutral. */
export function deriveNextAction(state: AutofokerState, host?: string | null): string {
  const next = nextItems(state, 1);
  const claimed = state.items.find((i) => i.status === 'claimed');
  if (claimed)
    return `Continue ${claimed.id} (task ${claimed.task_id ?? '—'}): foker context --task ${claimed.task_id ?? '<id>'}, edit within scope, then foker task submit ${claimed.task_id ?? '<id>'} and foker autofoker reconcile`;
  const ready = next.ready[0];
  if (ready) return `foker autofoker claim ${ready.id}${host ? ` --host ${host}` : ''}`;
  if (next.awaiting_approval.length) return `A person approves ${next.awaiting_approval.join(', ')}`;
  if (next.blocked.length)
    return `Resolve blocked ${next.blocked.map((b) => b.id).join(', ')}: foker autofoker reconcile`;
  if (computePhase(state.items) === 'done') return 'Nothing left: the run is done';
  return 'No ready item: check paused or failed items with foker autofoker --status';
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
  if (!(await store.exists())) throw new FokerError('FKR-INP-001', 'No Autofoker run to checkpoint');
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
    const session = await openSession(root, {
      host: options.host ?? latest?.session.host ?? null,
      actor: options.actor ?? null,
      ...(options.takeover ? { takeover: true } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
    });
    const body: Omit<AutofokerCheckpoint, 'integrity'> = {
      schema_version: 1,
      id: newId('ckp', now),
      seq: Math.max(latest?.seq ?? 0, ...corrupt.map((c) => Number(FILE.exec(c.file)?.[1] ?? 0))) + 1,
      created_at: new Date(now).toISOString(),
      reason,
      prev: latest?.integrity ?? null,
      project,
      session: { id: session.session.session_id, host: session.session.host, actor: session.session.actor },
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
      next_action: deriveNextAction(state, session.session.host),
      decisions: activeDecisions(decisions).map((d) => d.id),
      note: options.note ? sanitizeText(options.note, 500) : null,
    };
    if (latest && !ALWAYS_WRITE.has(reason) && position(latest) === position(body))
      return { written: false, checkpoint: latest, pruned: [] };
    const checkpoint: AutofokerCheckpoint = { ...body, integrity: sha256(canonicalJson(body)) };
    const problem = verifyCheckpoint(checkpoint);
    if (problem) throw new FokerError('FKR-INT-002', `Checkpoint rejected before write: ${problem}`);
    const dir = join(root, PATHS.checkpoints);
    await mkdir(dir, { recursive: true });
    await atomicJson(join(dir, `${String(checkpoint.seq).padStart(6, '0')}-${checkpoint.id}.json`), checkpoint);
    await store.event('checkpoint.written', { id: checkpoint.id, seq: checkpoint.seq, reason });
    const pruned = await prune(root, [checkpoint, ...valid], models?.checkpoints?.retain ?? DEFAULT_RETAIN);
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
    await unlink(join(root, PATHS.checkpoints, file)).catch(() => undefined);
    pruned.push(file);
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
