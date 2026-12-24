/**
 * Counterexamples of formal/core/MigrationRun.tla reproduced on the real migration. Each test leaves on disk what
 * an interruption leaves, or makes two commands overlap. Model traces: formal/core/traces/MigrationRun-*.txt.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { withLock } from '@foker/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRequest,
  createPlan,
  decide,
  findMigration,
  type Migration,
  rollbackMigration,
  StateStore,
  startMigration,
} from '../src/index.js';

// A file system without hard links, and what happens at the moment a link is refused.
const links = vi.hoisted(() => ({
  refused: undefined as ((target: string) => void) | undefined,
  copying: undefined as ((source: string) => void) | undefined,
}));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    copyFile: async (from: string, to: string, mode?: number) => {
      links.copying?.(from);
      await real.copyFile(from, to, mode);
    },
    link: async (from: string, to: string) => {
      if (!links.refused || !basename(from).startsWith('part-')) return await real.link(from, to);
      links.refused(to);
      throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
    },
  };
});

// A command launched inside a lock section belongs to another process: it does not inherit the lock.
const outside = AsyncLocalStorage.snapshot();
const dirs: string[] = [];
afterEach(() => {
  links.refused = undefined;
  links.copying = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const FILES = { 'index.php': '<?php echo "hello";', 'lib/db.php': '<?php // db' };
async function planned(git = false, extra: Record<string, string> = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'migration-formal-')));
  dirs.push(base);
  const root = join(base, 'app');
  for (const [path, text] of Object.entries({ ...FILES, ...extra })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (git) {
    const run = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    run('init', '-q');
    run('add', '-A');
    run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--no-verify', '-m', 'base');
  }
  const plan = await createPlan(root, buildRequest('PHP a Laravel', {}));
  const file = join('.foker/autofoker/migrations', plan.id, 'state.json');
  const read = (place: string) => JSON.parse(readFileSync(join(place, file), 'utf8')) as Migration;
  const edit = (place: string, change: (m: Migration) => void) => {
    const m = read(place);
    change(m);
    writeFileSync(join(place, file), JSON.stringify(m));
  };
  const start = async () => {
    const { migration } = await startMigration(root, plan.id);
    return migration.workspace?.path as string;
  };
  return { root, plan, file, read, edit, start };
}
const linked = async (place: string, m: Migration) => {
  const items = (await new StateStore(place).load()).items.map((i) => i.id);
  expect(Object.keys(m.workspace?.items ?? {}).sort()).toEqual(m.plan.increments.map((i) => i.id).sort());
  for (const id of Object.values(m.workspace?.items ?? {})) expect(items).toContain(id);
  expect(items).toHaveLength(m.plan.increments.length);
};

describe('migration (formal/core/MigrationRun.tla)', () => {
  it('a rollback that was cut between the two copies is finished when it is repeated', async () => {
    const f = await planned();
    const work = await f.start();
    f.edit(work, (m) => {
      m.stage = 'rolled_back';
    });
    expect((await rollbackMigration(f.root, f.plan.id)).already).toBe(false);
    expect(f.read(f.root).stage).toBe('rolled_back');
    expect((await rollbackMigration(f.root, f.plan.id)).already).toBe(true);
    rmSync(work, { recursive: true, force: true });
    await expect(startMigration(f.root, f.plan.id)).rejects.toThrow(/se revirtió/);
  }, 60_000);

  it('a rollback written only in the original closes the workspace too', async () => {
    const f = await planned();
    const work = await f.start();
    f.edit(f.root, (m) => {
      m.stage = 'rolled_back';
    });
    expect((await findMigration(f.root)).migration.stage).toBe('rolled_back');
    expect((await findMigration(work)).migration.stage).toBe('rolled_back');
    await rollbackMigration(work, f.plan.id);
    expect(f.read(work).stage).toBe('rolled_back');
  }, 60_000);

  it('a rollback keeps what another command saved while it waited', async () => {
    const f = await planned();
    const work = await f.start();
    const component = f.plan.plan.mapping[0]?.component as string;
    let rollback: Promise<unknown> | undefined;
    await withLock(join(work, '.foker/autofoker/migrations/lock'), async () => {
      rollback = outside(() => rollbackMigration(f.root, f.plan.id));
      await new Promise((r) => setTimeout(r, 300));
      f.edit(work, (m) => {
        const row = m.plan.mapping.find((r) => r.component === component);
        if (row) row.note = 'saved meanwhile';
      });
    });
    await rollback;
    expect(f.read(work).stage).toBe('rolled_back');
    expect(f.read(work).plan.mapping.find((r) => r.component === component)?.note).toBe('saved meanwhile');
  }, 60_000);

  it('a decision that waited for a start is saved in the workspace', async () => {
    const f = await planned();
    const row = f.plan.plan.mapping.find((r) => r.strategy !== 'human_decision');
    const component = row?.component as string;
    let decision: Promise<unknown> | undefined;
    let work = '';
    const other = await planned();
    // The start is replayed under the lock that it holds: the result of a real one, made in a twin project.
    const twin = await other.start();
    await withLock(join(f.root, '.foker/autofoker/migrations/lock'), async () => {
      decision = outside(() =>
        decide(f.root, f.plan.id, component, 'reimplementation', 'because', { kind: 'terminal' }),
      );
      await new Promise((r) => setTimeout(r, 300));
      work = join(dirname(f.root), 'work');
      const started = { ...f.read(f.root), stage: 'started' as const };
      started.workspace = { ...(other.read(twin).workspace as NonNullable<Migration['workspace']>), path: work };
      mkdirSync(dirname(join(work, f.file)), { recursive: true });
      writeFileSync(join(work, '.foker/autofoker/migrations/index.json'), JSON.stringify([f.plan.id]));
      for (const place of [work, f.root]) writeFileSync(join(place, f.file), JSON.stringify(started));
    });
    await decision;
    const now = (await findMigration(f.root)).migration.plan.mapping.find((r) => r.component === component);
    expect(now).toMatchObject({ strategy: 'reimplementation', decided: { reason: 'because' } });
    expect(f.read(work).plan.mapping.find((r) => r.component === component)?.strategy).toBe('reimplementation');
  }, 60_000);

  it('a workspace created again gets its own tasks', async () => {
    const f = await planned();
    const work = await f.start();
    rmSync(work, { recursive: true, force: true });
    expect(await f.start()).toBe(work);
    await linked(work, f.read(work));
  }, 60_000);

  it('the tasks that a cut start had created are linked, not lost nor repeated', async () => {
    const f = await planned();
    const work = await f.start();
    // Killed after the tasks and before the state of the workspace.
    rmSync(join(work, f.file));
    f.edit(f.root, (m) => {
      m.stage = 'starting';
      if (m.workspace) m.workspace.items = {};
    });
    await f.start();
    await linked(work, f.read(work));
  }, 60_000);

  it('a half-made worktree is set aside and made again', async () => {
    const f = await planned(true);
    const work = await f.start();
    // Killed during the checkout: a `.git`, some files and no task. Git keeps its record locked meanwhile.
    rmSync(join(work, '.foker'), { recursive: true });
    rmSync(join(work, 'lib'), { recursive: true });
    writeFileSync(join(work, 'mine.txt'), 'of a person');
    const admin = join(f.root, '.git/worktrees');
    writeFileSync(join(admin, readdirSync(admin)[0] as string, 'locked'), 'initializing');
    f.edit(f.root, (m) => {
      m.stage = 'starting';
      if (m.workspace) m.workspace.items = {};
    });
    const again = await startMigration(f.root, f.plan.id);
    expect(again.set_aside).toBe(`${work}.interrupted-1`);
    expect(readFileSync(join(`${work}.interrupted-1`, 'mine.txt'), 'utf8')).toBe('of a person');
    for (const [path, text] of Object.entries(FILES)) expect(readFileSync(join(work, path), 'utf8')).toBe(text);
    await linked(work, f.read(work));
  }, 60_000);

  it('a copy whose first commit was cut gets it when the start is repeated', async () => {
    const f = await planned();
    const work = await f.start();
    rmSync(join(work, '.git'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: work });
    const lock = join(work, '.git/index.lock');
    writeFileSync(lock, '');
    rmSync(join(work, f.file));
    f.edit(f.root, (m) => {
      m.stage = 'starting';
    });
    // Another Git command may hold it: it is reported, never removed.
    await expect(f.start()).rejects.toThrow(/index\.lock/);
    expect(existsSync(lock)).toBe(true);
    rmSync(lock);
    await f.start();
    expect(execFileSync('git', ['log', '--format=%s'], { cwd: work, encoding: 'utf8' }).trim()).toBe(
      'Copy of the original project',
    );
    expect(existsSync(join(f.root, '.git'))).toBe(false);
  }, 60_000);

  it('a repeated copy never uses a name of the project for its temporary files', async () => {
    const f = await planned();
    const work = await f.start();
    rmSync(join(work, 'index.php'));
    writeFileSync(join(work, 'index.php.foker-part'), 'of a person');
    f.edit(f.root, (m) => {
      m.stage = 'starting';
    });
    rmSync(join(work, f.file));
    await f.start();
    expect(readFileSync(join(work, 'index.php'), 'utf8')).toBe(FILES['index.php']);
    expect(readFileSync(join(work, 'index.php.foker-part'), 'utf8')).toBe('of a person');
    expect(readdirSync(join(work, '.foker')).filter((n) => n.startsWith('part-'))).toEqual([]);
  }, 60_000);

  it('a start goes on when a file that Foker does not watch was deleted after the plan', async () => {
    const f = await planned(false, { 'CLAUDE.md': '# notes' });
    rmSync(join(f.root, 'CLAUDE.md'));
    const work = await f.start();
    expect(existsSync(join(work, 'CLAUDE.md'))).toBe(false);
    // Its copy was cut before that: it is still reported.
    writeFileSync(join(work, 'CLAUDE.md'), '# n');
    writeFileSync(join(work, '.foker', `part-${createHash('sha256').update('CLAUDE.md').digest('hex')}`), '# notes');
    f.edit(f.root, (m) => {
      m.stage = 'starting';
    });
    rmSync(join(work, f.file));
    await expect(f.start()).rejects.toThrow(/CLAUDE\.md parece a medio copiar/);
    rmSync(join(work, 'CLAUDE.md'));
    await f.start();
    expect(readFileSync(join(work, 'index.php'), 'utf8')).toBe(FILES['index.php']);
  }, 60_000);

  it('a file of the project that goes away while it is copied stops the start', async () => {
    const f = await planned();
    // The start works with the long name of the folder; the temporary folder of Windows can have a short one.
    const original = join(realpathSync.native(f.root), 'index.php');
    links.copying = (source) => {
      if (source === original) rmSync(source, { force: true });
    };
    await expect(f.start()).rejects.toThrow(/ENOENT/);
    expect(f.read(f.root).stage).toBe('starting');
    await expect(f.start()).rejects.toThrow(/El proyecto cambió desde el plan \(index\.php\)/);
  }, 60_000);

  it('without hard links, a copy keeps a file that appears meanwhile and reports one that was cut', async () => {
    const f = await planned();
    const work = await f.start();
    const again = async () => {
      f.edit(f.root, (m) => {
        m.stage = 'starting';
      });
      rmSync(join(work, f.file));
      await f.start();
    };
    const left = () => readdirSync(join(work, '.foker')).filter((n) => n.startsWith('part-'));
    const refused: string[] = [];
    links.refused = (target) => {
      refused.push(basename(target));
      if (target.endsWith('index.php')) writeFileSync(target, 'of a person');
    };
    await again();
    expect(refused).toEqual([]); // what is there is not copied again
    rmSync(join(work, 'index.php'));
    rmSync(join(work, 'lib/db.php'));
    await again();
    expect(refused.sort()).toEqual(['db.php', 'index.php']);
    expect(readFileSync(join(work, 'index.php'), 'utf8')).toBe('of a person');
    expect(readFileSync(join(work, 'lib/db.php'), 'utf8')).toBe(FILES['lib/db.php']);
    expect(left()).toEqual([]);

    // Cut while the file was written: it holds the start of the original and its part is there. It is reported.
    const db = join(work, 'lib/db.php');
    const part = join(work, '.foker', `part-${createHash('sha256').update('lib/db.php').digest('hex')}`);
    for (const [half, whole] of [
      ['', FILES['lib/db.php']],
      ['<?p', FILES['lib/db.php']],
      ['old', 'old text: the original changed later'],
      ['x'.repeat(3_000_000), 'x'.repeat(3_000_001)],
    ] as const) {
      rmSync(db);
      writeFileSync(db, half, { mode: 0o444 });
      writeFileSync(part, whole);
      await expect(again()).rejects.toThrow(/lib.db\.php parece a medio copiar/);
      expect(readFileSync(db, 'utf8')).toBe(half);
      rmSync(db);
      await f.start();
      expect(readFileSync(db, 'utf8')).toBe(FILES['lib/db.php']);
      expect(left()).toEqual([]);
    }
    // The other way out of the message: without the part, the file stays as it is.
    writeFileSync(db, '<?p');
    writeFileSync(part, FILES['lib/db.php']);
    await expect(again()).rejects.toThrow(part);
    rmSync(part);
    await f.start();
    expect(readFileSync(db, 'utf8')).toBe('<?p');

    // A file in the place of a folder is named, and stays.
    rmSync(join(work, 'lib'), { recursive: true });
    writeFileSync(join(work, 'lib'), 'of a person');
    await expect(again()).rejects.toThrow(/Hay un archivo donde va la carpeta .*lib/);
    expect(readFileSync(join(work, 'lib'), 'utf8')).toBe('of a person');
    rmSync(join(work, 'lib'));
    await f.start();

    // A whole copy, or what a person wrote, stays.
    for (const [text, copied] of [
      [FILES['lib/db.php'], FILES['lib/db.php']],
      ['of a person', FILES['lib/db.php']],
      [`${'x'.repeat(3_000_000)}y`, 'x'.repeat(3_000_002)],
    ] as const) {
      writeFileSync(db, text);
      writeFileSync(part, copied);
      await again();
      expect(readFileSync(db, 'utf8')).toBe(text);
      expect(left()).toEqual([]);
    }

    // Cut before the file existed, with the part of a read-only original.
    rmSync(join(work, 'lib/db.php'));
    writeFileSync(part, '<?p', { mode: 0o444 });
    await again();
    expect(readFileSync(join(work, 'lib/db.php'), 'utf8')).toBe(FILES['lib/db.php']);
    expect(left()).toEqual([]);

    // A link of a person is not followed: neither the link nor what it names changes.
    if (process.platform !== 'win32') {
      const other = join(dirname(f.root), 'other.txt');
      writeFileSync(other, '<?p');
      rmSync(db);
      symlinkSync(other, db);
      writeFileSync(part, FILES['lib/db.php']);
      await again();
      expect(readlinkSync(db)).toBe(other);
      expect(readFileSync(other, 'utf8')).toBe('<?p');
      expect(left()).toEqual([]);
      rmSync(db);
      // What cannot be read could be a cut copy, so the start stops. (Root reads everything.)
      if (process.getuid?.() !== 0) {
        writeFileSync(db, '<?p', { mode: 0 });
        writeFileSync(part, FILES['lib/db.php']);
        await expect(again()).rejects.toThrow(/EACCES/);
        expect(existsSync(part)).toBe(true);
        rmSync(db);
        rmSync(part);
        await f.start();
        rmSync(db);
      }
      symlinkSync(other, part);
      await again();
      expect(readFileSync(other, 'utf8')).toBe('<?p');
      expect(readFileSync(db, 'utf8')).toBe(FILES['lib/db.php']);
      expect(left()).toEqual([]);
    }

    // Emptied by a person: there is no part, so it stays.
    writeFileSync(join(work, 'lib/db.php'), '');
    await again();
    expect(readFileSync(join(work, 'lib/db.php'), 'utf8')).toBe('');
  }, 60_000);

  it('a copy inside the repository of a parent folder gets its own history', async () => {
    const f = await planned();
    execFileSync('git', ['init', '-q'], { cwd: dirname(f.root) });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'parent'],
      { cwd: dirname(f.root) },
    );
    const work = await f.start();
    expect(execFileSync('git', ['log', '--format=%s'], { cwd: work, encoding: 'utf8' }).trim()).toBe(
      'Copy of the original project',
    );
  }, 60_000);
});
