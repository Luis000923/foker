/**
 * Work that a person cancelled, followed through what really happens to a project: a gate that fails, a migration that
 * is restored, a plan that is cut at each one of its writes. It never becomes ready without a person (ADR-079).
 */
import { execFile, execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  addTasks,
  applyPlan,
  buildRequest,
  cancelItem,
  claimItem,
  createCheckpoint,
  createPlan,
  nextItems,
  pauseItem,
  planProject,
  reconcile,
  restoreCheckpoint,
  StateStore,
  startMigration,
} from '@foker/autofoker';
import { approveLegacyTrust, submitTask } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { afterAll, describe, expect, it } from 'vitest';
import { project as fixture, work } from '../../autofoker/test/helpers.js';
import { personResumes } from '../../autofoker/test/person.js';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const FAULT = pathToFileURL(fileURLToPath(new URL('./fixtures/fault.mjs', import.meta.url))).href;
const PERSON = { actor: 'cli:ana', origin: { kind: 'terminal' } } as const;
/**
 * Runs `cut` for each write, a few at a time. Each one starts two processes: Linux tries every write. The other systems,
 * where a process starts slowly, try the first and last ones, where the state changes, and a sample.
 */
const each = async (writes: number, cut: (n: number) => Promise<void>) => {
  const all = process.platform === 'linux' || process.env['FOKER_FAULTS'] === 'all';
  const points = Array.from({ length: writes }, (_, i) => i + 1).filter(
    (n) => all || n <= 3 || n > writes - 5 || n % 7 === 0,
  );
  while (points.length) await Promise.all(points.splice(0, 4).map(cut));
};
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const folder = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cancelled-work-')));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: 'ignore' });
const commit = (cwd: string) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'work', '--allow-empty');
};
const items = async (root: string) => (await new StateStore(root).load()).items;
const byId = async (root: string, id: string) => (await items(root)).find((i) => i.id === id) as AutofokerItem;

const answers = (...paths: string[]) => ({
  schema_version: 1,
  name: 'Shop',
  app_kind: 'web',
  problem: 'Nobody finds the shop',
  requirements: {
    schema_version: 1,
    idea: 'A small shop',
    product: { type: 'blog' },
    architecture: { auth: { method: 'none' }, routes: paths.map((path) => ({ path })) },
  },
});
const project = () => {
  const root = join(folder(), 'app');
  mkdirSync(join(root, 'site'), { recursive: true });
  writeFileSync(
    join(root, 'foker.config.yaml'),
    'version: 1\nvalidation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\n',
  );
  writeFileSync(join(root, 'package.json'), '{ "name": "shop", "private": true }');
  writeFileSync(join(root, '.gitignore'), '.foker/\n');
  git(root, 'init', '-q');
  commit(root);
  return root;
};
const plan = async (root: string, ...paths: string[]) =>
  applyPlan(
    root,
    await planProject(root, answers(...paths), { mode: 'full', target: { appDir: '.', cssPath: 'foker/tokens.css' } }),
    { mode: 'full' },
  );

describe('work that a person cancelled', () => {
  it('stays out when the performance gate really fails, and runs only after the person resumes it', async () => {
    const root = project();
    const trustBaseDir = folder();
    await approveLegacyTrust(root, { trustBaseDir, approvedBy: 'test' });
    const page = (body: string) => writeFileSync(join(root, 'site/index.html'), body);
    page('<html lang="en"><head><title>T</title></head><body><p>Hi</p></body></html>');
    commit(root);
    await plan(root, '/');
    await new StateStore(root).update((s) => {
      for (const i of s.items) if (!['O01', 'L01'].includes(i.id)) i.status = 'done';
    });
    page('<html lang="en"><head></head><body><img src="a.png"></body></html>');
    commit(root);
    const gate = async () => {
      await claimItem(root, 'O01');
      const task = (await byId(root, 'O01')).task_id as string;
      expect((await submitTask(root, task, { trustBaseDir })).state).toBe('COMPLETED');
      await reconcile(root, { trustBaseDir });
    };
    await gate();
    const fixes = (await items(root)).filter((i) => i.origin === 'user');
    expect(fixes.length).toBeGreaterThan(0);
    for (const fix of fixes) await cancelItem(root, fix.id, PERSON);

    // The gate waits for them. Its own work cannot start, nothing else is queued, and the run does not end.
    const closed = async () => {
      const state = await new StateStore(root).load();
      expect(state.items.filter((i) => i.origin === 'user').map((i) => i.status)).toEqual(fixes.map(() => 'cancelled'));
      expect(state.items.find((i) => i.id === 'O01')?.status).toBe('pending');
      expect(nextItems(state).ready).toEqual([]);
      expect(state.phase).not.toBe('done');
    };
    await closed();

    // The next pass lets the gate measure again: it fails again, queues nothing and stays blocked. So does a new plan.
    await reconcile(root, { trustBaseDir });
    await plan(root, '/');
    commit(root);
    await gate();
    expect((await items(root)).filter((i) => i.origin === 'user').every((i) => i.status === 'cancelled')).toBe(true);
    expect((await byId(root, 'O01')).status).toBe('blocked');
    expect((await new StateStore(root).load()).phase).not.toBe('done');

    // Asking for the same analysis again waits for the person too.
    const asked = await addTasks(root, [{ title: fixes[0]?.title as string }], { defaultScope: ['site/**'] });
    const again = asked.added[0]?.id as string;
    expect(asked.to_confirm).toEqual([again]);
    await expect(claimItem(root, again)).rejects.toThrow();
    await personResumes(root, again);
    expect(nextItems(await new StateStore(root).load()).ready.map((i) => i.id)).toEqual([again]);
  }, 120_000);

  it('stays out when a migration is restored twice', async () => {
    const root = join(folder(), 'app');
    mkdirSync(root);
    writeFileSync(join(root, 'index.php'), '<?php echo 1;');
    const { id } = await createPlan(root, buildRequest('PHP a Laravel', {}));
    const { migration } = await startMigration(root, id);
    const work = migration.workspace?.path as string;
    await createCheckpoint(root, id, 'copied');
    const finish = async (text: string, item: string) => {
      writeFileSync(join(work, 'index.php'), text);
      await new StateStore(work).update((s) => {
        for (const i of s.items) if (i.id === item) i.status = 'done';
      });
    };
    const unit = migration.workspace?.items['M01'] as string;
    await finish('<?php echo 2;', unit);
    const first = await restoreCheckpoint(root, id, 'CP-001');
    expect(readFileSync(join(work, 'index.php'), 'utf8')).toBe('<?php echo 1;');
    expect(first.tasks).toHaveLength(1);
    const redo = first.tasks[0] as string;
    await cancelItem(work, redo, PERSON);

    writeFileSync(join(work, 'index.php'), '<?php echo 3;');
    const second = await restoreCheckpoint(root, id, 'CP-001');
    expect(readFileSync(join(work, 'index.php'), 'utf8')).toBe('<?php echo 1;');
    const again = (await items(work)).filter((i) => i.title.includes(' redo M01 '));
    expect(again.filter((i) => !['cancelled', 'paused'].includes(i.status))).toEqual([]);

    for (const next of second.tasks.filter((t) => t !== redo)) {
      await expect(claimItem(work, next)).rejects.toThrow();
      await personResumes(work, next);
      expect((await byId(work, next)).status).toBe('pending');
    }
  }, 120_000);

  it('stays out when a new plan is cut at each one of its writes, and repeating the plan ends it', async () => {
    const root = project();
    await plan(root, '/', '/about', '/faq');
    const about = (await items(root)).find((i) => i.title.startsWith('Ruta /about:')) as AutofokerItem;
    await cancelItem(root, about.id, PERSON);
    commit(root);
    const request = join(root, '..', 'answers.json');
    writeFileSync(request, JSON.stringify(answers('/', '/new', '/about', '/faq')));
    const run = (cwd: string, env: Record<string, string>) =>
      new Promise<number | string>((done) => {
        execFile(
          process.execPath,
          ['--import', FAULT, BIN, 'autofoker', '--plan', '--force', '--answers', request, '--json'],
          { cwd, env: { ...process.env, ...env } },
          (error) => done(error ? ((error.code as number | null) ?? error.signal ?? 1) : 0),
        );
      });
    const copy = (n: string) => {
      const to = join(folder(), n);
      cpSync(root, to, { recursive: true });
      return to;
    };
    const count = join(root, '..', 'count');
    const whole = copy('whole');
    expect(await run(whole, { FAULT_COUNT: count })).toBe(0);
    const writes = Number(readFileSync(count, 'utf8'));
    expect(writes).toBeGreaterThan(5);
    const expected = (await items(whole)).map((i) => [i.id, i.title, i.status, i.deps]);
    const stopped = async (cwd: string) =>
      (await items(cwd)).filter((i) => i.title.startsWith('Ruta /about:')).map((i) => i.status);
    expect(await stopped(whole)).toEqual(['cancelled']);

    const cut = async (n: number) => {
      const at = copy(`cut-${n}`);
      expect(await run(at, { FAULT: 'kill', FAULT_AT: String(n) }), `write ${n}`).not.toBe(0);
      expect(await stopped(at), `after the cut at write ${n}`).toEqual(['cancelled']);
      expect(await run(at, {}), `the plan again after write ${n}`).toBe(0);
      expect(
        (await items(at)).map((i) => [i.id, i.title, i.status, i.deps]),
        `after write ${n}`,
      ).toEqual(expected);
    };
    await each(writes, cut);
  }, 180_000);

  it('reconcile cut at each one of its writes ends as if it had not been cut', async () => {
    const env = await fixture();
    const { root, trustBaseDir } = env;
    await plan(root, '/');
    commit(root);
    const store = new StateStore(root);
    await store.update((s) => {
      for (const i of s.items) if (i.id !== 'Q01') i.status = 'done';
    });
    const add = async (title: string, scope: string) =>
      (await addTasks(root, [{ title, scope: [scope] }], { defaultScope: ['src/**'] })).added[0]?.id as string;
    const stoppedId = await add('Add refunds', 'src/refunds/**');
    const pausedId = await add('Add invoices', 'src/invoices/**');
    await cancelItem(root, stoppedId, PERSON);
    await pauseItem(root, pausedId, PERSON);

    // The review of quality and a task end at once: neither one is reconciled yet.
    const later = await add('Add billing', 'src/billing/**');
    for (const id of ['Q01', later]) {
      await claimItem(root, id);
      const { task_id, scope } = await byId(root, id);
      expect((await work(root, trustBaseDir, task_id as string, scope, env.write)).state).toBe('COMPLETED');
    }

    const plain = (value: unknown) =>
      JSON.parse(JSON.stringify(value, (key, v) => (['at', 'updated_at'].includes(key) ? undefined : v)));
    // A checkpoint is a copy of the saved state: a cut after the save can change its reason or leave it for later.
    const log = async (cwd: string) => {
      const all = await new StateStore(cwd).readLog<{ type: string }>('.foker/autofoker/events.jsonl');
      expect(all.filter((e) => e.type === 'checkpoint.written').length).toBeLessThan(2);
      return plain(all.filter((e) => e.type !== 'checkpoint.written'));
    };
    const ledger = (cwd: string) => {
      const dir = join(cwd, '.foker/tasks');
      return readdirSync(dir)
        .filter((name) => /\.jsonl?$/.test(name))
        .sort()
        .map((name) => [name, readFileSync(join(dir, name), 'utf8')]);
    };
    const tasks = ledger(root);
    const before = (await log(root)).length;
    const run = (cwd: string, more: Record<string, string>) =>
      new Promise<number | string>((done) => {
        execFile(
          process.execPath,
          ['--import', FAULT, BIN, 'autofoker', 'reconcile', '--json'],
          { cwd, env: { ...process.env, ...more } },
          (error) => done(error ? ((error.code as number | null) ?? error.signal ?? 1) : 0),
        );
      });
    const copy = (name: string) => {
      const to = join(folder(), name);
      cpSync(root, to, { recursive: true });
      return to;
    };
    const count = join(folder(), 'count');
    const whole = copy('whole');
    expect(await run(whole, { FAULT_COUNT: count })).toBe(0);
    const expected = { items: plain(await items(whole)), log: await log(whole) };
    const status = (id: string) => expected.items.find((i: AutofokerItem) => i.id === id)?.status;
    expect([later, 'Q01', 'S01', stoppedId, pausedId].map(status)).toEqual([
      'done',
      'pending',
      'pending',
      'cancelled',
      'paused',
    ]);
    expect(expected.log.length).toBeGreaterThan(before + 3);
    expect(ledger(whole)).toEqual(tasks);

    const cut = async (n: number) => {
      const at = copy(`cut-${n}`);
      expect(await run(at, { FAULT: 'kill', FAULT_AT: String(n) }), `write ${n}`).not.toBe(0);
      const stops = async () => [(await byId(at, stoppedId)).status, (await byId(at, pausedId)).status];
      expect(await stops(), `after the cut at write ${n}`).toEqual(['cancelled', 'paused']);
      // Repeated twice: the second one has nothing left to do.
      for (const _ of [1, 2]) expect(await run(at, {}), `again after write ${n}`).toBe(0);
      expect(plain(await items(at)), `items after write ${n}`).toEqual(expected.items);
      expect(await log(at), `events after write ${n}`).toEqual(expected.log);
      expect(ledger(at), `ledger after write ${n}`).toEqual(tasks);
    };
    await each(Number(readFileSync(count, 'utf8')), cut);
  }, 240_000);
});
