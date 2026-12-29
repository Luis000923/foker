/** The experimental observer, through the process that the host starts and the real engine. No model and no network. */
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { approveLegacyTrust, submitTask, TaskStore } from '@foker/engine';
import { sessionKey } from '@foker/engine/observe';
import { afterEach, describe, expect, it } from 'vitest';

const HOOK = resolve(import.meta.dirname, '../dist/observe/claude-code.js');
const dirs: string[] = [];
const children: ChildProcess[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

interface Closing {
  task: string | null;
  state: string;
  verified: boolean;
  files: Record<string, { origin: string; in_evidence: boolean }>;
  incidents: string[];
  waiting: string[];
}

async function project({
  observer = true,
  trust = true,
  check = "if (require('fs').existsSync('src/bad.js')) { console.log('BROKEN bad.js'); process.exit(1); }",
} = {}) {
  const root = temp('observer-');
  const home = temp('home-');
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      encoding: 'utf8',
    });
  put(
    'foker.config.yaml',
    `version: 1\n${observer ? 'experimental: { observer: true }\n' : ''}validation: { profiles: { default: { checks: [t] } }, checks: { t: { run: [node, check.cjs] } } }\n`,
  );
  put('.gitignore', '.foker/\n');
  put('check.cjs', `${check}\n`);
  put('src/a.js', '1\n');
  put('src/b.js', '1\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, 'c'),
    XDG_DATA_HOME: join(home, 'd'),
    APPDATA: join(home, 'a'),
    LOCALAPPDATA: join(home, 'l'),
    CLAUDE_PROJECT_DIR: root,
  };
  if (trust) {
    const base = process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME;
    await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
  }
  const input = (session: string, extra: object) => JSON.stringify({ session_id: session, cwd: root, ...extra });
  const hook = (moment: string, extra: object = {}, session = 's1') => {
    const run = spawnSync(process.execPath, [HOOK, moment], {
      cwd: root,
      env,
      input: input(session, extra),
      encoding: 'utf8',
    });
    expect(run.status, run.stderr).toBe(0);
    return run.stdout ? JSON.parse(run.stdout) : null;
  };
  const start = (moment: string, extra: object = {}, session = 's1') => {
    const child = spawn(process.execPath, [HOOK, moment], { cwd: root, env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.on('error', () => {});
    child.stdin.end(input(session, extra));
    children.push(child);
    return { child, done: new Promise<void>((done) => child.on('close', () => done())) };
  };
  let n = 0;
  const call = (tool_name: string, tool_input: object, act: () => void, session = 's1', failed = false) => {
    const e = { tool_name, tool_input, tool_use_id: `toolu_${++n}` };
    hook('before', e, session);
    act();
    hook('after', { ...e, hook_event_name: failed ? 'PostToolUseFailure' : 'PostToolUse' }, session);
    return e;
  };
  const edit = (path: string, text: string, session = 's1') =>
    call('Edit', { file_path: join(root, path) }, () => put(path, text), session);
  const command = (act: () => void, session = 's1') => call('Bash', { command: 'x' }, act, session);
  const lines = <T>(path: string): T[] =>
    existsSync(join(root, path))
      ? readFileSync(join(root, path), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as T)
      : [];
  return {
    root,
    put,
    git,
    hook,
    start,
    call,
    edit,
    command,
    ledger: () => lines<Closing>('.foker/observe/ledger.jsonl'),
    errors: () => lines<{ message: string }>('.foker/observe/errors.jsonl'),
    tasks: async () => (await new TaskStore(root).list()).map((t) => t.state).sort(),
    journal: (session = 's1') => join(root, '.foker/observe', sessionKey(session), 'journal.jsonl'),
    open: (session = 's1') => join(root, '.foker/observe', sessionKey(session), 'open.json'),
    /** The process of the host has ended. */
    dead: (session: string) => {
      const gone = spawnSync(process.execPath, ['-e', '']).pid;
      writeFileSync(join(root, '.foker/observe', sessionKey(session), 'owner.json'), JSON.stringify({ pid: gone }));
    },
    submit: async () => {
      const [task] = (await new TaskStore(root).list()).filter((t) => t.state === 'RUNNING');
      const base = process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME;
      return submitTask(root, task?.task_id as string, { trustBaseDir: base });
    },
    begin: (session = 's1') => {
      hook('session', { source: 'startup' }, session);
      hook('prompt', {}, session);
    },
  };
}
const origins = (c: Closing | undefined) =>
  Object.fromEntries(Object.entries(c?.files ?? {}).map(([p, f]) => [p, f.origin]));

describe('the normal case', () => {
  it('registers, checks and closes the work without a word to the model or the person', async () => {
    const p = await project();
    p.put('mine.txt', 'x\n');
    p.begin();
    p.edit('src/a.js', '2\n');
    p.command(() => p.put('src/b.js', '2\n'));
    expect(p.hook('stop')).toBeNull();
    const [closing, ...more] = p.ledger();
    expect(more).toEqual([]);
    expect(closing).toMatchObject({ state: 'COMPLETED', verified: true, incidents: [] });
    expect(origins(closing)).toMatchObject({ 'src/a.js': 'agent', 'src/b.js': 'uncertain' });
    expect(closing?.files['src/a.js']?.in_evidence).toBe(true);
    expect(await p.tasks()).toEqual(['COMPLETED']);
    expect(p.errors()).toEqual([]);
  });

  it('a turn that only reads leaves no open task and no record', async () => {
    const p = await project();
    p.begin();
    p.command(() => {});
    p.hook('stop');
    expect(await p.tasks()).toEqual(['CANCELLED']);
    expect(p.ledger()).toEqual([]);
    p.hook('prompt');
    p.edit('src/a.js', '2\n');
    p.hook('stop');
    expect(await p.tasks()).toEqual(['CANCELLED', 'COMPLETED']);
  });

  it('is off by default: the hooks write no task and no closing', async () => {
    const p = await project({ observer: false });
    p.begin();
    p.edit('src/a.js', '2\n');
    expect(p.hook('stop')).toBeNull();
    expect(await p.tasks()).toEqual([]);
    expect(p.ledger()).toEqual([]);
  });

  it('a check that fails is said once for each content, and the correction closes the same task', async () => {
    const p = await project();
    p.begin();
    p.edit('src/bad.js', '2\n');
    const answer = p.hook('stop');
    expect(answer.decision).toBe('block');
    expect(answer.reason).toContain('BROKEN bad.js');
    // The model is not told again. The person is told that the task is open.
    const second = p.hook('stop', { stop_hook_active: true });
    expect(second.decision).toBeUndefined();
    expect(second.systemMessage).toContain('is still open');
    expect(await p.tasks()).toEqual(['RUNNING']);
    expect(p.ledger()).toEqual([]);
    p.command(() => rmSync(join(p.root, 'src/bad.js')));
    p.edit('src/a.js', '2\n');
    expect(p.hook('stop')).toBeNull();
    expect(await p.tasks()).toEqual(['COMPLETED']);
  });
});

describe('who changed a file', () => {
  it('a change with no tool running is not of the agent, and a mixed one is uncertain', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    p.put('src/b.js', 'person\n');
    p.command(() => {});
    p.put('src/a.js', 'person\n');
    p.hook('stop');
    expect(origins(p.ledger()[0])).toMatchObject({ 'src/a.js': 'uncertain', 'src/b.js': 'outside' });
  });

  it('a person who writes a clean file just before the agent edits it is not forgotten', async () => {
    const p = await project();
    p.begin();
    p.put('src/a.js', 'person\n');
    p.edit('src/a.js', 'both\n');
    p.hook('stop');
    expect(origins(p.ledger()[0])['src/a.js']).toBe('uncertain');
  });

  it('a command that stays in the background makes later changes uncertain', async () => {
    const p = await project();
    p.begin();
    p.call('Bash', { command: 'x', run_in_background: true }, () => {});
    p.put('src/a.js', '2\n');
    p.hook('stop');
    expect(origins(p.ledger()[0])['src/a.js']).toBe('uncertain');
  });

  it('an edit that failed and one outside the project claim nothing', async () => {
    const p = await project();
    p.begin();
    p.call('Edit', { file_path: join(p.root, 'src/a.js') }, () => p.put('src/a.js', '2\n'), 's1', true);
    p.call('Write', { file_path: join(tmpdir(), 'other.txt') }, () => {});
    p.hook('stop');
    expect(origins(p.ledger()[0])).toEqual({ 'src/a.js': 'uncertain' });
  });
});

describe('events that do not arrive as they should', () => {
  it('repeated: one task and one closing', async () => {
    const p = await project();
    p.begin();
    p.begin();
    const e = p.edit('src/a.js', '2\n');
    p.hook('before', e);
    p.hook('after', { ...e, hook_event_name: 'PostToolUse' });
    p.hook('stop');
    p.hook('stop');
    expect(p.ledger()).toHaveLength(1);
    expect(origins(p.ledger()[0])).toEqual({ 'src/a.js': 'agent' });
    expect(await p.tasks()).toEqual(['COMPLETED']);
  });

  it('in another order, or without one of the two ends: the same files are checked, and nobody is accused', async () => {
    const p = await project();
    p.begin();
    p.command(() => {});
    const e = { tool_name: 'Edit', tool_input: { file_path: join(p.root, 'src/a.js') }, tool_use_id: 'late' };
    p.put('src/a.js', '2\n');
    p.hook('after', e);
    p.hook('before', e);
    p.hook('before', { ...e, tool_use_id: 'never ends', tool_input: { file_path: join(p.root, 'src/b.js') } });
    p.put('src/b.js', '2\n');
    p.hook('stop');
    const [closing] = p.ledger();
    expect(closing).toMatchObject({ state: 'COMPLETED', incidents: ['after_without_before', 'call_without_end'] });
    expect(closing?.files['src/a.js']).toMatchObject({ origin: 'uncertain', in_evidence: true });
    expect(closing?.files['src/b.js']?.in_evidence).toBe(true);
    expect(closing?.files['src/b.js']?.origin).not.toBe('agent');
  });

  it('nothing before the end: the work is said to be unregistered, never verified', async () => {
    const p = await project();
    p.begin();
    p.put('src/a.js', '2\n');
    p.hook('stop');
    expect(p.ledger()).toMatchObject([{ task: null, state: 'NOT_REGISTERED', verified: false }]);
  });

  it('a line that was cut spoils itself only', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    writeFileSync(p.journal(), `${readFileSync(p.journal(), 'utf8')}\n{"at":"2026-`);
    p.edit('src/b.js', '2\n');
    p.hook('stop');
    expect(p.ledger()[0]).toMatchObject({ state: 'COMPLETED', incidents: ['unreadable_line'] });
    expect(origins(p.ledger()[0])).toEqual({ 'src/a.js': 'agent', 'src/b.js': 'agent' });
  });

  it('what is only in the evidence is said, and the author is not known', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    // The journal lost what it knew about this file, and the memory of the last look says that nothing is new.
    p.hook('prompt');
    const lines = readFileSync(p.journal(), 'utf8')
      .split('\n')
      .filter((l) => !l.includes('src/a.js'));
    writeFileSync(p.journal(), lines.join('\n'));
    p.hook('stop');
    expect(p.ledger()[0]).toMatchObject({ state: 'COMPLETED' });
    expect(origins(p.ledger()[0])).toEqual({ 'src/a.js': 'uncertain' });
  });

  it('an input that is not of a hook is ignored', async () => {
    const p = await project();
    expect(p.hook('stop', { session_id: 7 })).toBeNull();
    const run = spawnSync(process.execPath, [HOOK, 'stop'], { cwd: p.root, input: 'not json', encoding: 'utf8' });
    expect([run.status, run.stdout]).toEqual([0, '']);
    expect(existsSync(join(p.root, '.foker/observe'))).toBe(false);
  });

  it('twelve hooks at once lose nothing and open one task', async () => {
    const p = await project();
    p.begin();
    const calls = Array.from({ length: 6 }, (_, i) => ({
      tool_name: 'Write',
      tool_use_id: `p${i}`,
      tool_input: { file_path: join(p.root, `src/n${i}.js`) },
    }));
    await Promise.all(calls.map((e) => p.start('before', e).done));
    for (let i = 0; i < 6; i++) p.put(`src/n${i}.js`, 'x\n');
    await Promise.all(calls.map((e) => p.start('after', e).done));
    p.hook('stop');
    expect(await p.tasks()).toEqual(['COMPLETED']);
    expect(origins(p.ledger()[0])).toEqual(Object.fromEntries(calls.map((_, i) => [`src/n${i}.js`, 'agent'])));
  });
});

describe('interruptions', () => {
  /** Kills the hook when `when` is true, or lets it end. */
  async function cut(run: { child: ChildProcess; done: Promise<void> }, when: () => boolean) {
    while (run.child.exitCode === null && run.child.signalCode === null && !when())
      await new Promise((r) => setTimeout(r, 2));
    run.child.kill('SIGKILL');
    await run.done;
  }

  it.each([
    ['at once', () => true],
    ['with its lock', (p) => existsSync(join(dirname(p.journal()), 'lock'))],
    [
      'after the task was made',
      (p) =>
        existsSync(join(p.root, '.foker/tasks')) &&
        readdirSync(join(p.root, '.foker/tasks')).some((f) => /^tsk_\w+\.json$/.test(f)),
    ],
  ] as [string, (p: Awaited<ReturnType<typeof project>>) => boolean][])(
    'a hook that is killed while it opens the task: %s',
    async (_name, when) => {
      const p = await project();
      p.begin();
      const e = { tool_name: 'Edit', tool_input: { file_path: join(p.root, 'src/a.js') }, tool_use_id: 'k' };
      await cut(p.start('before', e), () => when(p));
      p.edit('src/b.js', '2\n');
      p.hook('stop');
      expect(p.ledger()).toHaveLength(1);
      expect(p.ledger()[0]).toMatchObject({ state: 'COMPLETED', verified: true });
      expect(await p.tasks()).toEqual(['COMPLETED']);
    },
  );

  it('a hook that is killed after it made the task, and no other tool: the end of the turn finds that task', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    // What the killed process did not write.
    writeFileSync(p.journal(), readFileSync(p.journal(), 'utf8').replace(/\n\{[^\n]*"do":"begin"[^\n]*\n/, '\n'));
    rmSync(p.open());
    p.hook('stop');
    expect(p.ledger()).toMatchObject([{ state: 'COMPLETED', verified: true }]);
    expect(await p.tasks()).toEqual(['COMPLETED']);
  });

  it.each([
    ['at once', () => true],
    ['while the checks run', (p) => existsSync(join(p.root, '.foker/checking'))],
    [
      'after the evidence',
      (p) =>
        existsSync(join(p.root, '.foker/runs')) &&
        (readdirSync(join(p.root, '.foker/runs'), { recursive: true }) as string[]).some((f) =>
          f.endsWith('seal.json'),
        ),
    ],
  ] as [string, (p: Awaited<ReturnType<typeof project>>) => boolean][])(
    'a hook that is killed while it closes the task: %s',
    async (_name, when) => {
      const p = await project({
        check: "require('fs').writeFileSync('.foker/checking', ''); setTimeout(() => {}, 300);",
      });
      p.begin();
      p.edit('src/a.js', '2\n');
      await cut(p.start('stop'), () => when(p));
      p.hook('stop');
      const done = p.ledger().filter((c) => c.verified);
      expect(done.length).toBeGreaterThan(0);
      expect(new Set(done.map((c) => c.task)).size).toBe(1);
      expect(await p.tasks()).toEqual(['COMPLETED']);
    },
  );

  it('a session that was cut comes back: it is told once, and the same task goes on', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    p.put('src/b.js', 'person\n');
    const told = p.hook('session', { source: 'resume' });
    expect(told.hookSpecificOutput.additionalContext).toContain('"src/a.js" (agent)');
    p.edit('src/c.js', '2\n');
    p.hook('stop');
    expect(await p.tasks()).toEqual(['COMPLETED']);
    expect(origins(p.ledger()[0])).toEqual({ 'src/a.js': 'agent', 'src/b.js': 'outside', 'src/c.js': 'agent' });
    expect(p.hook('session', { source: 'resume' })).toBeNull();
  });

  it('a compaction is not a cut', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    expect(p.hook('session', { source: 'compact' })).toBeNull();
  });

  it('another session goes on with the work of one that ended, and only one does', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    // The process of the host is the parent of the hook. Here, one that has ended.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(dirname(p.open()), 'owner.json'), JSON.stringify({ pid: gone }));
    await Promise.all(['s2', 's3'].map((s) => p.start('session', { source: 'startup' }, s).done));
    const heirs = ['s2', 's3'].filter((s) => existsSync(p.open(s)));
    expect(heirs).toHaveLength(1);
    const heir = heirs[0] as string;
    p.edit('src/b.js', '2\n', heir);
    p.hook('stop', {}, heir);
    expect(origins(p.ledger()[0])).toEqual({ 'src/a.js': 'agent', 'src/b.js': 'agent' });
    // The first one comes back after all: that work is not its own any more.
    p.hook('stop');
    expect(p.ledger()).toHaveLength(1);
    p.edit('src/a.js', '3\n');
    p.hook('stop');
    expect(p.ledger()).toHaveLength(2);
    expect(await p.tasks()).toEqual(['COMPLETED', 'COMPLETED']);
  });
});

describe('sessions at the same time', () => {
  it('each one has its task, and a file that the other one names is not its own', async () => {
    const p = await project();
    p.begin('s1');
    p.begin('s2');
    p.edit('src/a.js', '2\n', 's1');
    p.edit('src/b.js', '2\n', 's2');
    p.hook('stop', {}, 's1');
    p.hook('stop', {}, 's2');
    const [one, two] = p.ledger();
    expect(origins(one)).toEqual({ 'src/a.js': 'agent', 'src/b.js': 'other_session' });
    expect(two?.files['src/b.js']?.origin).toBe('agent');
    expect(one?.task).not.toBe(two?.task);
    expect(await p.tasks()).toEqual(['COMPLETED', 'COMPLETED']);
  });

  it('sessions that end together wait for each other', async () => {
    const p = await project({ check: 'setTimeout(() => {}, 400);' });
    const sessions = ['s1', 's2', 's3'];
    for (const s of sessions) {
      p.begin(s);
      p.edit(`src/${s}.js`, 'x\n', s);
    }
    await Promise.all(sessions.map((s) => p.start('stop', {}, s).done));
    expect(await p.tasks()).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
    expect(p.ledger().map((c) => c.verified)).toEqual([true, true, true]);
  });

  it('a live session keeps its work when another one starts', async () => {
    const p = await project();
    p.begin('s1');
    p.edit('src/a.js', '2\n', 's1');
    expect(p.hook('session', { source: 'startup' }, 's2')).toBeNull();
    p.hook('stop', {}, 's1');
    expect(p.ledger()).toHaveLength(1);
  });
});

describe('it gives no permission', () => {
  it('without the trust of a person no check runs and nothing is verified', async () => {
    const p = await project({ trust: false });
    p.begin();
    p.edit('src/a.js', '2\n');
    const answer = p.hook('stop');
    expect(answer.systemMessage).toContain('BLOCKED');
    expect(p.ledger()).toMatchObject([{ state: 'BLOCKED', verified: false }]);
  });

  it('a protected file stops the task, the pause is kept, and later work does not end it', async () => {
    const p = await project();
    p.begin();
    p.command(() => p.put('foker.config.yaml', `${readFileSync(join(p.root, 'foker.config.yaml'), 'utf8')}# x\n`));
    p.hook('stop');
    const [first] = p.ledger();
    expect(first?.verified).toBe(false);
    const before = await p.tasks();
    expect(before).not.toContain('COMPLETED');
    p.hook('prompt');
    p.edit('src/a.js', '2\n');
    p.hook('stop');
    expect(p.ledger().every((c) => !c.verified)).toBe(true);
    const task = await new TaskStore(p.root).get(first?.task as string);
    expect(task.state).toBe(first?.state);
  });

  it('no hook ever answers about a permission', async () => {
    const p = await project();
    p.hook('session', { source: 'startup' });
    for (const tool of ['Bash', 'Edit', 'mcp__x__y'])
      expect(
        p.hook('before', { tool_name: tool, tool_use_id: tool, tool_input: { file_path: join(p.root, '.env') } }),
      ).toBeNull();
    expect(readFileSync(HOOK, 'utf8')).not.toContain('permissionDecision');
  });
});

describe('what is said is about what is there', () => {
  it('a change after the task was submitted by hand is not verified', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    expect((await p.submit()).state).toBe('COMPLETED');
    p.edit('src/bad.js', '2\n');
    expect(p.hook('stop').systemMessage).toContain('was not checked');
    expect(p.ledger()).toMatchObject([{ verified: false, incidents: ['changed_after_evidence'] }]);
    expect(p.ledger()[0]?.files['src/bad.js']?.in_evidence).toBe(false);
  });

  it('submitted by hand and nothing after: verified', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    await p.submit();
    expect(p.hook('stop')).toBeNull();
    expect(p.ledger()).toMatchObject([{ state: 'COMPLETED', verified: true }]);
  });

  it('a correction that arrives while the checks run is checked at the next stop', async () => {
    const p = await project({
      check:
        "const bad = require('fs').existsSync('src/bad.js'); require('fs').writeFileSync('.foker/checking', ''); setTimeout(() => process.exit(bad ? 1 : 0), 900);",
    });
    p.begin();
    p.edit('src/bad.js', '2\n');
    const e = { tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: 'slow' };
    p.hook('before', e);
    const stop = p.start('stop');
    while (!existsSync(join(p.root, '.foker/checking'))) await new Promise((r) => setTimeout(r, 5));
    rmSync(join(p.root, 'src/bad.js'));
    p.put('src/good.js', '1\n');
    p.hook('after', e);
    await stop.done;
    p.hook('stop');
    expect(await p.tasks()).toEqual(['COMPLETED']);
    expect(p.ledger()).toMatchObject([{ verified: true }]);
  });

  it('a failure that a command mends outside of Git is checked once more', async () => {
    const p = await project({ check: "process.exit(require('fs').existsSync('.foker/installed') ? 0 : 1);" });
    p.begin();
    p.edit('src/a.js', '2\n');
    expect(p.hook('stop').decision).toBe('block');
    p.command(() => p.put('.foker/installed', ''));
    expect(p.hook('stop')).toBeNull();
    expect(p.ledger()).toMatchObject([{ verified: true }]);
  });

  it('commands that mend nothing do not spend the attempts or tell the model again', async () => {
    const p = await project();
    p.begin();
    p.edit('src/bad.js', '2\n');
    expect(p.hook('stop').decision).toBe('block');
    for (let i = 0; i < 4; i++) {
      p.command(() => {});
      expect(p.hook('stop').decision).toBeUndefined();
    }
    expect(await p.tasks()).toEqual(['RUNNING']);
  });

  it('work that was undone, or that Git ignores, is closed and not forgotten', async () => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    p.git('checkout', '-q', 'src/a.js');
    p.hook('stop');
    expect(p.ledger()).toMatchObject([{ state: 'CANCELLED', verified: false }]);
    expect(Object.keys(p.ledger()[0]?.files ?? {})).toEqual(['src/a.js']);
  });

  it.each([
    ['a file with secrets', (p) => p.put('.env', 'A=1\n')],
    ['the index only', (p) => (p.put('src/b.js', 'hid\n'), p.git('add', 'src/b.js'), p.put('src/b.js', '1\n'))],
  ] as [string, (p: Awaited<ReturnType<typeof project>>) => void][])(
    'a change of %s after the task ended is not verified',
    async (_name, change) => {
      const p = await project();
      p.begin();
      p.edit('src/a.js', '2\n');
      await p.submit();
      change(p);
      p.hook('stop');
      expect(p.ledger()).toMatchObject([{ verified: false, incidents: ['changed_after_evidence'] }]);
    },
  );

  it('a check that writes a file and fails does not keep the turn going', async () => {
    const p = await project({
      check: "require('fs').writeFileSync('report.txt', String(Date.now())); process.exit(1);",
    });
    p.begin();
    p.edit('src/a.js', '2\n');
    expect(p.hook('stop').decision).toBe('block');
    for (let i = 0; i < 3; i++) {
      const again = p.hook('stop', { stop_hook_active: true });
      expect(again.decision).toBeUndefined();
      expect(again.systemMessage).toContain('Foker');
    }
  });

  it('a pause is named by every later closing, also when what it holds was committed', async () => {
    const p = await project();
    p.begin();
    p.edit('AGENTS.md', 'x\n');
    p.git('add', '-A');
    p.git('commit', '-qm', 'agents');
    p.hook('stop');
    const [first] = p.ledger();
    expect(first?.verified).toBe(false);
    p.edit('src/a.js', '2\n');
    expect(p.hook('stop').systemMessage).toContain(first?.task);
    expect(p.ledger()[1]?.waiting).toEqual([first?.task]);
  });
});

describe('a person who writes just before a tool', () => {
  it.each([
    ['a file with an old time', (p) => (p.put('src/b.js', 'person\n'), utimesSync(join(p.root, 'src/b.js'), 1, 1))],
    ['a file that the person committed', (p) => (p.put('src/b.js', 'person\n'), p.git('commit', '-qam', 'person'))],
    ['a file that the person deleted', (p) => rmSync(join(p.root, 'src/b.js'))],
  ] as [string, (p: Awaited<ReturnType<typeof project>>) => void][])('%s', async (_name, person) => {
    const p = await project();
    p.begin();
    p.edit('src/a.js', '2\n');
    person(p);
    p.edit('src/b.js', 'both\n');
    p.hook('stop');
    expect(origins(p.ledger()[0])['src/b.js']).toBe('uncertain');
  });
});

it('every session that was cut finds an heir, one for each session that starts', async () => {
  const p = await project();
  for (const [s, path] of [
    ['a', 'src/a.js'],
    ['c', 'src/b.js'],
  ] as const) {
    p.begin(s);
    p.edit(path, '2\n', s);
  }
  p.dead('a');
  p.dead('c');
  const next = (session: string, source: string) =>
    p.hook('session', { source }, session)?.hookSpecificOutput.additionalContext as string;
  const told = [next('b', 'startup')];
  p.hook('stop', {}, 'b');
  told.push(next('b', 'resume'));
  p.hook('stop', {}, 'b');
  expect(told.filter((x) => x.includes('src/a.js')).length).toBeGreaterThan(0);
  expect(told.filter((x) => x.includes('src/b.js')).length).toBeGreaterThan(0);
  expect(await p.tasks()).toEqual(['COMPLETED', 'COMPLETED']);
  expect(p.hook('session', { source: 'startup' }, 'e')).toBeNull();
});

it('a session that was killed while it took over leaves the work where it was', async () => {
  const p = await project();
  p.begin('a');
  p.edit('src/a.js', '2\n', 'a');
  p.dead('a');
  writeFileSync(join(dirname(p.open('a')), 'adopted'), JSON.stringify({ by: sessionKey('gone'), id: 'x' }));
  expect(p.hook('session', { source: 'startup' }, 'b')).not.toBeNull();
  p.hook('stop', {}, 'b');
  expect(await p.tasks()).toEqual(['COMPLETED']);
});
