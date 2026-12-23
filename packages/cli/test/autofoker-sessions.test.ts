/**
 * ADR-054 rev. 2 · session leases with real, independent OS processes (the built CLI), not in-process calls.
 * Each process is one agent session: Claude/Claude, Codex/Codex, Claude/Codex and two plain terminals.
 * Real git repos in temp dirs, no network, no model calls.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BIN = resolve(__dirname, '../dist/bin.js');

interface Run {
  code: number;
  // biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
  json: Record<string, any> | null;
  stderr: string;
}

let root: string;
let config: string;

function foker(...argv: string[]): Promise<Run> {
  return fokerIn({}, ...argv);
}

function fokerIn(extra: NodeJS.ProcessEnv, ...argv: string[]): Promise<Run> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [BIN, ...argv, '--json', '--cwd', root],
      {
        env: {
          ...process.env,
          XDG_CONFIG_HOME: config,
          FOKER_SESSION: '',
          CLAUDE_CODE_SESSION_ID: '',
          CODEX_THREAD_ID: '',
          FOKER_HOST_SESSION: '',
          ...extra,
        },
        timeout: 60_000,
      },
      (error, stdout, stderr) => {
        let json: Run['json'] = null;
        try {
          json = JSON.parse(stdout) as Run['json'];
        } catch {}
        done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, json, stderr });
      },
    );
  });
}

const sessionOf = (r: Run) => r.json?.['data']?.['session_id'] as string;
const tasks = () => (existsSync(join(root, '.foker/tasks')) ? readdirSync(join(root, '.foker/tasks')) : []);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'foker-sessions-'));
  config = mkdtempSync(join(tmpdir(), 'foker-sessions-cfg-'));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write('package.json', JSON.stringify({ name: 'sessions', private: true }));
  write('.gitignore', '.foker/\n');
  write('src/index.ts', 'export const a = 1;\n');
  // Messages are asserted in English; the default language is Spanish.
  write('foker.config.yaml', 'version: 1\nintegrations:\n  language: en\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  expect((await foker('autofoker', '--tasks', 'Build api, build web', '--scope', 'src/**')).code).toBe(0);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

describe.skipIf(!existsSync(BIN))('session leases across independent processes', () => {
  const pairs: [string, string[], string[]][] = [
    ['Claude and Claude', ['--host', 'claude-code'], ['--host', 'claude-code']],
    ['Codex and Codex', ['--host', 'codex'], ['--host', 'codex']],
    ['Claude and Codex', ['--host', 'claude-code'], ['--host', 'codex']],
    ['two terminals', [], []],
  ];
  for (const [name, a, b] of pairs)
    it(`${name}: two simultaneous resumes, exactly one owns the run`, async () => {
      const results = await Promise.all([foker('autofoker', '--resume', ...a), foker('autofoker', '--resume', ...b)]);
      const owners = results.filter((r) => r.code === 0);
      expect(owners).toHaveLength(1);
      const loser = results.find((r) => r.code !== 0) as Run;
      expect(JSON.stringify(loser.json)).toMatch(/Another session|--takeover/);
      // The loser, without an id, cannot write either; the owner can.
      expect((await foker('autofoker', 'pause', 'U02', ...b)).code).not.toBe(0);
      expect((await foker('autofoker', 'pause', 'U02', '--session', sessionOf(owners[0] as Run))).code).toBe(0);
    });

  it('takeover fences the old owner: its writes fail while the new owner keeps writing', async () => {
    const first = await foker('autofoker', '--resume', '--host', 'claude-code');
    const old = sessionOf(first);
    const second = await foker('autofoker', '--resume', '--host', 'claude-code', '--takeover');
    expect(second.code).toBe(0);
    const owner = sessionOf(second);
    expect(owner).not.toBe(old);
    // Both race to claim the same item; only the owner gets through, and one task exists.
    const race = await Promise.all([
      foker('autofoker', 'claim', 'U01', '--session', old),
      foker('autofoker', 'claim', 'U01', '--session', owner),
    ]);
    expect(race[0]?.code).not.toBe(0);
    expect(JSON.stringify(race[0]?.json)).toMatch(/no longer owns/);
    expect(race[1]?.code).toBe(0);
    expect(tasks().filter((f) => /^tsk_[0-9A-Z]+\.json$/.test(f))).toHaveLength(1);
    expect((await foker('autofoker', 'decide', '--note', 'x', '--session', old)).code).not.toBe(0);
  });

  it('many concurrent writers of one owner serialize without losing updates', async () => {
    const owner = sessionOf(await foker('autofoker', '--resume', '--host', 'codex'));
    const runs = await Promise.all(
      Array.from({ length: 6 }, (_, i) => foker('autofoker', 'checkpoint', '--note', `n${i}`, '--session', owner)),
    );
    // The failed runs themselves, not a boolean: #65 could not be diagnosed from "expected false to be true".
    expect(runs.filter((r) => r.code !== 0)).toEqual([]);
    const files = readdirSync(join(root, '.foker/autofoker/checkpoints'));
    expect(new Set(files.map((f) => f.slice(0, 6))).size).toBe(files.length);
  });
  it('a writing mode is fenced even when combined with a read-only one (--status --tasks)', async () => {
    const owner = sessionOf(await foker('autofoker', '--resume', '--host', 'codex'));
    expect(owner).toBeTruthy();
    const sneaky = await foker('autofoker', '--status', '--tasks', 'Sneak a task');
    expect(sneaky.code).not.toBe(0);
    expect(JSON.stringify(sneaky.json)).toMatch(/Another session/);
  });
  it('a host conversation recovers its own session without --session; another conversation stays fenced', async () => {
    const mine = { CLAUDE_CODE_SESSION_ID: 'conversation-aaaaaaaa' };
    const other = { CLAUDE_CODE_SESSION_ID: 'conversation-bbbbbbbb' };
    const opened = await fokerIn(mine, 'autofoker', '--resume', '--host', 'claude-code');
    expect(opened.code).toBe(0);
    // Same conversation, no id passed: it is the owner (writes and re-resumes keep the same lease).
    expect((await fokerIn(mine, 'autofoker', 'pause', 'U02')).code).toBe(0);
    const again = await fokerIn(mine, 'autofoker', '--resume', '--host', 'claude-code');
    expect(again.code).toBe(0);
    expect(sessionOf(again)).toBe(sessionOf(opened));
    // A different conversation of the same host on the same machine is another writer.
    const denied = await fokerIn(other, 'autofoker', 'unpause', 'U02');
    expect(denied.code).not.toBe(0);
    expect(JSON.stringify(denied.json)).toMatch(/Another session/);
    // After its takeover, the first conversation has lost ownership even without passing an id.
    expect((await fokerIn(other, 'autofoker', '--resume', '--host', 'claude-code', '--takeover')).code).toBe(0);
    const fenced = await fokerIn(mine, 'autofoker', 'unpause', 'U02');
    expect(fenced.code).not.toBe(0);
    // protect without --apply only reads: allowed while another session owns the run; --apply is fenced.
    expect((await fokerIn(mine, 'autofoker', 'protect')).code).toBe(0);
    expect((await fokerIn(mine, 'autofoker', 'protect', '--apply')).code).not.toBe(0);
    // A stray positional is reported as an unknown action, not as another session owning the run.
    const stray = await fokerIn(mine, 'autofoker', '--resume', '--host', 'codex', '--takeover', '.');
    expect(stray.code).not.toBe(0);
    expect(JSON.stringify(stray.json)).toMatch(/Unknown action: \./);
    // A host started from another host's shell inherits its id and is ambiguous: not recognised as owner.
    const nested = await fokerIn({ ...other, CODEX_THREAD_ID: 'thread-cccccccc' }, 'autofoker', 'unpause', 'U02');
    expect(nested.code).not.toBe(0);
    // The session lease stores only a hash of the conversation id.
    expect(readFileSync(join(root, '.foker/autofoker/session.json'), 'utf8')).not.toMatch(/conversation-/);
  });
});

describe('Token Budget adaptive checkpoint effect', () => {
  it('is APPLIED only when the claim command really wrote the checkpoint', async () => {
    const { BudgetLedger, readActivity } = await import('@foker/autofoker');
    const person = { human: true, actor: 'person' };
    const ledger = new BudgetLedger(root);
    await ledger.configure({ mode: 'adaptive' }, person);
    await ledger.setLimit('project', { tokens: 100000 }, person);
    await ledger.record({ event_id: 'seed', agent: 'foker-dev', usage: { input: 95000, output: 0 } });
    const next = await foker('autofoker', 'next');
    const id = next.json?.['data']?.['ready']?.[0]?.['id'] as string;
    expect(id).toBeTruthy();
    const claim = await foker('autofoker', 'claim', id);
    const plan = claim.json?.['data']?.['decision']?.['adaptive'];
    expect(plan?.checkpoint_requested).toBe(true);
    const checkpoint = plan?.effects.find((e: { effect: string }) => e.effect === 'checkpoint');
    expect(checkpoint.status).toBe('APPLIED');
    expect(checkpoint.evidence).toMatchObject({ before: 0, after: 1, unit: 'checkpoints' });
    expect(checkpoint.evidence.ref).toMatch(/^ckp/);
    const events = (await readActivity(root)).filter((e) => e.kind === 'adaptive_applied');
    expect(events.map((e) => e.effect).sort()).toEqual(['checkpoint', 'defer_claim']);
  }, 120_000);
});
