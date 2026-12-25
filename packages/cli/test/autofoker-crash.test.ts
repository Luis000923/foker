/**
 * Abrupt-termination tests for Autofoker persistence: real child processes of the built CLI are killed with SIGKILL
 * at a fixed, deterministic list of delays while they write, then a fresh process must recover.
 *
 * Scope: SIGKILL (the process dies mid-operation, the kernel keeps every completed write). Power loss, where
 * unflushed page cache is lost, cannot be simulated here and is NOT covered by these tests.
 */
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PATHS, readCheckpoints, readDecisions } from '@foker/autofoker';
import { validate } from '@foker/schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BIN = resolve(__dirname, '../dist/bin.js');
// Deterministic kill delays (ms): startup, module loading and the write phase of a ~0.4 s CLI run.
const DELAYS = [0, 60, 120, 180, 260, 380];
const USER_FILE = 'src/user.ts';
const USER_TEXT = 'export const mine = "do not touch";\n';

interface Run {
  code: number;
  // biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
  json: Record<string, any> | null;
}

let root: string;
let config: string;

const env = () => ({ ...process.env, XDG_CONFIG_HOME: config, FOKER_SESSION: '' });

function foker(...argv: string[]): Promise<Run> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [BIN, ...argv, '--json', '--cwd', root],
      { env: env(), timeout: 60_000 },
      (error, stdout) => {
        let json: Run['json'] = null;
        try {
          json = JSON.parse(stdout) as Run['json'];
        } catch {}
        done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, json });
      },
    );
  });
}

/** Starts the CLI and SIGKILLs it after `delay` ms (or lets it finish if it is faster). Resolves when it is gone. */
function killedAfter(delay: number, ...argv: string[]): Promise<void> {
  return new Promise((done) => {
    const child: ChildProcess = spawn(process.execPath, [BIN, ...argv, '--json', '--cwd', root], {
      env: env(),
      stdio: 'ignore',
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), delay);
    child.on('exit', () => {
      clearTimeout(timer);
      done();
    });
  });
}

const sessionOf = (r: Run) => r.json?.['data']?.['session_id'] as string;
const abs = (p: string) => join(root, p);
const taskFiles = () =>
  existsSync(abs('.foker/tasks'))
    ? readdirSync(abs('.foker/tasks')).filter((f) => /^tsk_[0-9A-Z]+\.json$/.test(f))
    : [];

interface Item {
  id: string;
  title: string;
  status: string;
  task_id: string | null;
}

/** Invariants that must hold after ANY kill, before any recovery runs. */
async function assertConsistent(label: string) {
  const state = JSON.parse(readFileSync(abs(PATHS.state), 'utf8'));
  const checked = validate('autofoker-state', state);
  expect(checked.ok, `${label}: state.json invalid ${JSON.stringify(checked)}`).toBe(true);
  const items = state.items as Item[];

  // No partial checkpoint is ever accepted; a leftover temp file is ignored (it is not *.json).
  const cp = await readCheckpoints(root);
  expect(cp.corrupt, `${label}: corrupt checkpoints`).toEqual([]);

  // decisions.jsonl: every line parses except possibly a truncated last one, which readDecisions tolerates.
  if (existsSync(abs(PATHS.decisions))) {
    const lines = readFileSync(abs(PATHS.decisions), 'utf8').split('\n').filter(Boolean);
    lines.slice(0, -1).forEach((l, i) => {
      expect(() => JSON.parse(l), `${label}: decisions line ${i}`).not.toThrow();
    });
    const ids = (await readDecisions(root)).map((d) => d.id);
    expect(new Set(ids).size, `${label}: duplicate decision ids`).toBe(ids.length);
  }

  // Ledger: a task id belongs to one item and its task file exists; no two tasks for one item.
  const withTask = items.filter((i) => i.task_id);
  expect(new Set(withTask.map((i) => i.task_id)).size, `${label}: shared task_id`).toBe(withTask.length);
  const files = taskFiles();
  for (const i of withTask) expect(files, `${label}: ${i.id} task missing`).toContain(`${i.task_id}.json`);
  for (const i of items) {
    const per = files.filter((f) => readFileSync(abs(`.foker/tasks/${f}`), 'utf8').includes(`"${i.title}"`));
    expect(per.length, `${label}: duplicate tasks for ${i.id}`).toBeLessThanOrEqual(1);
  }

  expect(readFileSync(abs(USER_FILE), 'utf8'), `${label}: user file`).toBe(USER_TEXT);
}

const statuses = () =>
  Object.fromEntries((JSON.parse(readFileSync(abs(PATHS.state), 'utf8')).items as Item[]).map((i) => [i.id, i.status]));

/** Recovery: reads, then a fresh takeover resume; returns the new owner's session id. */
async function recover(reads = false): Promise<string> {
  if (reads) for (const read of [['checkpoints'], ['continuity'], ['next']]) await foker('autofoker', ...read);
  const r = await foker('autofoker', '--resume', '--host', 'claude-code', '--takeover');
  expect(r.code, `recovery failed: ${JSON.stringify(r.json)}`).toBe(0);
  return sessionOf(r);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'foker-crash-'));
  config = mkdtempSync(join(tmpdir(), 'foker-crash-cfg-'));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(abs(path)), { recursive: true });
    writeFileSync(abs(path), text);
  };
  write('package.json', JSON.stringify({ name: 'crash', private: true }));
  write('.gitignore', '.foker/\n');
  write('src/index.ts', 'export const a = 1;\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  expect((await foker('autofoker', '--tasks', 'Build api, build web, write docs', '--scope', 'src/**')).code).toBe(0);
  // The user file is written after the setup commit and never tracked by Foker.
  write(USER_FILE, USER_TEXT);
  expect((await foker('autofoker', 'checkpoint', '--note', 'baseline')).code).toBe(0);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

describe.skipIf(!existsSync(BIN))('SIGKILL during Autofoker writes, then recovery', () => {
  type Op = (owner: string, i: number) => string[];
  const ops: Record<string, Op> = {
    'checkpoint creation': (o, i) => ['autofoker', 'checkpoint', '--note', `k${i}`, '--session', o],
    'decision writes': (o, i) => ['autofoker', 'decide', `decision number ${i}`, '--session', o],
    'state updates (pause/cancel item)': (o, i) => ['autofoker', i % 2 ? 'cancel' : 'pause', 'U02', '--session', o],
    'ledger reconciliation (claim then reconcile)': (o, i) =>
      i % 2 ? ['autofoker', 'reconcile', '--session', o] : ['autofoker', 'claim', 'U01', '--session', o],
    'run pause': (o, i) => ['autofoker', 'pause', '--note', `p${i}`, '--session', o],
  };

  for (const [name, op] of Object.entries(ops))
    it(`survives SIGKILL during ${name}`, async () => {
      let i = 0;
      for (const delay of DELAYS) {
        // Each round starts from a fresh owner (a takeover), exactly like a new agent session would.
        const owner = await recover();
        await killedAfter(delay, ...op(owner, i++));
        await assertConsistent(`${name} @${delay}ms`);
      }
      // Recovery works (stale lock files must not block it) and is idempotent.
      await recover(true);
      await assertConsistent(`${name} after recovery`);
      const first = statuses();
      const owner = await recover();
      expect(statuses()).toEqual(first);
      await assertConsistent(`${name} after second recovery`);
      expect((await foker('autofoker', 'checkpoint', '--note', 'after', '--session', owner)).code).toBe(0);
      expect((await readCheckpoints(root)).valid.length).toBeGreaterThan(0);
    }, 60_000);

  it('survives SIGKILL during a provider switch (--resume --host codex --takeover)', async () => {
    for (const delay of DELAYS) {
      await recover();
      await killedAfter(delay, 'autofoker', '--resume', '--host', 'codex', '--takeover');
      await assertConsistent(`switch @${delay}ms`);
    }
    await recover();
    const first = statuses();
    await recover();
    expect(statuses()).toEqual(first);
    await assertConsistent('switch after recovery');
  }, 60_000);

  it('survives SIGKILL during resume and during an ownership transfer while another session holds the lease', async () => {
    for (const delay of DELAYS) {
      const holder = await recover();
      // A plain resume is refused while the holder's lease is live; killing it must not disturb the lease.
      await killedAfter(delay, 'autofoker', '--resume', '--host', 'claude-code');
      await assertConsistent(`resume @${delay}ms`);
      await killedAfter(delay, 'autofoker', '--resume', '--host', 'codex', '--takeover');
      await assertConsistent(`transfer @${delay}ms`);
      // Exactly one writer afterwards: the holder is either still the owner or fenced out, never both writing.
      await foker('autofoker', 'checkpoint', '--note', 'h', '--session', holder);
      const taker = await foker('autofoker', '--resume', '--host', 'claude-code', '--takeover');
      expect(taker.code).toBe(0);
      const stale = await foker('autofoker', 'checkpoint', '--note', 's', '--session', holder);
      expect(stale.code, 'a fenced-out session must not write').not.toBe(0);
      expect((await foker('autofoker', 'checkpoint', '--note', 'n', '--session', sessionOf(taker))).code).toBe(0);
    }
    await assertConsistent('transfer after recovery');
  }, 80_000);

  it('a killed claim never leaves two Foker tasks for one item after the retry', async () => {
    for (const delay of DELAYS) {
      const owner = await recover();
      await killedAfter(delay, 'autofoker', 'claim', 'U01', '--session', owner);
      // Retry by a new owner; U01 may be already claimed (fine) or free (claimed now).
      const next = await recover();
      await foker('autofoker', 'claim', 'U01', '--session', next);
      await assertConsistent(`claim retry @${delay}ms`);
    }
  }, 60_000);
});

describe.skipIf(!existsSync(BIN))('SIGKILL of a long-lived writer in the middle of its writes', () => {
  // The CLI kills above mostly land while node starts. Here one process loops over checkpoint, decision and
  // state writes for its whole life, so every kill lands while it is writing.
  // A file:// URL: on Windows an absolute path is not a valid ESM specifier.
  const LIB = pathToFileURL(resolve(__dirname, '../../autofoker/dist/index.js')).href;
  const LOOP = `
    const a = await import(process.argv[1]);
    // The seam of the module, not exported by the package: this writer stands for a person at a terminal.
    const { caller } = await import(new URL('resume.js', process.argv[1]).href);
    caller.observe = async () => ({ kind: 'terminal' });
    const yes = { confirm: async () => true };
    const root = process.argv[2];
    for (let i = 0; ; i++) {
      await a.writeCheckpoint(root, 'manual', { host: 'claude-code', note: 'loop ' + i });
      await a.recordDecision(root, { text: 'decision ' + i });
      await (i % 2 ? a.unpauseItem(root, 'U02', yes) : a.pauseItem(root, 'U02'));
    }`;

  it('state, checkpoints, decisions and ledger stay consistent; recovery is idempotent', async () => {
    let writes = 0;
    for (const delay of [700, 950, 1200, 1500, 1900, 700, 950, 1200]) {
      const before = (await readCheckpoints(root)).valid.length + (await readDecisions(root)).length;
      const child = spawn(process.execPath, ['--input-type=module', '-e', LOOP, LIB, root], {
        env: env(),
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr?.on('data', (d) => {
        stderr += d;
      });
      // Listen before the kill: a writer that stopped on its own must fail the test, not hang it.
      const exited = new Promise<string | null>((r) => child.once('exit', (_code, signal) => r(signal)));
      await new Promise((r) => setTimeout(r, delay));
      child.kill('SIGKILL');
      expect(await exited, `writer stopped by itself: ${stderr.slice(0, 300)}`).toBe('SIGKILL');
      await assertConsistent(`long-lived writer @${delay}ms`);
      writes += (await readCheckpoints(root)).valid.length + (await readDecisions(root)).length - before;
    }
    // The writer was really writing when killed (retention caps checkpoints, decisions keep growing).
    expect(writes).toBeGreaterThan(5);
    await recover(true);
    const first = statuses();
    await recover();
    expect(statuses()).toEqual(first);
    await assertConsistent('long-lived writer after recovery');
  });
});
