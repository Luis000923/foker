/**
 * ADR-070 · only a person takes an item out of a pause. The decision is made in the state layer: the tests call the
 * same functions that every entry point uses, with real repositories, registries and signatures.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ActionOrigin,
  agentAncestor,
  applyRegistryChange,
  challengeBytes,
  genesisChallenge,
  type SignedAuthorization,
  signFile,
} from '@foker/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as api from '../src/index.js';
import {
  addTasks,
  applyPlan,
  approveDesign,
  cancelItem,
  claimItem,
  pauseItem,
  resumeChallenge,
  StateStore,
  unpauseItem,
} from '../src/index.js';
import { caller } from '../src/resume.js';
import { planned, project, TARGET } from './helpers.js';
import { asPerson, personResumes } from './person.js';

let root: string;
let config: string;
const observe = caller.observe;
const as = (origin: ActionOrigin) => {
  caller.observe = async () => origin;
};
const yes = { confirm: async () => true };
const item = async (id = 'U01') => (await new StateStore(root).load()).items.find((i) => i.id === id);
const events = () =>
  readFileSync(join(root, '.foker/autofoker/events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((e) => String(e['type']).startsWith('item.unpause'));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'foker-resume-'));
  config = mkdtempSync(join(tmpdir(), 'foker-resume-cfg-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root });
  writeFileSync(join(root, '.gitignore'), '.foker/\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  await addTasks(root, [{ title: 'Build api' }, { title: 'Build web' }], { defaultScope: ['src/**'] });
  await pauseItem(root, 'U01', { origin: { kind: 'terminal' }, actor: 'cli:ana' });
});
afterEach(() => {
  caller.observe = observe;
  rmSync(root, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

describe('leaving a pause without an authorization registry', () => {
  it('refuses an agent, a script and an answer that is not yes, and records each refusal', async () => {
    const before = await item();
    const cases: [ActionOrigin, api.ResumeOptions, string][] = [
      [{ kind: 'agent', host: 'claude-code' }, yes, 'agent'],
      [{ kind: 'unconfirmed' }, yes, 'not_a_terminal'],
      [{ kind: 'terminal' }, { confirm: async () => false }, 'declined'],
      [{ kind: 'terminal' }, {}, 'declined'],
    ];
    for (const [origin, options, reason] of cases) {
      as(origin);
      await expect(unpauseItem(root, 'U01', options), reason).rejects.toMatchObject({ code: 'FKR-POL-010', reason });
      expect(await item()).toEqual(before);
    }
    expect(events().map((e) => [e['type'], e['reason']])).toEqual(
      cases.map(([, , reason]) => ['item.unpause_refused', reason]),
    );
    await expect(claimItem(root, 'U01')).rejects.toMatchObject({ code: 'FKR-TSK-002' });
  });

  it('a person at a terminal resumes it, and the record says who decided and what was paused', async () => {
    expect(await personResumes(root, 'U01')).toEqual({ id: 'U01', status: 'pending', changed: true });
    expect((await item())?.stop).toBeUndefined();
    expect(events()).toEqual([
      expect.objectContaining({
        type: 'item.unpaused',
        by: { assurance: 'L1', actor: 'terminal' },
        pause: expect.objectContaining({ cause: 'person_request', actor: 'cli:ana' }),
      }),
    ]);
    // Nothing to decide for an item that is not paused.
    as({ kind: 'agent', host: 'codex' });
    expect(await unpauseItem(root, 'U01')).toMatchObject({ changed: false });
  });

  it('an answer about one pause does not lift another one', async () => {
    const confirm = async () => {
      await personResumes(root, 'U01');
      await pauseItem(root, 'U01', { origin: { kind: 'terminal' }, actor: 'cli:eva' });
      return true;
    };
    await expect(asPerson(() => unpauseItem(root, 'U01', { confirm }))).rejects.toMatchObject({ reason: 'changed' });
    expect(await item()).toMatchObject({ status: 'paused', stop: { actor: 'cli:eva' } });
  });

  it('without a record of the decision the item stays paused', async () => {
    const log = join(root, '.foker/autofoker/events.jsonl');
    rmSync(log);
    mkdirSync(log);
    await expect(personResumes(root, 'U01')).rejects.toBeTruthy();
    expect((await item())?.status).toBe('paused');
  });

  it('the package gives no way to say who is calling', () => {
    expect(api).not.toHaveProperty('caller');
    expect(api).not.toHaveProperty('requirePerson');
  });
});

describe('other ways out of a pause of a person', () => {
  it('an agent cannot take the pause over nor cancel the item to add it again', async () => {
    as({ kind: 'agent', host: 'codex' });
    const agent: ActionOrigin = { kind: 'agent', host: 'codex' };
    expect(await pauseItem(root, 'U01', { origin: agent })).toMatchObject({ changed: false });
    // Not even when it claims to be the person.
    for (const origin of [agent, { kind: 'terminal' } as const])
      await expect(cancelItem(root, 'U01', { origin })).rejects.toMatchObject({ code: 'FKR-POL-010' });
    expect(await item()).toMatchObject({ status: 'paused', stop: { cause: 'person_request', actor: 'cli:ana' } });
    await asPerson(() => cancelItem(root, 'U01', { origin: { kind: 'terminal' }, actor: 'cli:ana' }));
    expect((await item())?.status).toBe('cancelled');
  });

  it('a person who pauses what an agent had paused makes it theirs', async () => {
    await pauseItem(root, 'U02', { origin: { kind: 'agent', host: 'codex' } });
    expect((await item('U02'))?.stop?.cause).toBe('agent_cancel');
    expect(await pauseItem(root, 'U02', { origin: { kind: 'terminal' }, actor: 'cli:ana' })).toMatchObject({
      changed: true,
    });
    expect(await item('U02')).toMatchObject({ paused_from: 'pending', stop: { cause: 'person_request' } });
  });
});

describe('a plan and the design gate', () => {
  it('approving the design does not take it out of a pause, whoever asks', async () => {
    const env = await project();
    await planned(env.root, 'full');
    const store = new StateStore(env.root);
    await store.update(async (state) => {
      for (const i of state.items) if (['P01', 'D01'].includes(i.id)) i.status = 'done';
    });
    await pauseItem(env.root, 'D02', { origin: { kind: 'terminal' }, actor: 'cli:ana' });
    for (const human of [false, true])
      await expect(approveDesign(env.root, { target: TARGET, actor: 'x', human })).rejects.toThrow(/unpause D02/);
    const state = await store.load();
    expect(state.items.find((i) => i.id === 'D02')?.status).toBe('paused');
    expect(state.design.approved).toBe(false);
  });

  it.each([false, true])('a new plan keeps what a paused item waits for (item in the plan: %s)', async (inPlan) => {
    const env = await project();
    const plan = await planned(env.root, 'guided');
    const find = (id: string) => plan.items.find((i) => i.id === id);
    const last = plan.items.find((i) => i.deps.some((d) => find(d)?.deps.length)) as (typeof plan.items)[number];
    const chain = new Set([last.id]);
    for (const id of chain) for (const dep of find(id)?.deps ?? []) chain.add(dep);
    await pauseItem(env.root, last.id, { origin: { kind: 'terminal' }, actor: 'cli:ana' });
    const next = { ...plan, items: plan.items.filter((i) => !chain.has(i.id) || (inPlan && i.id === last.id)) };
    const { replanned } = await applyPlan(env.root, next, { mode: 'guided' });
    expect(replanned?.kept).toEqual(expect.arrayContaining([...chain]));
    const items = (await new StateStore(env.root).load()).items;
    expect(items.find((i) => i.id === last.id)).toMatchObject({ status: 'paused', deps: last.deps });
    for (const id of chain) expect(items.filter((i) => i.id === id)).toHaveLength(1);
    // Nothing else of the old plan stays.
    expect(items.map((i) => i.id).sort()).toEqual([...new Set([...next.items.map((i) => i.id), ...chain])].sort());
  });
});

describe('leaving a pause with an authorization registry', () => {
  async function registry() {
    const keys: Record<string, string> = {};
    const identity = (id: string, type: string, operations: string[]) => {
      const key = join(config, id);
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', id, '-f', key]);
      keys[id] = key;
      return {
        id,
        type,
        public_key: readFileSync(`${key}.pub`, 'utf8').trim(),
        operations,
        scope: { repos: ['*'] },
        assurance: 'L2',
        key_options: { verify_required: false },
        status: 'active',
        valid_from: '2026-01-01T00:00:00Z',
        valid_until: null,
        revocation: null,
      };
    };
    // Written before `item.resume` existed: the approver only lists the operations of tasks.
    const identities = [
      identity('admin', 'policy_admin', ['registry.genesis', 'registry.add']),
      identity('ana', 'approver', ['task.approve', 'task.unblock']),
      identity('reviewer', 'approver', ['task.approve']),
    ];
    const sign = async (id: string, challenge: SignedAuthorization['challenge']): Promise<SignedAuthorization> => {
      const file = join(config, `${id}-${challenge.nonce}.json`);
      writeFileSync(file, challengeBytes(challenge));
      return { challenge, signature: await signFile({ keyPath: keys[id] as string, file }) };
    };
    const { challenge } = await genesisChallenge(
      root,
      { identities, profile: 'standard', authorizer: 'admin', requester: 'cli:test' },
      { baseDir: config },
    );
    await applyRegistryChange(root, await sign('admin', challenge), { baseDir: config });
    const authz = { baseDir: config };
    const request = async (id: string, by = 'ana', ttlSeconds?: number) =>
      sign(
        by,
        (
          await resumeChallenge(
            root,
            id,
            { authorizer: by, requester: 'cli:test', ...(ttlSeconds ? { ttlSeconds } : {}) },
            authz,
          )
        ).challenge,
      );
    return { authz, request };
  }

  it('needs a signature of that exact pause, whoever is at the terminal, and uses it once', async () => {
    const { authz, request } = await registry();
    await expect(asPerson(() => unpauseItem(root, 'U01', { ...yes, authz }))).rejects.toMatchObject({
      reason: 'signature_required',
    });
    // The signature is the proof: who runs the command does not matter.
    as({ kind: 'agent', host: 'codex' });
    const authorization = await request('U01');
    expect(await unpauseItem(root, 'U01', { authorization, authz })).toMatchObject({
      status: 'pending',
      changed: true,
    });
    expect(events().at(-1)).toMatchObject({
      type: 'item.unpaused',
      by: { assurance: 'L2', actor: 'id:ana', challenge_digest: expect.stringMatching(/^sha256:/) },
    });
    // Paused again: the old signature is spent and is about another pause.
    await pauseItem(root, 'U01', { origin: { kind: 'terminal' }, actor: 'cli:ana' });
    await expect(unpauseItem(root, 'U01', { authorization, authz })).rejects.toMatchObject({
      reason: 'subject_mismatch',
    });
    expect((await item())?.status).toBe('paused');
  }, 60_000);

  it.each([
    ['scope', { scope: ['**'] }],
    ['checks', { tests: ['AC-U01-1: other'] }],
    ['criteria', { acceptance: ['other'] }],
  ])(
    'refuses a signature given before the %s of the work changed',
    async (_name, change) => {
      const { authz, request } = await registry();
      const authorization = await request('U01');
      await new StateStore(root).update(async (state) => {
        Object.assign(state.items.find((i) => i.id === 'U01') as object, change);
      });
      await expect(unpauseItem(root, 'U01', { authorization, authz })).rejects.toMatchObject({
        reason: 'subject_mismatch',
      });
      expect((await item())?.status).toBe('paused');
    },
    60_000,
  );

  it('refuses the signature of another item, of a weaker identity, an expired and a changed one', async () => {
    const { authz, request } = await registry();
    await pauseItem(root, 'U02', { origin: { kind: 'terminal' }, actor: 'cli:ana' });
    await expect(unpauseItem(root, 'U01', { authorization: await request('U02'), authz })).rejects.toMatchObject({
      reason: 'subject_mismatch',
    });
    await expect(request('U01', 'reviewer')).rejects.toMatchObject({ reason: 'operation_not_allowed' });
    const short = await request('U01', 'ana', 30);
    await expect(
      unpauseItem(root, 'U01', { authorization: short, authz, clock: () => Date.now() + 31_000 }),
    ).rejects.toMatchObject({ reason: 'challenge_expired' });
    const good = await request('U01');
    const forged = { ...good, challenge: { ...good.challenge, expires_at: '2099-01-01T00:00:00Z' } };
    await expect(unpauseItem(root, 'U01', { authorization: forged, authz })).rejects.toBeTruthy();
    expect((await item())?.status).toBe('paused');
  }, 60_000);

  it('a registry that cannot be verified is not taken for a project without one', async () => {
    const { authz } = await registry();
    const file = join(root, '.git/foker/authz/registry.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('"task.unblock"', '"task.reject"'));
    await expect(asPerson(() => unpauseItem(root, 'U01', { ...yes, authz }))).rejects.toBeTruthy();
    expect((await item())?.status).toBe('paused');
  }, 60_000);
});

describe('agentAncestor', () => {
  it.runIf(process.platform === 'linux')('finds the agent above a command that dropped its own markers', async () => {
    const clean = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^(CLAUDE|CODEX|FOKER_HOST)/.test(name)),
    );
    // node (agent marker) > sh (clean) > sleep: the search starts at sh.
    const script = `
      const { spawn } = require('node:child_process');
      const child = spawn('sh', ['-c', 'echo $$; exec sleep 20'], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'inherit', 'ignore'] });
      process.on('SIGTERM', () => { child.kill(); process.exit(); });
      setInterval(() => {}, 1000);`;
    const agent = execFile(process.execPath, ['-e', script], { env: { ...clean, CODEX_THREAD_ID: 'thread-x' } });
    try {
      const pid = await new Promise<number>((done) => agent.stdout?.once('data', (text) => done(Number(text))));
      expect(await agentAncestor(pid)).toBe('codex');
    } finally {
      agent.kill();
    }
  });

  it('answers null when there is nothing to read', async () => {
    expect(await agentAncestor(1)).toBeNull();
    expect(await agentAncestor(2 ** 30)).toBeNull();
  });
});
