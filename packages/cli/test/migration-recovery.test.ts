/**
 * What a migration leaves behind when something goes wrong. The real command runs in its own process and is cut or
 * left without disk at each one of its writes. No test here accepts a message as proof: the files are read again.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCheckpoint, findMigration, restoreCheckpoint } from '@foker/autofoker';
import { afterAll, describe, expect, it } from 'vitest';
import { listenFetchable } from '../../../scripts/lib/listen.mjs';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const FAULT = pathToFileURL(fileURLToPath(new URL('./fixtures/fault.mjs', import.meta.url))).href;
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const FILES: Record<string, string> = {
  'index.php':
    '<?php include "lib/db.php"; ?><h1>Shop</h1><form method="post"><input name="qty" min="1" max="9"></form>',
  'lib/db.php': '<?php function total($n) { return round($n * 1.25); }',
  'css/app.css': 'body { color: #111 }',
  'schema.sql': 'CREATE TABLE items (id INT PRIMARY KEY, price INT NOT NULL);',
};
interface Run {
  code: number | string;
  out: string;
}
const cli = (cwd: string, args: string[], env: Record<string, string> = {}): Promise<Run> =>
  new Promise((done) => {
    const fault = env['FAULT_AT'] || env['FAULT_COUNT'] ? ['--import', FAULT] : [];
    execFile(
      process.execPath,
      [...fault, BIN, ...args],
      { cwd, env: { ...process.env, ...env }, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) =>
        done({ code: error ? ((error.code as number | null) ?? error.signal ?? 1) : 0, out: `${stdout}${stderr}` }),
    );
  });
/** Every file with its hash, without what belongs to Foker or Git. */
const contents = (root: string): Record<string, string> => {
  const found: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const local = relative(root, path).split('\\').join('/');
      if (/^(\.foker|\.git|foker)$/.test(local)) continue;
      if (entry.isDirectory()) walk(path);
      else found[local] = createHash('sha256').update(readFileSync(path)).digest('hex');
    }
  };
  walk(root);
  return found;
};
const base = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'foker recovery ñ ')));
  dirs.push(dir);
  return dir;
};
const put = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
async function planned(git = false, mode = 'auto') {
  const dir = base();
  const root = join(dir, 'app');
  put(root, FILES);
  if (git) {
    const run = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    run('init', '-q');
    run('add', '-A');
    run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--no-verify', '-m', 'base');
  }
  const plan = await cli(root, ['migrate', 'PHP a Laravel', '--mode', mode]);
  expect(plan.code, plan.out).toBe(0);
  return { root, work: join(dir, 'app-mig-0001'), before: contents(root) };
}
async function started(git = false, mode = 'auto') {
  const p = await planned(git, mode);
  const start = await cli(p.root, ['migrate', '--start']);
  expect(start.code, start.out).toBe(0);
  return p;
}
/** Work of an agent: a new file, a changed one and a removed one. */
const develop = (work: string) => {
  put(work, { 'app/Shop.php': '<?php // new', 'index.php': '<?php // moved' });
  rmSync(join(work, 'css/app.css'));
  return contents(work);
};
const writes = async (cwd: string, args: string[]) => {
  const file = join(base(), 'count');
  const run = await cli(cwd, args, { FAULT_COUNT: file });
  expect(run.code, run.out).toBe(0);
  return Number(readFileSync(file, 'utf8'));
};
/** Copies the whole folder (project and workspace) so that each cut starts from the same place. */
const again = (root: string) => {
  const dir = base();
  cpSync(dirname(root), dir, { recursive: true });
  const old = dirname(root);
  // The state names its folders, so the copy has to name its own.
  for (const place of ['app', 'app-mig-0001']) {
    const file = join(dir, place, '.foker/autofoker/migrations/MIG-0001/state.json');
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const state = JSON.parse(text);
    state.source.root = join(dir, 'app');
    if (state.workspace) state.workspace.path = join(dir, 'app-mig-0001');
    writeFileSync(file, JSON.stringify(state));
  }
  expect(old).not.toBe(dir);
  return { root: join(dir, 'app'), work: join(dir, 'app-mig-0001') };
};
/** Runs `body` for each number, a few at a time. */
const each = async (count: number, body: (n: number) => Promise<void>) => {
  // FOKER_FAULTS=all tries every write. By default, the first and last ones, where the state changes, and a sample.
  const all = process.env['FOKER_FAULTS'] === 'all';
  const points = Array.from({ length: count }, (_, i) => i + 1).filter(
    (n) => all || n <= 3 || n > count - 5 || n % 7 === 0,
  );
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let n = points.shift(); n !== undefined; n = points.shift()) await body(n);
    }),
  );
};
const problem = (run: Run) => `${run.code} ${run.out.slice(0, 600)}`;

describe.skipIf(process.platform === 'win32')('a migration that is cut or runs out of disk', () => {
  for (const fault of ['kill', 'ENOSPC'])
    it(`${fault} at each write of --start: repeating it gives a complete copy and the original does not change`, async () => {
      const p = await planned();
      const probe = again(p.root);
      const total = await writes(probe.root, ['migrate', '--start']);
      expect(total).toBeGreaterThan(20);
      await each(total, async (n) => {
        const copy = again(p.root);
        const cut = await cli(copy.root, ['migrate', '--start'], { FAULT: fault, FAULT_AT: String(n) });
        expect(contents(copy.root)).toEqual(p.before);
        // It may go on without a write that only keeps a record, but then what it says has to be true.
        if (cut.code === 0) expect(contents(copy.work), `write ${n}`).toEqual(p.before);
        const repeat = await cli(copy.root, ['migrate', '--start']);
        // Only Git leaves a lock that a person has to look at, and it says so.
        if (repeat.code !== 0) {
          expect(repeat.out, problem(repeat)).toContain('index.lock');
          return;
        }
        expect(contents(copy.work), `write ${n}`).toEqual(p.before);
        const status = JSON.parse((await cli(copy.root, ['migrate', '--status', '--json'])).out).data;
        const items = Object.values(status.migration.workspace.items);
        expect(new Set(items).size).toBe(status.migration.plan.increments.length);
      });
    }, 240_000);

  for (const fault of ['kill', 'ENOSPC'])
    it(`${fault} at each write of --restore: repeating it leaves exactly the checkpoint`, async () => {
      const p = await started();
      const mark = await cli(p.work, ['migrate', '--checkpoint', 'copied']);
      expect(mark.code, mark.out).toBe(0);
      const developed = develop(p.work);
      const probe = again(p.root);
      const total = await writes(probe.work, ['migrate', '--restore', 'CP-002']);
      expect(contents(probe.work)).toEqual(p.before);
      await each(total, async (n) => {
        const copy = again(p.root);
        const cut = await cli(copy.work, ['migrate', '--restore', 'CP-002'], { FAULT: fault, FAULT_AT: String(n) });
        expect(contents(copy.root)).toEqual(p.before);
        if (cut.code === 0) expect(contents(copy.work), `write ${n}`).toEqual(p.before);
        // Whatever the moment, each file is a whole one: the one that was there or the one of the checkpoint.
        for (const [path, hash] of Object.entries(contents(copy.work)))
          expect([developed[path], p.before[path]], `write ${n}: ${path}`).toContain(hash);
        const repeat = await cli(copy.work, ['migrate', '--restore', 'CP-002']);
        expect(repeat.code, `write ${n}: ${problem(repeat)}`).toBe(0);
        expect(contents(copy.work), `write ${n}`).toEqual(p.before);
      });
    }, 240_000);

  it('without disk, a checkpoint is refused and the ones before it still work', async () => {
    const p = await started();
    await cli(p.work, ['migrate', '--checkpoint', 'good']);
    develop(p.work);
    const full = await cli(p.work, ['migrate', '--checkpoint', 'no room'], { FAULT: 'ENOSPC', FAULT_AT: '4' });
    expect(full.code, full.out).not.toBe(0);
    const { data } = JSON.parse((await cli(p.work, ['migrate', '--status', '--json'])).out);
    expect(data.checkpoints.map((c: { id: string }) => c.id)).toEqual(['CP-001', 'CP-002']);
    expect((await cli(p.work, ['migrate', '--restore', 'CP-002'])).code).toBe(0);
    expect(contents(p.work)).toEqual(p.before);
  }, 120_000);

  it('a rollback that fails at each write can be repeated and never touches the original', async () => {
    const p = await started();
    const developed = develop(p.work);
    const total = await writes(again(p.root).root, ['migrate', '--rollback']);
    for (const fault of ['kill', 'ENOSPC'])
      await each(total, async (n) => {
        const copy = again(p.root);
        const cut = await cli(copy.root, ['migrate', '--rollback'], { FAULT: fault, FAULT_AT: String(n) });
        if (fault === 'kill') expect(cut.code, `${fault} ${n}`).not.toBe(0);
        const repeat = await cli(copy.root, ['migrate', '--rollback', '--json']);
        expect(repeat.code, problem(repeat)).toBe(0);
        expect(contents(copy.root)).toEqual(p.before);
        // The work is kept as it was, also when the migration is closed.
        expect(contents(copy.work)).toEqual(developed);
        for (const place of [copy.root, copy.work])
          expect(
            JSON.parse(readFileSync(join(place, '.foker/autofoker/migrations/MIG-0001/state.json'), 'utf8')).stage,
          ).toBe('rolled_back');
      });
  }, 240_000);
});

/** An address where nothing listens, on a port that fetch can open. */
async function nobody(): Promise<string> {
  const { server, port } = await listenFetchable(() => createServer());
  await new Promise((done) => server.close(done));
  return `http://127.0.0.1:${port}`;
}

describe('recovering the workspace', () => {
  it('goes back with the content checked, keeps the state before, and can undo the restore', async () => {
    const p = await started(true);
    const developed = develop(p.work);
    const back = JSON.parse((await cli(p.work, ['migrate', '--restore', 'CP-001', '--json'])).out).data;
    expect(back).toMatchObject({ complete: true, conflicts: [], saved: 'CP-002' });
    expect(contents(p.work)).toEqual(p.before);
    expect(existsSync(join(p.work, 'app'))).toBe(false);
    const forward = JSON.parse((await cli(p.work, ['migrate', '--restore', 'CP-002', '--json'])).out).data;
    expect(forward.complete).toBe(true);
    expect(contents(p.work)).toEqual(developed);
    expect(contents(p.root)).toEqual(p.before);
  }, 120_000);

  it.skipIf(process.platform === 'win32')(
    'leaves a link that took the place of a file, and does not read through it',
    async () => {
      const p = await started(true);
      const outside = join(base(), 'outside');
      writeFileSync(outside, FILES['index.php'] ?? '');
      rmSync(join(p.work, 'index.php'));
      symlinkSync(outside, join(p.work, 'index.php'));
      const back = JSON.parse((await cli(p.work, ['migrate', '--restore', 'CP-001', '--json'])).out).data;
      // Its target has the content of the checkpoint, and still it is not the file of the checkpoint.
      expect(back?.complete && lstatSync(join(p.work, 'index.php')).isSymbolicLink()).not.toBe(true);
      expect(readFileSync(outside, 'utf8')).toBe(FILES['index.php']);
      expect(contents(p.root)).toEqual(p.before);
    },
    120_000,
  );

  it.skipIf(process.platform === 'win32')(
    'gives back which files can be run, also with the same content',
    async () => {
      const p = await started(true);
      const at = (name: string) => join(p.work, name);
      const runs = (name: string) => (lstatSync(at(name)).mode & 0o100) !== 0;
      writeFileSync(at('plain.sh'), 'echo 1\n', { mode: 0o644 });
      writeFileSync(at('run.sh'), 'echo 1\n', { mode: 0o755 });
      const saved = JSON.parse((await cli(p.work, ['migrate', '--checkpoint', 'x', '--json'])).out).data;
      rmSync(at('plain.sh'));
      chmodSync(at('run.sh'), 0o600);
      const back = JSON.parse((await cli(p.work, ['migrate', '--restore', saved.id ?? 'CP-002', '--json'])).out).data;
      expect(back.complete).toBe(true);
      expect([runs('run.sh'), runs('plain.sh')]).toEqual([true, false]);
    },
    120_000,
  );

  it.skipIf(process.platform === 'win32')(
    'goes on after the checkpoint 999',
    async () => {
      const p = await started(true);
      const store = join(p.work, '.foker/autofoker/migrations/MIG-0001/checkpoints');
      const first = JSON.parse(readFileSync(join(store, 'CP-001.json'), 'utf8'));
      writeFileSync(join(store, 'CP-999.json'), JSON.stringify({ ...first, id: 'CP-999' }));
      develop(p.work);
      expect((await cli(p.work, ['migrate', '--checkpoint', 'a'])).code).toBe(0);
      expect((await cli(p.work, ['migrate', '--checkpoint', 'b'])).code).toBe(0);
      const back = JSON.parse((await cli(p.work, ['migrate', '--restore', 'CP-1001', '--json'])).out).data;
      expect(back).toMatchObject({ checkpoint: 'CP-1001', saved: 'CP-1002', complete: true });
    },
    120_000,
  );

  it('refuses a checkpoint whose list or content is damaged, and changes nothing', async () => {
    const p = await started();
    const developed = develop(p.work);
    const folder = join(p.work, '.foker/autofoker/migrations/MIG-0001/checkpoints');
    const list = join(folder, 'CP-001.json');
    const good = readFileSync(list, 'utf8');
    const parsed = JSON.parse(good);
    const hash = parsed.files['index.php'] as string;
    const content = join(folder, 'content', hash.slice(0, 2), hash);
    const bytes = readFileSync(content);
    const cases: [string, () => void][] = [
      ['cut list', () => writeFileSync(list, good.slice(0, 200))],
      [
        'edited list',
        () => writeFileSync(list, JSON.stringify({ ...parsed, files: { ...parsed.files, 'x.php': hash } })),
      ],
      ['other format', () => writeFileSync(list, JSON.stringify({ ...parsed, schema_version: 2 }))],
      ['cut content', () => writeFileSync(content, bytes.subarray(0, 5))],
      ['no content', () => rmSync(content)],
    ];
    for (const [name, damage] of cases) {
      writeFileSync(list, good);
      writeFileSync(content, bytes);
      damage();
      const run = await cli(p.work, ['migrate', '--restore', 'CP-001']);
      expect(run.code, name).not.toBe(0);
      expect(run.out, name).toContain('No se ha cambiado nada');
      expect(contents(p.work), name).toEqual(developed);
    }
    const outside = await cli(p.work, ['migrate', '--restore', '../../state']);
    expect(outside.out).toContain('Punto no válido');
  }, 120_000);

  it('does not overwrite what another program changes after the state was saved', async () => {
    const p = await started();
    develop(p.work);
    // A restore that was cut leaves its journal; meanwhile a person edits one of the files.
    const folder = join(p.work, '.foker/autofoker/migrations/MIG-0001/checkpoints');
    await cli(p.work, ['migrate', '--checkpoint', 'developed']);
    writeFileSync(
      join(folder, 'restore.json'),
      JSON.stringify({ schema_version: 1, target: 'CP-001', saved: 'CP-002' }),
    );
    writeFileSync(join(p.work, 'index.php'), '<?php // by a person');
    const run = await cli(p.work, ['migrate', '--restore', 'CP-001', '--json']);
    expect(run.code).toBe(6);
    expect(JSON.parse(run.out).data).toMatchObject({ complete: false, conflicts: ['index.php'] });
    expect(readFileSync(join(p.work, 'index.php'), 'utf8')).toBe('<?php // by a person');
  }, 120_000);

  it('a change in the original stops the start, and is reported by the rollback without being touched', async () => {
    const p = await planned();
    writeFileSync(join(p.root, 'index.php'), '<?php // someone else');
    const start = await cli(p.root, ['migrate', '--start']);
    expect(start.out).toContain('El proyecto cambió desde el plan');
    expect(existsSync(p.work)).toBe(false);
    const q = await started();
    writeFileSync(join(q.root, 'index.php'), '<?php // someone else');
    const back = JSON.parse((await cli(q.root, ['migrate', '--rollback', '--json'])).out).data;
    expect(back.source_changed).toEqual(['index.php']);
    expect(readFileSync(join(q.root, 'index.php'), 'utf8')).toBe('<?php // someone else');
  }, 120_000);

  it('two commands at the same time: one start, one restore after the other, and no task given twice', async () => {
    const p = await planned();
    const starts = await Promise.all([1, 2, 3].map(() => cli(p.root, ['migrate', '--start'])));
    expect(
      starts.map((s) => s.code),
      starts.map((s) => s.out).join('\n'),
    ).toEqual([0, 0, 0]);
    expect(contents(p.work)).toEqual(p.before);
    const developed = develop(p.work);
    const mark = await cli(p.work, ['migrate', '--checkpoint', 'developed', '--json']);
    const point = JSON.parse(mark.out).data.id as string;
    await Promise.all([cli(p.work, ['migrate', '--restore', 'CP-001']), cli(p.work, ['migrate', '--restore', point])]);
    // Either order is right; a mixture is not.
    expect([JSON.stringify(p.before), JSON.stringify(developed)]).toContain(JSON.stringify(contents(p.work)));
    const state = JSON.parse((await cli(p.work, ['autofoker', 'next', '--json'])).out).data;
    const ids = state.ready.map((i: { id: string }) => i.id);
    const claims = await Promise.all([1, 2, 3].map(() => cli(p.work, ['autofoker', 'claim', ids[0], '--json'])));
    expect(claims.filter((c) => c.code === 0).length).toBeLessThanOrEqual(1);
  }, 120_000);

  it('goes on after a restart between two tasks, and gives back the work that a restore took away', async () => {
    const p = await started(false, 'advanced');
    const file = join(p.work, '.foker/autofoker/state.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    // What the ledger writes when a task ends; this test is about what comes after.
    for (const item of state.items.slice(0, 2)) item.status = 'done';
    writeFileSync(file, JSON.stringify(state));
    const status = async () => JSON.parse((await cli(p.work, ['migrate', '--status', '--json'])).out).data;
    expect((await status()).increments.slice(0, 3).map((i: { status: string }) => i.status)).toEqual([
      'done',
      'done',
      'pending',
    ]);
    develop(p.work);
    const back = JSON.parse((await cli(p.work, ['migrate', '--restore', 'CP-001', '--json'])).out).data;
    expect(back.undone).toEqual(['M01', 'M02']);
    expect(back.tasks).toHaveLength(2);
    expect(await status()).toMatchObject({ next: 'repair', phase: 'execute' });
  }, 120_000);

  it('does not take what Git ignores for a change of the project', async () => {
    const p = await planned(true);
    // A cache that a package manager writes on its own, planned with some of its files and without others.
    put(p.root, { '.gitignore': 'cache/\n*.log\n', 'cache/a': '1', 'cache/b': '1' });
    const plan = await cli(p.root, ['migrate', 'PHP a Laravel']);
    expect(plan.code, plan.out).toBe(0);
    rmSync(join(p.root, 'cache/a'));
    put(p.root, { 'cache/b': '2', 'cache/c': '1', 'run.log': 'x' });
    put(p.root, { 'index.php': '<?php // changed' });
    const changed = await cli(p.root, ['migrate', '--start']);
    expect(changed.code).not.toBe(0);
    expect(changed.out).toContain('(index.php)');
    writeFileSync(join(p.root, 'index.php'), FILES['index.php'] ?? '');
    const start = await cli(p.root, ['migrate', '--start']);
    expect(start.code, start.out).toBe(0);
  }, 120_000);

  it('knows the workspace also when its folder is written in another way', async () => {
    const p = await started();
    // A link here; in Windows the short name of a folder (`RUNNER~1`) does the same.
    const other = join(base(), 'link');
    symlinkSync(p.work, other, 'junction');
    expect((await findMigration(other)).home).toBe(realpathSync.native(p.work));
    expect((await createCheckpoint(other, undefined, 'by another name')).id).toBe('CP-002');
    develop(p.work);
    const back = await restoreCheckpoint(other, undefined, 'CP-001');
    expect(back).toMatchObject({ complete: true, conflicts: [], saved: 'CP-003' });
    expect(contents(p.work)).toEqual(p.before);
  }, 120_000);

  it('stops on a migration that a newer version wrote, and does not change it', async () => {
    const p = await started();
    for (const place of [p.root, p.work]) {
      const file = join(place, '.foker/autofoker/migrations/MIG-0001/state.json');
      const newer = JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), schema_version: 2, extra: 'kept' });
      writeFileSync(file, newer);
      for (const args of [['--start'], ['--status'], ['--rollback'], ['--restore', 'CP-001'], ['--checkpoint', 'x']]) {
        const run = await cli(p.root, ['migrate', ...args]);
        expect(run.code, args.join(' ')).not.toBe(0);
        expect(run.out).toContain('actualiza Foker');
      }
      expect(readFileSync(file, 'utf8')).toBe(newer);
    }
  }, 120_000);

  it('works without Git, and a migrated application that does not answer is not a result', async () => {
    const p = await planned();
    const start = await cli(p.root, ['migrate', '--start'], { PATH: '' });
    expect(start.code, start.out).toBe(0);
    expect(contents(p.work)).toEqual(p.before);
    const create = () => createServer((_q, r) => r.setHeader('content-type', 'text/html').end('<h1>Shop</h1>'));
    const { server, port } = await listenFetchable(create);
    const url = `http://127.0.0.1:${port}`;
    try {
      const baseline = await cli(p.work, ['migrate', '--baseline', '--source-url', url]);
      expect(baseline.code, baseline.out).toBe(0);
      const verify = await cli(p.work, ['migrate', '--verify', '--target-url', await nobody(), '--json']);
      expect(verify.code).not.toBe(0);
      expect(verify.out).not.toContain('"overall":"VERIFIED"');
    } finally {
      server.close();
    }
  }, 120_000);
});
