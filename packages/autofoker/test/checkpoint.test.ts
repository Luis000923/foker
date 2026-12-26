/**
 * Issue #20 (ADR-054) · provider-independent checkpoints: content, integrity, dedup, retention, sessions.
 * Real git repos in temp dirs; secrets are synthetic.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from '@foker/engine';
import { type AutofokerCheckpoint, validate } from '@foker/schemas';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  activeDecisions,
  addTasks,
  deriveNextAction,
  openSession,
  PATHS,
  projectIdentity,
  readCheckpoints,
  readDecisions,
  readSession,
  recordDecision,
  repoSnapshot,
  StateStore,
  sessionIsLive,
  verifyCheckpoint,
  withSessionWriter,
  writeCheckpoint,
} from '../src/index.js';
import { setMessageLanguage } from '../src/messages.js';

// Assertions read the English catalog; the CLI default is Spanish.
beforeEach(() => setMessageLanguage('en'));

import { project } from './helpers.js';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const ckDir = (root: string) => join(root, PATHS.checkpoints);
const files = (root: string) => (existsSync(ckDir(root)) ? readdirSync(ckDir(root)).sort() : []);
const machine = () => sha(`machine:${hostname()}`).slice(0, 16);
const SESSION_ID = `ses_${'0'.repeat(26)}`;

async function run() {
  const env = await project();
  await addTasks(
    env.root,
    [
      { title: 'Build api', scope: ['api/**'] },
      { title: 'Build web', scope: ['web/**'] },
    ],
    { defaultScope: ['src/**'] },
  );
  return env;
}

function plantSession(root: string, patch: Record<string, unknown>) {
  writeFileSync(
    join(root, PATHS.session),
    JSON.stringify({
      schema_version: 1,
      session_id: SESSION_ID,
      host: 'claude-code',
      actor: null,
      pid: process.pid,
      machine: machine(),
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
      ...patch,
    }),
  );
}

describe('writeCheckpoint', () => {
  it('records repo position, items and next action; references state by hash and stores no titles', async () => {
    const { root } = await run();
    const { checkpoint, written } = await writeCheckpoint(root, 'tasks.added', { host: 'claude-code' });
    expect(written).toBe(true);
    expect(checkpoint.seq).toBe(1);
    expect(checkpoint.prev).toBeNull();
    expect(checkpoint.repo.head).toMatch(/^[0-9a-f]{40,64}$/);
    expect(checkpoint.state.items.map((i) => i.id)).toEqual(['U01', 'U02']);
    expect(checkpoint.state.hash).toBe(sha(readFileSync(join(root, PATHS.state), 'utf8')));
    expect(checkpoint.next_action).toBe('foker autofoker claim U01 --host claude-code');
    const text = readFileSync(join(ckDir(root), files(root)[0] as string), 'utf8');
    expect(text).not.toContain('Build api');
    expect(verifyCheckpoint(JSON.parse(text))).toBeNull();
    // The hash chain links the next checkpoint to this one.
    const second = await writeCheckpoint(root, 'manual');
    expect(second.checkpoint.prev).toBe(checkpoint.integrity);
  });

  it('S28 schema has no approval, trust or grant fields and rejects them', async () => {
    const { root } = await run();
    const { checkpoint } = await writeCheckpoint(root, 'manual');
    expect(Object.keys(checkpoint).filter((k) => /approv|trust|grant|token|secret/i.test(k))).toEqual([]);
    expect(validate('autofoker-checkpoint', { ...checkpoint, approval: { by: 'x' } }).ok).toBe(false);
    expect(validate('autofoker-checkpoint', { ...checkpoint, trusted: true }).ok).toBe(false);
  });

  it('dedup: two identical calls write one file; pause, resume and manual always write', async () => {
    const { root } = await run();
    const a = await writeCheckpoint(root, 'state.changed');
    const b = await writeCheckpoint(root, 'state.changed');
    expect(a.written).toBe(true);
    expect(b.written).toBe(false);
    expect(b.checkpoint.id).toBe(a.checkpoint.id);
    expect(files(root)).toHaveLength(1);
    expect((await writeCheckpoint(root, 'manual')).written).toBe(true);
    // A real change writes again.
    await addTasks(root, [{ title: 'Build docs site', scope: ['docs/**'] }], { defaultScope: ['src/**'] });
    expect((await writeCheckpoint(root, 'state.changed')).written).toBe(true);
  });

  it('S05 uncommitted changes are recorded with path and hash, but never hashed for .env or key files', async () => {
    const { root, write } = await run();
    write('src/feature.ts', 'export const a = 1;\n');
    write('.env', 'API_KEY=sk-test-SYNTHETIC-123\n');
    write('certs/server.pem', 'FAKE PEM BODY\n');
    const { checkpoint } = await writeCheckpoint(root, 'manual');
    const dirty = new Map(checkpoint.repo.dirty.map((d) => [d.path, d.hash]));
    expect(dirty.get('src/feature.ts')).toBe(sha('export const a = 1;\n'));
    expect(dirty.get('.env')).toBeNull();
    expect(dirty.get('certs/server.pem')).toBeNull();
    for (const f of files(root)) expect(readFileSync(join(ckDir(root), f), 'utf8')).not.toContain('SYNTHETIC');
    expect([...dirty.keys()].some((p) => p.startsWith('.foker/'))).toBe(false);
  });

  it('retention keeps `checkpoints.retain` newest valid ones and S11 never prunes pause checkpoints', async () => {
    const { root, write } = await run();
    write('foker/config/models.yaml', 'schema_version: 1\ncheckpoints:\n  retain: 3\n');
    const pause = await writeCheckpoint(root, 'pause', { note: 'lunch' });
    const kept: string[] = [];
    for (let i = 0; i < 6; i++) kept.push((await writeCheckpoint(root, 'manual')).checkpoint.id);
    const { valid } = await readCheckpoints(root);
    expect(valid.map((c) => c.id)).toEqual([...kept.slice(-3).reverse(), pause.checkpoint.id]);
    expect(valid.at(-1)?.reason).toBe('pause');
    expect(files(root)).toHaveLength(4);
  });

  it('a catalog cannot ask the retention to keep only one', async () => {
    const { root, write } = await run();
    write('foker/config/models.yaml', 'schema_version: 1\ncheckpoints:\n  retain: 1\n');
    for (let i = 0; i < 4; i++) await writeCheckpoint(root, 'manual');
    expect((await readCheckpoints(root)).valid.length).toBeGreaterThanOrEqual(2);
  });

  it('default retention is 20 without a catalog', async () => {
    const { root } = await run();
    for (let i = 0; i < 23; i++) await writeCheckpoint(root, 'manual');
    expect(files(root)).toHaveLength(20);
    expect((await readCheckpoints(root)).valid[0]?.seq).toBe(23);
  }, 120_000);

  it('S12 a truncated checkpoint file is ignored: latest valid is used and seq continues after it', async () => {
    const { root } = await run();
    const good = await writeCheckpoint(root, 'manual');
    const name = files(root)[0] as string;
    const partial = readFileSync(join(ckDir(root), name), 'utf8').slice(0, 120);
    writeFileSync(join(ckDir(root), `000002-${good.checkpoint.id.replace(/.$/, '1')}.json`), partial);
    const read = await readCheckpoints(root);
    expect(read.valid.map((c) => c.id)).toEqual([good.checkpoint.id]);
    expect(read.corrupt).toEqual([expect.objectContaining({ reason: expect.stringContaining('invalid JSON') })]);
    const next = await writeCheckpoint(root, 'manual');
    expect(next.checkpoint.seq).toBe(3);
    expect(next.checkpoint.prev).toBe(good.checkpoint.integrity);
    expect(files(root)).toHaveLength(3); // corrupt evidence is kept in place
  });

  it('a damaged newest checkpoint does not hide the ones written after it', async () => {
    const { root } = await run();
    for (let i = 0; i < 3; i++) await writeCheckpoint(root, 'manual');
    writeFileSync(join(ckDir(root), files(root).at(-1) as string), '{"tru');
    for (const seq of [4, 5, 6]) {
      await writeCheckpoint(root, 'manual');
      expect((await readCheckpoints(root)).valid[0]?.seq).toBe(seq);
    }
    expect((await readCheckpoints(root)).valid.map((c) => c.seq)).toEqual([6, 5, 4, 2, 1]);
  });

  it('nor does the damage of the last but one hide the newest', async () => {
    const { root } = await run();
    for (let i = 0; i < 4; i++) await writeCheckpoint(root, 'manual');
    writeFileSync(join(ckDir(root), files(root).at(-2) as string), '{"tru');
    expect((await readCheckpoints(root)).valid.map((c) => c.seq)).toEqual([4, 2, 1]);
  });

  it('a file without prev is not a new start while the one before can be read', async () => {
    const { root } = await run();
    const { checkpoint } = await writeCheckpoint(root, 'manual');
    const plant = (seq: number) => {
      const { integrity: _i, ...body } = checkpoint;
      const planted = { ...body, seq, prev: null };
      writeFileSync(
        join(ckDir(root), `${String(seq).padStart(6, '0')}-${planted.id}.json`),
        JSON.stringify({ ...planted, integrity: sha(canonicalJson(planted)) }),
      );
    };
    plant(2);
    expect((await readCheckpoints(root)).valid[0]?.seq).toBe(1);
    plant(9);
    expect((await readCheckpoints(root)).valid[0]?.seq).toBe(1);
    await writeCheckpoint(root, 'manual');
    expect((await readCheckpoints(root)).valid[0]?.seq).toBe(10);
  });

  it('a writer that could use no file starts a chain that is trusted', async () => {
    const { root } = await run();
    await writeCheckpoint(root, 'manual');
    writeFileSync(join(ckDir(root), files(root)[0] as string), '{"tru');
    expect((await writeCheckpoint(root, 'manual')).checkpoint).toMatchObject({ seq: 2, prev: null });
    await writeCheckpoint(root, 'manual');
    expect((await readCheckpoints(root)).valid.map((c) => c.seq)).toEqual([3, 2]);
  });

  it('nor does one whose predecessor was lost, nor the forks that older versions left', async () => {
    const { root } = await run();
    for (let i = 0; i < 4; i++) await writeCheckpoint(root, 'manual');
    rmSync(join(ckDir(root), files(root)[2] as string)); // 4 is isolated: the recovery point is 2
    expect((await readCheckpoints(root)).valid[0]?.seq).toBe(2);
    await writeCheckpoint(root, 'manual');
    expect((await readCheckpoints(root)).valid[0]?.seq).toBe(5);
    // Before the fix every later checkpoint named the last one that could be read (2 here) and was refused.
    const two = JSON.parse(readFileSync(join(ckDir(root), files(root)[1] as string), 'utf8'));
    const { integrity: _i, ...body } = (await readCheckpoints(root)).valid[0] as AutofokerCheckpoint;
    const fork = { ...body, seq: 6, prev: two.integrity };
    writeFileSync(
      join(ckDir(root), `000006-${fork.id}.json`),
      JSON.stringify({ ...fork, integrity: sha(canonicalJson(fork)) }),
    );
    expect((await readCheckpoints(root)).valid[0]?.seq).toBe(6);
    await writeCheckpoint(root, 'manual');
    expect((await readCheckpoints(root)).valid[0]?.seq).toBe(7);
  });

  it('nor does the retention, when it removes the file that the chain went on from', async () => {
    const { root, write } = await run();
    write('foker/config/models.yaml', 'schema_version: 1\ncheckpoints:\n  retain: 2\n');
    await writeCheckpoint(root, 'manual');
    await writeCheckpoint(root, 'manual');
    await writeCheckpoint(root, 'pause');
    rmSync(join(ckDir(root), files(root).find((f) => f.startsWith('000002')) as string)); // 3 is isolated
    for (const seq of [4, 5, 6, 7]) {
      await writeCheckpoint(root, 'manual');
      expect((await readCheckpoints(root)).valid[0]?.seq).toBe(seq);
    }
  });

  it('S13 integrity mismatch and a renamed file are both ignored', async () => {
    const { root } = await run();
    const good = await writeCheckpoint(root, 'manual');
    const name = files(root)[0] as string;
    const body = JSON.parse(readFileSync(join(ckDir(root), name), 'utf8')) as Record<string, unknown>;
    // Content edited by hand: the hash no longer matches.
    writeFileSync(
      join(ckDir(root), `000002-${good.checkpoint.id.replace(/.$/, '1')}.json`),
      JSON.stringify({ ...body, seq: 2, id: good.checkpoint.id.replace(/.$/, '1'), note: 'tampered' }),
    );
    // Valid content under a name that claims another sequence number.
    renameSync(join(ckDir(root), name), join(ckDir(root), `000009-${good.checkpoint.id}.json`));
    const read = await readCheckpoints(root);
    expect(read.valid).toEqual([]);
    expect(read.corrupt.map((c) => c.reason).sort()).toEqual([
      'file name does not match content',
      'integrity hash mismatch',
    ]);
    expect(verifyCheckpoint({ ...body, note: 'x' })).toBe('integrity hash mismatch');
    // seq never reuses a number seen on disk.
    expect((await writeCheckpoint(root, 'manual')).checkpoint.seq).toBe(10);
  });

  it('writes need a run', async () => {
    const { root } = await project();
    await expect(writeCheckpoint(root, 'manual')).rejects.toThrow(/No Autofoker run/);
  });
});

describe('project identity and repo snapshot', () => {
  it('identity is stable across worktrees and differs between repositories', async () => {
    const a = await project();
    const b = await project();
    git(b.root, 'commit', '-q', '--amend', '--allow-empty', '-m', 'another root');
    const idA = await projectIdentity(a.root);
    expect(idA.git).toBe(true);
    expect(idA.id).toBe((await projectIdentity(a.root)).id);
    expect(idA.id).not.toBe((await projectIdentity(b.root)).id);
    const wt = `${a.root}-wt`;
    git(a.root, 'worktree', 'add', '-q', '-b', 'other', wt);
    try {
      expect((await projectIdentity(wt)).id).toBe(idA.id);
      expect((await repoSnapshot(wt)).worktree).not.toBe((await repoSnapshot(a.root)).worktree);
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('a project without git history gets a persistent local id', async () => {
    const { root } = await project();
    rmSync(join(root, '.git'), { recursive: true, force: true });
    const first = await projectIdentity(root);
    expect(first.git).toBe(false);
    expect((await projectIdentity(root)).id).toBe(first.id);
  });
});

describe('sessions', () => {
  it('S21 another live session blocks a different host; --takeover and stale heartbeats allow it', async () => {
    const { root } = await run();
    const now = Date.now();
    // Live: heartbeat just now from another machine.
    plantSession(root, { machine: 'other-machine', heartbeat_at: new Date(now).toISOString() });
    const prev = (await readSession(root)) as NonNullable<Awaited<ReturnType<typeof readSession>>>;
    expect(sessionIsLive(prev, now)).toBe(true);
    await expect(openSession(root, { host: 'codex', clock: () => now })).rejects.toThrow(/Another session/);
    expect((await readSession(root))?.host).toBe('claude-code'); // nothing changed
    const taken = await openSession(root, { host: 'codex', takeover: true, clock: () => now });
    expect(taken.takeover).toBe(true);
    expect(taken.session.host).toBe('codex');
    expect(taken.session.session_id).not.toBe(SESSION_ID);
    // Stale: 20 minutes without heartbeat.
    plantSession(root, { machine: 'other-machine', heartbeat_at: new Date(now - 20 * 60_000).toISOString() });
    const stale = await openSession(root, { host: 'opencode', clock: () => now });
    expect(stale.session.host).toBe('opencode');
  });

  it('S21 sessions are told apart by id: same host, user and machine still blocks; the owner rejoins', async () => {
    const { root } = await run();
    plantSession(root, { pid: process.ppid });
    await expect(openSession(root, { host: 'codex' })).rejects.toThrow(/Another session/);
    // A second instance of the same host on the same machine is another session.
    await expect(openSession(root, { host: 'claude-code' })).rejects.toThrow(/Another session/);
    const same = await openSession(root, { host: 'claude-code', sessionId: SESSION_ID });
    expect(same.session.session_id).toBe(SESSION_ID);
    expect(same.takeover).toBe(false);
    const taken = await openSession(root, { host: 'claude-code', takeover: true });
    expect(taken.session.session_id).not.toBe(SESSION_ID);
    expect(taken.session.epoch).toBe(1);
    expect(taken.takeover).toBe(true);
  });

  it('a session id is not shared between hosts: another declared host is refused, rejoining and writing', async () => {
    const { root } = await run();
    plantSession(root, { pid: process.ppid });
    // The lease was opened by claude-code: codex naming its id is another agent, not the owner.
    await expect(openSession(root, { host: 'codex', sessionId: SESSION_ID })).rejects.toThrow(/belongs to claude-code/);
    await expect(
      withSessionWriter(root, { sessionId: SESSION_ID, host: 'codex' }, async () => 'written'),
    ).rejects.toThrow(/belongs to claude-code/);
    // The owner host (or an undeclared one) still rejoins; the transfer is a takeover with a new epoch.
    await expect(
      withSessionWriter(root, { sessionId: SESSION_ID, host: 'claude-code' }, async () => 'ok'),
    ).resolves.toBe('ok');
    expect((await openSession(root, { sessionId: SESSION_ID })).session.session_id).toBe(SESSION_ID);
    const taken = await openSession(root, { host: 'codex', takeover: true });
    expect(taken.session.session_id).not.toBe(SESSION_ID);
    expect(taken.session.epoch).toBe(1);
  });

  it('write fence: only the owner writes; a session that lost ownership is refused; stale leases free the run', async () => {
    const { root } = await run();
    const before = files(root);
    plantSession(root, { machine: 'other-machine' });
    // writeCheckpoint records the lease, it never opens one.
    const { checkpoint } = await writeCheckpoint(root, 'manual', { host: 'claude-code' });
    expect(checkpoint.session.id).toBe(SESSION_ID);
    const write = (sessionId: string | null) => withSessionWriter(root, { sessionId }, async () => 'written');
    await expect(write(null)).rejects.toThrow(/Another session/);
    await expect(write(SESSION_ID)).resolves.toBe('written');
    const taken = await openSession(root, { host: 'codex', takeover: true });
    await expect(write(SESSION_ID)).rejects.toThrow(/no longer owns/);
    await expect(write(taken.session.session_id)).resolves.toBe('written');
    await expect(write('not-a-session')).rejects.toThrow(/Invalid session id/);
    plantSession(root, {
      session_id: taken.session.session_id,
      heartbeat_at: new Date(Date.now() - 11 * 60_000).toISOString(),
    });
    await expect(write(null)).resolves.toBe('written');
    expect(files(root).length).toBeGreaterThan(before.length);
  });
});

describe('decisions and next action', () => {
  it('records decisions, supersedes them and rejects unknown references', async () => {
    const { root } = await run();
    const d1 = await recordDecision(root, { text: 'Use SQLite for local state', refs: ['src/db.ts'] });
    const d2 = await recordDecision(root, { text: 'Use Postgres instead', supersedes: d1.id });
    expect([d1.id, d2.id]).toEqual(['DEC-001', 'DEC-002']);
    expect(activeDecisions(await readDecisions(root)).map((d) => d.id)).toEqual(['DEC-002']);
    await expect(recordDecision(root, { text: 'x', supersedes: 'DEC-099' })).rejects.toThrow(/Unknown decision/);
    await expect(recordDecision(root, { text: '   ' })).rejects.toThrow(/empty/);
    const { checkpoint } = await writeCheckpoint(root, 'manual');
    expect(checkpoint.decisions).toEqual(['DEC-002']);
  });

  it("deriveNextAction('human') gives localized manual steps and no host flag", async () => {
    const { root } = await run();
    const state = await new StateStore(root).load();
    const text = deriveNextAction(state, 'human');
    expect(text).toMatch(/claim U01/);
    expect(text).toMatch(/foker task submit/);
    expect(text).toMatch(/foker autofoker decide/);
    expect(text).toMatch(/--resume --host <claude-code\|codex> --takeover/);
    expect(text).not.toMatch(/--host human/);
    expect(text.length).toBeLessThanOrEqual(500);
    const first = state.items[0] as (typeof state.items)[number];
    first.status = 'claimed';
    first.task_id = 'tsk_X';
    expect(deriveNextAction(state, 'human')).toMatch(/foker task submit tsk_X/);
    expect(deriveNextAction(state, 'human').length).toBeLessThanOrEqual(500);
  });

  it('deriveNextAction follows claimed, ready, blocked and done states', async () => {
    const { root } = await run();
    const state = await new StateStore(root).load();
    const [first, second] = state.items as [(typeof state.items)[number], (typeof state.items)[number]];
    expect(deriveNextAction(state, 'codex')).toBe('foker autofoker claim U01 --host codex');
    first.status = 'claimed';
    first.task_id = 'tsk_X';
    expect(deriveNextAction(state)).toMatch(/^Continue U01 \(task tsk_X\)/);
    for (const i of state.items) i.status = 'done';
    expect(deriveNextAction(state)).toBe('Nothing left: the run is done');
    first.status = 'blocked';
    second.status = 'paused';
    expect(deriveNextAction(state)).toMatch(/^Resolve blocked U01/);
  });
});
