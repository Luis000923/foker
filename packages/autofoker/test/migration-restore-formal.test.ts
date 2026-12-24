/** Counterexamples of formal/core/MigrationRestore.tla reproduced on the real restore. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildRequest,
  createCheckpoint,
  createPlan,
  migrationStatus,
  restoreCheckpoint,
  StateStore,
  startMigration,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
/** A started migration with its first increment finished: the files are the ones of CP-002. */
async function developed() {
  const base = mkdtempSync(join(tmpdir(), 'restore-formal-'));
  dirs.push(base);
  const root = join(base, 'app');
  mkdirSync(root);
  writeFileSync(join(root, 'index.php'), '<?php echo 1;');
  const plan = await createPlan(root, buildRequest('PHP a Laravel', {}));
  const { migration } = await startMigration(root, plan.id);
  const work = migration.workspace?.path as string;
  await createCheckpoint(root, plan.id, 'copied');
  writeFileSync(join(work, 'index.php'), '<?php echo 2;');
  const store = new StateStore(work);
  await store.update((state) => {
    const item = state.items.find((i) => i.id === migration.workspace?.items['M01']);
    if (item) item.status = 'done';
  });
  const folder = join(work, '.foker/autofoker/migrations', plan.id, 'checkpoints');
  return { root, work, id: plan.id, store, folder, journal: join(folder, 'restore.json') };
}

describe('restore (formal/core/MigrationRestore.tla)', () => {
  it('a restore cut before its tasks were written is still pending, and repeating it writes them once', async () => {
    const p = await developed();
    // The ledger cannot be written: the restore stops at the step of the tasks, as a cut there does.
    const ledger = join(p.work, '.foker/autofoker/state.json');
    const good = readFileSync(ledger, 'utf8');
    const full = JSON.parse(good);
    const last = { ...full.items[0], id: 'U999', title: 'the last one that fits', deps: [], status: 'pending' };
    writeFileSync(ledger, JSON.stringify({ ...full, items: [...full.items, last] }));
    await expect(restoreCheckpoint(p.root, p.id, 'CP-001')).rejects.toThrow();
    expect(existsSync(p.journal)).toBe(true);
    expect((await migrationStatus(p.root, p.id)).next).toBe('restore');
    writeFileSync(ledger, good);
    const result = await restoreCheckpoint(p.root, p.id, 'CP-001');
    expect(result).toMatchObject({ complete: true, undone: ['M01'] });
    expect(result.tasks).toHaveLength(1);
    const redo = (await p.store.load()).items.filter((i) => i.title.includes('redo M01'));
    expect(redo).toHaveLength(1);
    expect(existsSync(p.journal)).toBe(false);
  });

  it('a repeated restore saves again what the way back had lost', async () => {
    const p = await developed();
    const text = '<?php echo 2;';
    const hash = createHash('sha256').update(text).digest('hex');
    await createCheckpoint(p.root, p.id, 'developed');
    // The restore was cut after its journal, and the content of the state before it was lost meanwhile.
    writeFileSync(p.journal, JSON.stringify({ schema_version: 1, target: 'CP-001', saved: 'CP-002' }));
    rmSync(join(p.folder, 'content', hash.slice(0, 2), hash));
    expect((await restoreCheckpoint(p.root, p.id, 'CP-001')).complete).toBe(true);
    expect(readFileSync(join(p.work, 'index.php'), 'utf8')).toBe('<?php echo 1;');
    expect((await restoreCheckpoint(p.root, p.id, 'CP-002')).complete).toBe(true);
    expect(readFileSync(join(p.work, 'index.php'), 'utf8')).toBe(text);
  });

  it('a file whose state before the restore was lost is not replaced', async () => {
    const p = await developed();
    const hash = createHash('sha256').update('<?php echo 2;').digest('hex');
    await createCheckpoint(p.root, p.id, 'developed');
    writeFileSync(p.journal, JSON.stringify({ schema_version: 1, target: 'CP-001', saved: 'CP-002' }));
    rmSync(join(p.folder, 'content', hash.slice(0, 2), hash));
    writeFileSync(join(p.work, 'index.php'), '<?php echo 3;');
    const result = await restoreCheckpoint(p.root, p.id, 'CP-001');
    expect(result).toMatchObject({ complete: false, conflicts: ['index.php'] });
    expect(readFileSync(join(p.work, 'index.php'), 'utf8')).toBe('<?php echo 3;');
    expect(existsSync(p.journal)).toBe(false);
  });
});
