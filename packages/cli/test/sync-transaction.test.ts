import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, processStartTime } from '@foker/engine';
import { describe, expect, it } from 'vitest';
import { syncOrRestore } from '../src/commands/language.js';
import { runSync } from '../src/commands/sync.js';
import { main } from '../src/main.js';
import {
  placeExclusive,
  recoverSyncTransaction,
  renameWithRetry,
  SYNC_TX_DIR,
  type TxHooks,
} from '../src/sync-transaction.js';

type Config = Awaited<ReturnType<typeof loadConfig>>['config'];
const HOSTS = ['claude-code', 'opencode', 'antigravity', 'codex'] as const;
const posix = process.platform !== 'win32';

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'foker-tx-'));
  await writeFile(join(root, 'package.json'), '{"name":"x"}');
  return root;
}

async function withLanguage(root: string, language: 'es' | 'en'): Promise<Config> {
  const { config } = await loadConfig(root);
  return { ...config, integrations: { ...config.integrations, language } } as Config;
}

/** Every entry under root (files with content hash and mode, directories, links) for exact comparisons. */
async function snapshot(root: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(root, rel);
    if (entry.isSymbolicLink()) out[rel] = `link:${await readlink(abs)}`;
    else if (entry.isDirectory()) {
      out[`${rel}/`] = 'dir';
      Object.assign(out, await snapshot(root, rel));
    } else {
      // One descriptor for both the mode and the bytes: no stat-then-read race on the path.
      const handle = await open(abs, 'r');
      try {
        const mode = (await handle.stat()).mode & 0o777;
        out[rel] = `${createHash('sha256')
          .update(await handle.readFile())
          .digest('hex')}:${posix ? mode.toString(8) : ''}`;
      } finally {
        await handle.close();
      }
    }
  }
  return out;
}

const allPaths = async (root: string) => Object.keys(await snapshot(root));
async function expectNoLeftovers(root: string) {
  const paths = await allPaths(root);
  expect(
    paths.filter((p) => /\.(tmp|rst|old|new)$/.test(p) || p.includes('.foker/sync-tx') || p === '.foker/sync-tx/'),
  ).toEqual([]);
}
type LooseJournal = { version: number; state: string; txid: string; entries: Record<string, unknown>[] };
/** Rewrites the evidence of an interrupted sync the way Foker 0.1.6-beta.4 left it (journal version 1). */
async function asVersion1(root: string) {
  const file = join(root, SYNC_TX_DIR, 'journal.json');
  const journal = JSON.parse(await readFile(file, 'utf8'));
  await mkdir(join(root, SYNC_TX_DIR, journal.txid), { recursive: true });
  for (const [n, entry] of journal.entries.entries()) {
    const moved = entry.tomb as string | null;
    const attempted = moved !== null && existsSync(moved);
    const write = entry.newSha256 !== null;
    entry.tomb = write ? null : `${journal.txid}/${n}.del`;
    entry.bak = write && entry.existedBefore ? `${journal.txid}/${n}.bak` : null;
    if (entry.bak) {
      await writeFile(
        join(root, SYNC_TX_DIR, entry.bak),
        await readFile(attempted ? (moved as string) : entry.resolved),
      );
      if (attempted) await rm(moved as string);
    } else if (attempted) await rename(moved as string, join(root, SYNC_TX_DIR, entry.tomb));
  }
  await writeFile(file, JSON.stringify({ ...journal, version: 1 }));
}
const boom = new Error('injected failure');
const failAt = (n: number, key: 'beforeCommit' | 'beforeStage' = 'beforeCommit'): TxHooks => ({
  [key]: (i: number) => {
    if (i === n) throw boom;
  },
});

describe('runSync transaction (regression)', () => {
  it('a failing write leaves no partial sync state behind', async () => {
    const root = await project();
    // The manifest path is a non-empty directory: the manifest is the last write of the plan and cannot succeed.
    await mkdir(join(root, 'foker/sync-manifest.json'), { recursive: true });
    await writeFile(join(root, 'foker/sync-manifest.json/keep'), 'x');
    const before = await snapshot(root);
    await expect(runSync(root, { targets: 'claude-code,codex' })).rejects.toThrow();
    expect(await snapshot(root)).toEqual(before);
  });
});

describe('runSync transaction', () => {
  it('1: successful sync applies everything and leaves nothing behind', async () => {
    const root = await project();
    const result = await runSync(root, { targets: 'claude-code,codex' });
    expect(result.applied).toBe(true);
    expect(existsSync(join(root, 'foker/sync-manifest.json'))).toBe(true);
    await expectNoLeftovers(root);
    const again = await runSync(root, { targets: 'claude-code,codex', check: true });
    expect(again.plan.writes).toEqual([]);
  });

  it('2: staging failure changes nothing (first, middle and last stage)', async () => {
    for (const stage of [0, 5, 57]) {
      const root = await project();
      const before = await snapshot(root);
      await expect(runSync(root, { targets: 'claude-code', txHooks: failAt(stage, 'beforeStage') })).rejects.toBe(boom);
      expect(await snapshot(root)).toEqual(before);
    }
  });

  it('3/4/5/6: failure at an intermediate or the last write restores previous bytes and mode, removes new files and dirs', async () => {
    const root = await project();
    await runSync(root, { targets: 'claude-code,codex' });
    if (posix) await chmod(join(root, 'AGENTS.md'), 0o755);
    const settled = await snapshot(root);
    const config = await withLanguage(root, 'en');
    const planned = (await runSync(root, { targets: 'claude-code,codex', config, dryRun: true })).plan.writes.length;
    expect(planned).toBeGreaterThan(2);
    for (const at of [0, Math.floor(planned / 2), planned - 1]) {
      await expect(runSync(root, { targets: 'claude-code,codex', config, txHooks: failAt(at) })).rejects.toBe(boom);
      expect(await snapshot(root)).toEqual(settled);
    }
    // Same plan without failure: mode is preserved by the replacement.
    await runSync(root, { targets: 'claude-code,codex', config });
    if (posix) expect((await stat(join(root, 'AGENTS.md'))).mode & 0o777).toBe(0o755);
    await expectNoLeftovers(root);

    const fresh = await project();
    const empty = await snapshot(fresh);
    const total = (await runSync(fresh, { targets: 'claude-code,codex', dryRun: true })).plan.writes.length;
    await expect(runSync(fresh, { targets: 'claude-code,codex', txHooks: failAt(total - 1) })).rejects.toBe(boom);
    expect(await snapshot(fresh)).toEqual(empty); // created files and their directories are gone
  });

  it('7: user text outside managed blocks survives; a file changed externally mid-run is skipped (not overwritten) by rollback', async () => {
    const root = await project();
    await writeFile(join(root, 'AGENTS.md'), '# Mine\n\nuser text\n');
    await runSync(root, { targets: 'claude-code' });
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toContain('user text');
    const config = await withLanguage(root, 'en');
    await runSync(root, { targets: 'claude-code', config });
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toContain('user text');

    const back = await withLanguage(root, 'es');
    const before = await snapshot(root);
    const writes = (await runSync(root, { targets: 'claude-code', config: back, dryRun: true })).plan.writes;
    const victim = writes[0]?.path as string;
    const hooks: TxHooks = {
      afterCommit: async (i) => {
        if (i === 0) await writeFile(join(root, victim), 'EXTERNAL EDIT');
      },
      beforeCommit: (i) => {
        if (i === 2) throw boom;
      },
    };
    await expect(runSync(root, { targets: 'claude-code', config: back, txHooks: hooks })).rejects.toThrow(
      /injected failure.*no se restauraron.*/s,
    );
    expect(await readFile(join(root, victim), 'utf8')).toBe('EXTERNAL EDIT');
    const after = await snapshot(root);
    for (const [path, value] of Object.entries(before)) if (path !== victim) expect(after[path]).toBe(value);
    await expectNoLeftovers(root);
  });

  it('8: conflicts write nothing and keep the FKR-SYN-001 contract', async () => {
    const root = await project();
    await runSync(root, { targets: 'claude-code' });
    const file = join(root, '.claude/settings.json');
    const edited = JSON.parse(await readFile(file, 'utf8'));
    edited.language = 'hand-edited';
    await writeFile(file, JSON.stringify(edited));
    const before = await snapshot(root);
    const result = await runSync(root, { targets: 'claude-code', config: await withLanguage(root, 'en') });
    expect(result.applied).toBe(false);
    expect(result.plan.conflicts.map((c) => c.path)).toContain('.claude/settings.json');
    expect(await snapshot(root)).toEqual(before);
    // Same contract through the CLI: exit 1, nothing written, config untouched.
    const io = { stdout: () => {}, stderr: () => {}, isTTY: false, prompt: async () => '' };
    const cli = await project();
    const quiet = ['--skip-spec', '--skip-attribution', '--skip-git-hooks', '--targets', 'claude-code'];
    expect(await main(['init', '--language', 'es', '--cwd', cli, ...quiet], {}, io)).toBe(0);
    const settings = join(cli, '.claude/settings.json');
    await writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings, 'utf8')), language: 'mine' }));
    const cliBefore = await snapshot(cli);
    expect(await main(['language', 'en', '--project', '--cwd', cli], {}, io)).toBe(1);
    expect(await snapshot(cli)).toEqual(cliBefore);
  });

  it('9: dry-run and --check never touch the filesystem', async () => {
    const root = await project();
    const before = await snapshot(root);
    for (const mode of [{ dryRun: true }, { check: true }]) {
      const r = await runSync(root, { targets: 'claude-code', ...mode });
      expect(r.applied).toBe(false);
      expect(r.plan.writes.length).toBeGreaterThan(0);
    }
    expect(await snapshot(root)).toEqual(before);
    // An interrupted journal is not recovered by read-only modes either.
    await mkdir(join(root, SYNC_TX_DIR), { recursive: true });
    await writeFile(join(root, SYNC_TX_DIR, 'journal.json'), '{}');
    await runSync(root, { targets: 'claude-code', check: true });
    expect(existsSync(join(root, SYNC_TX_DIR, 'journal.json'))).toBe(true);
  });

  it('10: language change followed by a sync failure restores config and host files', async () => {
    const io = { stdout: () => {}, stderr: () => {}, isTTY: false, prompt: async () => '' };
    const root = await project();
    const quiet = ['--skip-spec', '--skip-attribution', '--skip-git-hooks', '--targets', 'claude-code,codex'];
    expect(await main(['init', '--language', 'es', '--cwd', root, ...quiet], {}, io)).toBe(0);
    const settled = await snapshot(root);
    const configFile = join(root, 'foker.config.yaml');
    const previous = await readFile(configFile, 'utf8');
    const next = previous.replace('language: es', 'language: en');
    expect(next).not.toBe(previous);
    // Mid-commit failure through the same helper `foker language` uses.
    await writeFile(configFile, next);
    const config = (await loadConfig(root)).config;
    await expect(
      syncOrRestore(
        () => runSync(root, { config, txHooks: failAt(1) }),
        () => writeFile(configFile, previous),
      ),
    ).rejects.toBe(boom);
    expect(await snapshot(root)).toEqual(settled);
    if (posix) {
      // End to end: an escaping symlink makes the real sync fail after the config was rewritten.
      const outside = join(await mkdtemp(join(tmpdir(), 'foker-out-')), 'target.md');
      await writeFile(outside, 'outside');
      await (await import('node:fs/promises')).rm(join(root, 'CLAUDE.md'));
      await symlink(outside, join(root, 'CLAUDE.md'));
      const state = await snapshot(root);
      expect(await main(['language', 'en', '--project', '--cwd', root], {}, io)).not.toBe(0);
      expect(await snapshot(root)).toEqual(state);
      expect(await readFile(outside, 'utf8')).toBe('outside');
    }
  });

  it('11: concurrent runs are serialized or refused; a changed baseline aborts with zero writes', async () => {
    const root = await project();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = runSync(root, {
      targets: 'claude-code',
      txHooks: {
        beforeCommit: async (i) => {
          if (i === 1) {
            entered();
            await gate;
          }
        },
      },
    });
    await started;
    await expect(runSync(root, { targets: 'claude-code' })).rejects.toMatchObject({ code: 'FKR-SYN-002' });
    release();
    expect((await first).applied).toBe(true);
    await expectNoLeftovers(root);
    expect((await runSync(root, { targets: 'claude-code', check: true })).plan.writes).toEqual([]);

    // Two real parallel runs on a fresh project: each either succeeds or is refused; the result is consistent.
    const other = await project();
    const results = await Promise.allSettled([
      runSync(other, { targets: 'codex' }),
      runSync(other, { targets: 'codex' }),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'FKR-SYN-002' });
    expect((await runSync(other, { targets: 'codex', check: true })).plan.writes).toEqual([]);
    await expectNoLeftovers(other);

    // File changed between planning and applying.
    const changed = await project();
    await runSync(changed, { targets: 'claude-code' });
    const config = await withLanguage(changed, 'en');
    const before = await snapshot(changed);
    const target = join(changed, 'AGENTS.md');
    const hooks: TxHooks = { afterLock: () => writeFile(target, 'edited after planning') };
    await expect(runSync(changed, { targets: 'claude-code', config, txHooks: hooks })).rejects.toMatchObject({
      code: 'FKR-SYN-001',
    });
    const after = await snapshot(changed);
    expect(await readFile(target, 'utf8')).toBe('edited after planning');
    for (const [path, value] of Object.entries(before)) if (path !== 'AGENTS.md') expect(after[path]).toBe(value);

    // File changed after staging: the run aborts and the external edit is kept.
    const late = await project();
    await runSync(late, { targets: 'claude-code' });
    const lateConfig = await withLanguage(late, 'en');
    const lateBefore = await snapshot(late);
    await expect(
      runSync(late, {
        targets: 'claude-code',
        config: lateConfig,
        txHooks: { afterStaged: () => writeFile(join(late, 'AGENTS.md'), 'late edit') },
      }),
    ).rejects.toMatchObject({ code: 'FKR-SYN-001' });
    expect(await readFile(join(late, 'AGENTS.md'), 'utf8')).toBe('late edit');
    const lateAfter = await snapshot(late);
    for (const [path, value] of Object.entries(lateBefore))
      if (path !== 'AGENTS.md') expect(lateAfter[path]).toBe(value);
    await expectNoLeftovers(late);
  });

  it('12/13: recovery after an interruption restores state, is idempotent and cleans everything', async () => {
    const root = await project();
    await runSync(root, { targets: 'claude-code' });
    const settled = await snapshot(root);
    const config = await withLanguage(root, 'en');
    // Simulate a crash: the failure happens mid-commit and the rollback itself cannot run.
    const last = (await runSync(root, { targets: 'claude-code', config, dryRun: true })).plan.writes.length - 1;
    const crash: TxHooks = {
      beforeCommit: (i) => {
        if (i === last) throw boom;
      },
      beforeRollback: () => {
        throw new Error('simulated kill');
      },
    };
    await expect(runSync(root, { targets: 'claude-code', config, txHooks: crash })).rejects.toMatchObject({
      code: 'FKR-SYN-002',
      cause: boom,
    });
    expect(existsSync(join(root, SYNC_TX_DIR, 'journal.json'))).toBe(true);
    expect(existsSync(join(root, SYNC_TX_DIR, 'lock'))).toBe(false); // lock directory released
    expect(await snapshot(root)).not.toEqual(settled);

    // A crash while recovering is safe: the journal stays and a second recovery finishes the job.
    let calls = 0;
    await expect(
      recoverSyncTransaction(root, {
        beforeRollback: () => {
          if (calls++ === 1) throw new Error('killed during recovery');
        },
      }),
    ).rejects.toMatchObject({ code: 'FKR-SYN-002' });
    expect((await recoverSyncTransaction(root)).recovered).toBe(true);
    expect(await snapshot(root)).toEqual(settled);
    expect((await recoverSyncTransaction(root)).recovered).toBe(false);
    await expectNoLeftovers(root);

    // A later sync recovers by itself and then proceeds; a dead lock owner is taken over.
    await expect(runSync(root, { targets: 'claude-code', config, txHooks: crash })).rejects.toBeTruthy();
    const dead = spawnSync(process.execPath, ['-e', '']).pid as number;
    await mkdir(join(root, SYNC_TX_DIR, 'lock'), { recursive: true });
    await writeFile(
      join(root, SYNC_TX_DIR, 'lock/owner.json'),
      JSON.stringify({ pid: dead, txid: 'x', startedAt: Date.now() }),
    );
    expect((await runSync(root, { targets: 'claude-code', config })).applied).toBe(true);
    await expectNoLeftovers(root);
    expect((await runSync(root, { targets: 'claude-code', config, check: true })).plan.writes).toEqual([]);
  });

  it('12b: recovery skips and reports files whose content differs from what the run wrote', async () => {
    const root = await project();
    await runSync(root, { targets: 'codex' });
    const config = await withLanguage(root, 'en');
    const writes = (await runSync(root, { targets: 'codex', config, dryRun: true })).plan.writes;
    const crash: TxHooks = {
      beforeCommit: (i) => {
        if (i === writes.length - 1) throw boom;
      },
      beforeRollback: () => {
        throw new Error('simulated kill');
      },
    };
    await expect(runSync(root, { targets: 'codex', config, txHooks: crash })).rejects.toBeTruthy();
    const first = writes[0]?.path as string;
    await writeFile(join(root, first), 'user edit after crash');
    const report = await recoverSyncTransaction(root);
    expect(report.external).toEqual([first]);
    expect(await readFile(join(root, first), 'utf8')).toBe('user edit after crash');
    await expectNoLeftovers(root);
  });

  it.each(HOSTS)('14: %s succeeds, and a mid-commit failure rolls back', async (host) => {
    const root = await project();
    const empty = await snapshot(root);
    const total = (await runSync(root, { targets: host, dryRun: true })).plan.writes.length;
    await expect(runSync(root, { targets: host, txHooks: failAt(Math.floor(total / 2)) })).rejects.toBe(boom);
    expect(await snapshot(root)).toEqual(empty);
    expect((await runSync(root, { targets: host })).applied).toBe(true);
    const settled = await snapshot(root);
    const config = await withLanguage(root, 'en');
    const changes = (await runSync(root, { targets: host, config, dryRun: true })).plan.writes.length;
    expect(changes).toBeGreaterThan(0);
    await expect(runSync(root, { targets: host, config, txHooks: failAt(changes - 1) })).rejects.toBe(boom);
    expect(await snapshot(root)).toEqual(settled);
    await runSync(root, { targets: host, config });
    await expectNoLeftovers(root);
  });

  it.skipIf(!posix)('15: in-root symlinks are written through and kept; escaping ones are refused', async () => {
    const root = await project();
    await writeFile(join(root, 'real.md'), '# mine\n');
    await symlink('real.md', join(root, 'CLAUDE.md'));
    await runSync(root, { targets: 'claude-code' });
    expect((await lstat(join(root, 'CLAUDE.md'))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(root, 'real.md'), 'utf8')).toContain('# mine');
    expect(await readFile(join(root, 'real.md'), 'utf8')).toContain('foker');
    await expectNoLeftovers(root);

    const outer = await mkdtemp(join(tmpdir(), 'foker-out-'));
    const outside = join(outer, 'secret.md');
    await writeFile(outside, 'outside');
    const bad = await project();
    await symlink(outside, join(bad, 'CLAUDE.md'));
    const before = await snapshot(bad);
    await expect(runSync(bad, { targets: 'claude-code' })).rejects.toThrow(/enlace simbólico/);
    expect(await snapshot(bad)).toEqual(before);
    expect(await readFile(outside, 'utf8')).toBe('outside');

    // A directory symlinked outside the root is refused as well.
    const dirBad = await project();
    await symlink(outer, join(dirBad, '.claude'));
    await expect(runSync(dirBad, { targets: 'claude-code' })).rejects.toThrow();
    expect(await readdir(outer)).toEqual(['secret.md']);
  });
  it('16: cleanup order: the outcome first, then the leftovers; interruption at each step is recoverable', async () => {
    const root = await project();
    await runSync(root, { targets: 'claude-code' });
    const settled = await snapshot(root);
    const config = await withLanguage(root, 'en');

    // Interrupted after the commit point: the sync is committed, the next run removes the leftovers.
    await runSync(root, {
      targets: 'claude-code',
      config,
      txHooks: {
        cleanupStep: (step) => {
          if (step === 'backups') throw new Error('killed while removing backups');
        },
      },
    });
    const committed = Object.fromEntries(
      Object.entries(await snapshot(root)).filter(([path]) => !path.startsWith('.foker') && !path.endsWith('.old')),
    );
    expect(committed).not.toEqual(settled);
    expect(JSON.parse(await readFile(join(root, SYNC_TX_DIR, 'journal.json'), 'utf8')).state).toBe('committed');
    expect((await allPaths(root)).some((p) => p.endsWith('.old'))).toBe(true);
    expect((await runSync(root, { targets: 'claude-code', config })).plan.writes).toEqual([]);
    expect(await snapshot(root)).toEqual(committed);
    await expectNoLeftovers(root);

    // Interrupted before the commit point (journal still present): the whole sync is rolled back by recovery.
    const back = await withLanguage(root, 'es');
    const failJournal: TxHooks = {
      cleanupStep: (step) => {
        if (step === 'journal') throw new Error('killed before the commit point');
      },
      beforeRollback: () => {
        throw new Error('killed during rollback');
      },
    };
    await expect(runSync(root, { targets: 'claude-code', config: back, txHooks: failJournal })).rejects.toBeTruthy();
    expect(existsSync(join(root, SYNC_TX_DIR, 'journal.json'))).toBe(true);
    expect((await recoverSyncTransaction(root)).recovered).toBe(true);
    expect(await snapshot(root)).toEqual(committed);
    await expectNoLeftovers(root);
  });

  it('17: a failure while staging never restores or deletes targets; a staging journal is cleanup-only', async () => {
    const root = await project();
    const writes = (await runSync(root, { targets: 'codex', dryRun: true })).plan.writes;
    const victim = writes.find((w) => w.path === 'AGENTS.md');
    expect(victim).toBeDefined();
    const plant = async () => writeFile(join(root, 'AGENTS.md'), victim?.content as string);
    const index = writes.findIndex((w) => w.path === 'AGENTS.md');

    // Failure while staging, with a byte-identical file created externally meanwhile.
    await expect(
      runSync(root, {
        targets: 'codex',
        txHooks: {
          beforeStage: async (i) => {
            if (i === index) {
              await plant();
              throw boom;
            }
          },
        },
      }),
    ).rejects.toBe(boom);
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe(victim?.content);
    expect((await allPaths(root)).filter((p) => p.endsWith('.tmp') || p.includes('.foker'))).toEqual([]);
    await rm(join(root, 'AGENTS.md'));

    // Interrupted while still staging: recovery removes temporaries and keeps the planted file.
    await expect(
      runSync(root, {
        targets: 'codex',
        txHooks: {
          beforeStage: async (i) => {
            if (i === index) {
              await plant();
              throw boom;
            }
          },
          cleanupStep: (step) => {
            if (step === 'journal') throw new Error('killed');
          },
        },
      }),
    ).rejects.toBeTruthy();
    expect(existsSync(join(root, SYNC_TX_DIR, 'journal.json'))).toBe(true);
    expect((await recoverSyncTransaction(root)).recovered).toBe(true);
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe(victim?.content);
    await expectNoLeftovers(root);
  });

  it('18: a recovery that must leave externally changed files fails once with FKR-SYN-002, then the next run proceeds', async () => {
    const root = await project();
    await runSync(root, { targets: 'codex' });
    const config = await withLanguage(root, 'en');
    const writes = (await runSync(root, { targets: 'codex', config, dryRun: true })).plan.writes;
    const crash: TxHooks = {
      beforeCommit: (i) => {
        if (i === writes.length - 1) throw boom;
      },
      beforeRollback: () => {
        throw new Error('simulated kill');
      },
    };
    await expect(runSync(root, { targets: 'codex', config, txHooks: crash })).rejects.toBeTruthy();
    const first = writes[0]?.path as string;
    await writeFile(join(root, first), 'edited after the crash');
    await expect(runSync(root, { targets: 'codex', config })).rejects.toMatchObject({ code: 'FKR-SYN-002' });
    expect(existsSync(join(root, SYNC_TX_DIR))).toBe(false); // journal and backups are gone
    expect(await readFile(join(root, first), 'utf8')).toBe('edited after the crash');
    // The edited file is now a managed file changed by hand: sync reports a conflict instead of crashing.
    const next = await runSync(root, { targets: 'codex', config, force: true });
    expect(next.applied).toBe(true);
    await expectNoLeftovers(root);
  });

  it('19: each target is compared right before its own replacement', async () => {
    const root = await project();
    await runSync(root, { targets: 'claude-code' });
    const config = await withLanguage(root, 'en');
    const writes = (await runSync(root, { targets: 'claude-code', config, dryRun: true })).plan.writes;
    expect(writes.length).toBeGreaterThanOrEqual(3);
    const before = await snapshot(root);
    const late = writes[2]?.path as string;
    await expect(
      runSync(root, {
        targets: 'claude-code',
        config,
        txHooks: {
          afterCommit: async (i) => {
            if (i === 0) await writeFile(join(root, late), 'changed mid-commit');
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'FKR-SYN-001' });
    const after = await snapshot(root);
    expect(await readFile(join(root, late), 'utf8')).toBe('changed mid-commit');
    for (const [path, value] of Object.entries(before)) if (path !== late) expect(after[path]).toBe(value);
    await expectNoLeftovers(root);
  });

  it('a live owner keeps the sync lock however old it is', async () => {
    const root = await project();
    const lock = join(root, SYNC_TX_DIR, 'lock');
    await mkdir(lock, { recursive: true });
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, txid: 'old', startedAt: Date.now() - 7200000 }),
    );
    await expect(runSync(root, { targets: 'codex' })).rejects.toMatchObject({ code: 'FKR-SYN-002' });
  });

  it('a sync lock whose pid now belongs to another process is taken over', async (ctx) => {
    const start = processStartTime(process.pid);
    if (start === null) return ctx.skip();
    const root = await project();
    const lock = join(root, SYNC_TX_DIR, 'lock');
    await mkdir(lock, { recursive: true });
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, txid: 'old', startedAt: Date.now(), start_time: `${start}0` }),
    );
    await runSync(root, { targets: 'codex' });
    expect(existsSync(lock)).toBe(false);
  });

  it('the lock is a complete file that names its owner', async () => {
    const root = await project();
    let owner: Record<string, unknown> = {};
    await runSync(root, {
      targets: 'codex',
      txHooks: {
        afterLock: async () => {
          owner = JSON.parse(await readFile(join(root, SYNC_TX_DIR, 'lock'), 'utf8'));
        },
      },
    });
    expect(owner).toMatchObject({ schema: 'foker.lock/1', pid: process.pid });
    for (const key of ['host', 'start_time', 'boot_id']) expect(owner).toHaveProperty(key);
    await expectNoLeftovers(root);
  });

  it('the cleanup of one sync leaves the files of a live contender alone', async () => {
    const root = await project();
    const txdir = join(root, SYNC_TX_DIR);
    const temporary = join(txdir, 'lock.01234567-89ab-cdef-0123-456789abcdef.tmp');
    const staged = join(txdir, 'lock.stale.0123456789ab'); // a contender of 0.1.6-beta.7 or older
    const dead = spawnSync(process.execPath, ['-e', '']).pid as number;
    const owner = (pid: number) => ({ schema: 'foker.lock/1', token: 't', pid, host: hostname(), boot_id: null });
    await mkdir(staged, { recursive: true });
    await writeFile(join(staged, 'owner.json'), JSON.stringify({ pid: process.pid, txid: 'a', startedAt: 1 }));
    await writeFile(temporary, JSON.stringify(owner(process.pid)));
    await runSync(root, { targets: 'codex' });
    expect(JSON.parse(await readFile(temporary, 'utf8'))).toMatchObject({ pid: process.pid });
    expect(JSON.parse(await readFile(join(staged, 'owner.json'), 'utf8'))).toMatchObject({ pid: process.pid });
    // The same files of a process that ended are removed.
    await writeFile(temporary, JSON.stringify(owner(dead)));
    await writeFile(join(staged, 'owner.json'), JSON.stringify({ pid: dead, txid: 'a', startedAt: 1 }));
    await runSync(root, { targets: 'codex', config: await withLanguage(root, 'en') });
    await expectNoLeftovers(root);
  });

  it('a folder that another sync removes meanwhile is made again, whatever the system answers', async () => {
    // macOS answers EINVAL, not ENOENT, for a file created in a folder that is being removed.
    for (const code of ['ENOENT', 'EINVAL']) {
      const root = await project();
      let calls = 0;
      const beforeLock = async (txdir: string) => {
        if (calls++ > 0) return;
        await rm(txdir, { recursive: true });
        throw Object.assign(new Error(code), { code });
      };
      expect((await runSync(root, { targets: 'codex', txHooks: { beforeLock } })).applied).toBe(true);
      expect(calls).toBe(2);
      await expectNoLeftovers(root);
    }
  });

  it('an error of the system in a folder that did not change is not taken for another sync', async () => {
    const root = await project();
    const failure = Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' });
    const beforeLock = () => Promise.reject(failure);
    await expect(runSync(root, { targets: 'codex', txHooks: { beforeLock } })).rejects.toBe(failure);
    await expectNoLeftovers(root);
  });

  it('processes that sync the same project at once never overlap, fail with an unknown error or leave a lock', async () => {
    const dist = fileURLToPath(new URL('../dist/sync-transaction.js', import.meta.url));
    expect(existsSync(dist), 'run `pnpm build` first').toBe(true);
    const scratch = await mkdtemp(join(tmpdir(), 'foker-race-'));
    const root = join(scratch, 'project');
    await mkdir(root);
    const script = join(scratch, 'child.mjs');
    await writeFile(
      script,
      `import { rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const [, , root, marker, dist] = process.argv;
const { applySyncTransaction } = await import(pathToFileURL(dist).href);
const counts = { applied: 0, busy: 0, overlap: 0, other: [] };
for (const end = Date.now() + 3000; Date.now() < end; ) {
  let mine = false;
  const afterLock = async () => {
    await writeFile(marker, '', { flag: 'wx' }).then(() => { mine = true; }, () => { counts.overlap++; });
  };
  const leave = async () => { if (mine) await rm(marker, { force: true }); mine = false; };
  const writes = ['a.txt', 'dir/b.txt'].map((path) => ({ path, content: String(process.pid) }));
  try {
    await applySyncTransaction(root, writes, new Map(), { afterLock, afterCommitPoint: leave });
    counts.applied++;
  } catch (error) {
    if (error.code === 'FKR-SYN-002') counts.busy++;
    else counts.other.push(String(error.message));
  }
  await leave();
}
console.log(JSON.stringify(counts));
`,
    );
    const results = await Promise.all(
      Array.from(
        { length: 4 },
        () =>
          new Promise<{ applied: number; busy: number; overlap: number; other: string[] }>((resolve, reject) => {
            execFile(process.execPath, [script, root, join(scratch, 'inside'), dist], (error, stdout) =>
              error ? reject(error) : resolve(JSON.parse(stdout)),
            );
          }),
      ),
    );
    const total = (key: 'applied' | 'busy' | 'overlap') => results.reduce((sum, result) => sum + result[key], 0);
    expect(results.flatMap((result) => result.other)).toEqual([]);
    expect(total('overlap')).toBe(0);
    expect(total('applied')).toBeGreaterThan(1);
    expect(total('busy')).toBeGreaterThan(0);
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe(await readFile(join(root, 'dir/b.txt'), 'utf8'));
    expect((await readdir(root)).sort()).toEqual(['a.txt', 'dir']);
  }, 60_000);

  it('20: the lock is atomic: contenders never overlap, a half-created lock is not stolen, a dead one is', async () => {
    const root = await project();
    let active = 0;
    let max = 0;
    const hooks: TxHooks = {
      afterLock: async () => {
        active++;
        max = Math.max(max, active);
        await new Promise((r) => setTimeout(r, 40));
        active--;
      },
    };
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => runSync(root, { targets: 'codex', txHooks: hooks })),
    );
    expect(max).toBe(1);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'FKR-SYN-002' });

    const other = await project();
    await runSync(other, { targets: 'codex' });
    const config = await withLanguage(other, 'en');
    const lock = join(other, SYNC_TX_DIR, 'lock');
    await mkdir(lock, { recursive: true }); // no owner.json yet: another process is still creating it
    await expect(runSync(other, { targets: 'codex', config })).rejects.toMatchObject({ code: 'FKR-SYN-002' });
    expect(existsSync(lock)).toBe(true);
    const old = new Date(Date.now() - 120_000);
    await utimes(lock, old, old); // abandoned half-created lock
    expect((await runSync(other, { targets: 'codex', config })).applied).toBe(true);
    await expectNoLeftovers(other);

    // A lock owned by a live process (this one) is never taken over.
    await mkdir(lock, { recursive: true });
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, txid: 'live', startedAt: Date.now() }),
    );
    await expect(runSync(other, { targets: 'codex', config: await withLanguage(other, 'es') })).rejects.toMatchObject({
      code: 'FKR-SYN-002',
    });
    expect(existsSync(lock)).toBe(true);
  });
  it('21: recovery only touches entries with filesystem evidence of an attempt (temp gone / tombstone present)', async () => {
    const root = await project();
    await runSync(root, { targets: 'claude-code,codex' });
    const settled = await snapshot(root);
    const writes = (await runSync(root, { targets: 'codex', dryRun: true })).plan.writes;
    const lastDelete = writes.map((w) => w.content).lastIndexOf(null);
    const manifest = writes.findIndex((w) => w.path === 'foker/sync-manifest.json');
    expect(lastDelete).toBeGreaterThan(1);
    expect(manifest).toBeGreaterThan(lastDelete);
    const crash: TxHooks = {
      beforeCommit: (i) => {
        if (i === 1) throw boom; // entry 0 was attempted, entries 1.. were not
      },
      beforeRollback: () => {
        throw new Error('simulated kill');
      },
    };
    await expect(runSync(root, { targets: 'codex', txHooks: crash })).rejects.toBeTruthy();
    // Independent writers act on later entries: one removes a file the plan would delete, the others write
    // exactly the content the plan would have produced.
    const gone = writes[lastDelete]?.path as string;
    await rm(join(root, gone));
    const planted = new Map<string, string>();
    for (const i of [manifest]) {
      const w = writes[i] as { path: string; content: string | Uint8Array | null };
      planted.set(w.path, String(w.content));
      await writeFile(join(root, w.path), String(w.content));
    }
    const report = await recoverSyncTransaction(root);
    expect(report.recovered).toBe(true);
    expect(report.external).toEqual([]);
    const after = await snapshot(root);
    expect(existsSync(join(root, gone))).toBe(false);
    for (const [path, content] of planted) expect(await readFile(join(root, path), 'utf8')).toBe(content);
    // Entry 0 (a delete) was rolled back from its tombstone; every other untouched path equals the old state.
    expect(existsSync(join(root, writes[0]?.path as string))).toBe(true);
    for (const [path, value] of Object.entries(settled))
      if (path !== gone && !planted.has(path)) expect(after[path]).toBe(value);
    await expectNoLeftovers(root);
  });

  it('22: a takeover of an old lock directory never displaces a lock that became live after the staleness decision', async () => {
    const root = await project();
    await runSync(root, { targets: 'codex' });
    const config = await withLanguage(root, 'en');
    const dead = spawnSync(process.execPath, ['-e', '']).pid as number;
    const lock = join(root, SYNC_TX_DIR, 'lock');
    const owner = (txid: string, pid: number) => JSON.stringify({ pid, txid, startedAt: Date.now() });
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'owner.json'), owner('stale-tx', dead));
    const hooks: TxHooks = {
      // Interleaving: another process takes the stale lock over and a new owner acquires it.
      beforeLegacyRemoval: async () => {
        await rm(lock, { recursive: true });
        await mkdir(lock);
        await writeFile(join(lock, 'owner.json'), owner('live-tx', process.pid));
      },
    };
    await expect(runSync(root, { targets: 'codex', config, txHooks: hooks })).rejects.toMatchObject({
      code: 'FKR-SYN-002',
    });
    expect(JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')).txid).toBe('live-tx');
    expect(await readdir(join(root, SYNC_TX_DIR))).toEqual(['lock']);
  });

  it('23: a present but unreadable journal is never discarded', async () => {
    const root = await project();
    await runSync(root, { targets: 'codex' });
    const config = await withLanguage(root, 'en');
    const txdir = join(root, SYNC_TX_DIR);
    for (const corrupt of ['{not json', '{"version":2,"entries":[]}']) {
      await mkdir(join(txdir, 'abc'), { recursive: true });
      await writeFile(join(txdir, 'abc/0.bak'), 'precious');
      await writeFile(join(txdir, 'journal.json'), corrupt);
      const before = await snapshot(root);
      await expect(runSync(root, { targets: 'codex', config })).rejects.toThrow(/ilegible/);
      expect(await snapshot(root)).toEqual(before);
      expect(await readFile(join(txdir, 'journal.json'), 'utf8')).toBe(corrupt);
      await rm(txdir, { recursive: true });
    }
    // A read error (journal path is a directory) behaves the same.
    await mkdir(join(txdir, 'journal.json'), { recursive: true });
    await writeFile(join(txdir, 'journal.json/keep'), 'x');
    await expect(runSync(root, { targets: 'codex', config })).rejects.toMatchObject({ code: 'FKR-SYN-002' });
    expect(existsSync(join(txdir, 'journal.json/keep'))).toBe(true);
  });
  it('24: evidence survives until the journal is gone (interrupted recovery, interrupted in-process rollback)', async () => {
    for (const mode of ['recovery', 'rollback'] as const) {
      const root = await project();
      await runSync(root, { targets: 'claude-code,codex' });
      const writes = (await runSync(root, { targets: 'codex', dryRun: true })).plan.writes;
      const manifest = writes.find((w) => w.path === 'foker/sync-manifest.json');
      const stop = (step: string) => {
        if (step === 'journal') throw new Error('killed before the journal was removed');
      };
      const failAtOne = (i: number) => {
        if (i === 1) throw boom;
      };
      if (mode === 'recovery') {
        await expect(
          runSync(root, {
            targets: 'codex',
            txHooks: {
              beforeCommit: failAtOne,
              beforeRollback: () => {
                throw new Error('simulated kill');
              },
            },
          }),
        ).rejects.toBeTruthy();
        await expect(recoverSyncTransaction(root, { cleanupStep: stop })).rejects.toThrow(/killed/);
      } else {
        await expect(
          runSync(root, { targets: 'codex', txHooks: { beforeCommit: failAtOne, cleanupStep: stop } }),
        ).rejects.toThrow(/killed/);
      }
      expect(existsSync(join(root, SYNC_TX_DIR, 'journal.json'))).toBe(true);
      // An unattempted target is now independently changed to exactly the planned content.
      await writeFile(join(root, 'foker/sync-manifest.json'), String(manifest?.content));
      const report = await recoverSyncTransaction(root);
      expect(report.recovered).toBe(true);
      expect(report.external).toEqual([]);
      expect(await readFile(join(root, 'foker/sync-manifest.json'), 'utf8')).toBe(String(manifest?.content));
      expect(existsSync(join(root, writes[0]?.path as string))).toBe(true);
      await expectNoLeftovers(root);
    }
  });

  it.each([1, 2])(
    '25: malformed journals (version %i) are rejected as a whole and preserved byte for byte',
    async (version) => {
      const entry = (j: LooseJournal, n: number) => j.entries[n] as Record<string, unknown>;
      const mutations: Record<string, (j: LooseJournal) => void> = {
        'missing tmp': (j) => {
          entry(j, 0)['tmp'] = null;
        },
        'missing hash': (j) => {
          delete entry(j, 0)['newSha256'];
        },
        'short hash': (j) => {
          entry(j, 0)['newSha256'] = 'abc';
        },
        'wrong type': (j) => {
          entry(j, 0)['mode'] = 'rw';
        },
        'path escape': (j) => {
          entry(j, 0)['path'] = '../x';
        },
        'absolute path': (j) => {
          entry(j, 0)['path'] = '/etc/passwd';
        },
        'resolved outside root': (j) => {
          entry(j, 0)['resolved'] = join(tmpdir(), 'elsewhere.txt');
        },
        'tmp not a sibling': (j) => {
          entry(j, 0)['tmp'] = join(tmpdir(), 'x.tmp');
        },
        'bad state': (j) => {
          j.state = 'weird';
        },
        'bad txid': (j) => {
          j.txid = '../..';
        },
        'bad version': (j) => {
          j.version = 3;
        },
        'duplicate path': (j) => {
          entry(j, 1)['path'] = entry(j, 0)['path'];
        },
        'empty entries': (j) => {
          j.entries = [];
        },
        'tombstone of another name': (j) => {
          entry(j, 0)['tomb'] = `${j.txid}/9.del`;
        },
        'existing file without a copy of its content': (j) => {
          if (j.version === 1) entry(j, 0)['bak'] = null;
          else entry(j, 0)['tomb'] = null;
        },
        'created dir outside root': (j) => {
          entry(j, 0)['createdDirs'] = [tmpdir()];
        },
      };
      const root = await project();
      await runSync(root, { targets: 'claude-code' });
      const config = await withLanguage(root, 'en');
      await expect(
        runSync(root, {
          targets: 'claude-code',
          config,
          txHooks: {
            beforeCommit: (i) => {
              if (i === 2) throw boom;
            },
            beforeRollback: () => {
              throw new Error('simulated kill');
            },
          },
        }),
      ).rejects.toBeTruthy();
      if (version === 1) await asVersion1(root);
      const journalFile = join(root, SYNC_TX_DIR, 'journal.json');
      const original = JSON.parse(await readFile(journalFile, 'utf8'));
      expect(original.version).toBe(version);
      for (const [name, mutate] of Object.entries(mutations)) {
        const journal = structuredClone(original);
        mutate(journal);
        const text = JSON.stringify(journal);
        await writeFile(journalFile, text);
        const before = await snapshot(root);
        await expect(recoverSyncTransaction(root), name).rejects.toMatchObject({ code: 'FKR-SYN-002' });
        await expect(runSync(root, { targets: 'claude-code', config }), name).rejects.toMatchObject({
          code: 'FKR-SYN-002',
        });
        expect(await readFile(journalFile, 'utf8'), name).toBe(text);
        expect(await snapshot(root), name).toEqual(before);
      }
      // The untouched journal is still valid and recoverable.
      await writeFile(journalFile, JSON.stringify(original));
      expect((await recoverSyncTransaction(root)).recovered).toBe(true);
      await expectNoLeftovers(root);
    },
  );
  it.skipIf(!posix)(
    '26: a hostile journal cannot make recovery touch files outside the root or unrelated names',
    async () => {
      const root = await project();
      await runSync(root, { targets: 'claude-code' });
      const config = await withLanguage(root, 'en');
      await expect(
        runSync(root, {
          targets: 'claude-code',
          config,
          txHooks: {
            beforeCommit: (i) => {
              if (i === 2) throw boom;
            },
            beforeRollback: () => {
              throw new Error('simulated kill');
            },
          },
        }),
      ).rejects.toBeTruthy();
      const journalFile = join(root, SYNC_TX_DIR, 'journal.json');
      const original = JSON.parse(await readFile(journalFile, 'utf8'));
      const outside = await mkdtemp(join(tmpdir(), 'foker-outside-'));
      const victim = join(outside, 'a.md');
      await writeFile(victim, 'external content');
      await symlink(outside, join(root, 'evil'));
      await writeFile(join(root, 'unrelated.foo.tmp'), 'keep me');
      await writeFile(join(root, 'other-file.md'), 'other');
      const digest = (text: string) => createHash('sha256').update(text).digest('hex');
      const forged = (patch: Record<string, unknown>) => {
        const journal = structuredClone(original);
        journal.entries[0] = { ...journal.entries[0], ...patch };
        return JSON.stringify(journal);
      };
      const exact = (resolved: string) => `${resolved}.${original.txid}.0.tmp`;
      const cases: Record<string, string> = {
        'path through an in-project symlink to an external dir (resolved inside)': forged({
          path: 'evil/a.md',
          resolved: join(root, 'evil/a.md'),
          existedBefore: false,
          mode: null,
          prevSha256: null,
          newSha256: digest('external content'),
          bak: null,
          tmp: exact(join(root, 'evil/a.md')),
          createdDirs: [],
        }),
        'resolved points at the external file itself': forged({
          path: 'evil/a.md',
          resolved: victim,
          existedBefore: false,
          mode: null,
          prevSha256: null,
          newSha256: digest('external content'),
          bak: null,
          tmp: exact(victim),
          createdDirs: [],
        }),
        'unrelated sibling named like a temporary': forged({
          tmp: `${join(root, original.entries[0].path)}.foo.tmp`,
        }),
        'unrelated file named by the derived pattern of another target': forged({
          resolved: join(root, 'other-file.md'),
          tmp: exact(join(root, 'other-file.md')),
        }),
        'resolved differs from the recomputed target': forged({ resolved: join(root, 'other-file.md') }),
      };
      for (const [name, text] of Object.entries(cases)) {
        await writeFile(journalFile, text);
        const before = await snapshot(root);
        await expect(recoverSyncTransaction(root), name).rejects.toMatchObject({ code: 'FKR-SYN-002' });
        expect(await readFile(journalFile, 'utf8'), name).toBe(text);
        expect(await snapshot(root), name).toEqual(before);
        expect(await readFile(victim, 'utf8')).toBe('external content');
        expect(await readFile(join(root, 'unrelated.foo.tmp'), 'utf8')).toBe('keep me');
        expect(await readFile(join(root, 'other-file.md'), 'utf8')).toBe('other');
      }
      // The genuine journal still recovers and temporary names are the exact derived strings.
      for (const [n, entry] of original.entries.entries())
        if (entry.tmp) expect(entry.tmp).toBe(`${entry.resolved}.${original.txid}.${n}.tmp`);
      await writeFile(journalFile, JSON.stringify(original));
      expect((await recoverSyncTransaction(root)).recovered).toBe(true);
    },
  );
  it.skipIf(!posix)('27: journal-free cleanup deletes only genuine transaction artifacts', async () => {
    const root = await project();
    await runSync(root, { targets: 'codex' });
    const config = await withLanguage(root, 'en');
    const txdir = join(root, SYNC_TX_DIR);
    const outside = await mkdtemp(join(tmpdir(), 'foker-outside-'));
    await writeFile(join(outside, 'precious.txt'), 'precious');
    const plant = async () => {
      await mkdir(txdir, { recursive: true });
      await writeFile(join(txdir, 'notes.txt'), 'user file');
      await mkdir(join(txdir, 'my-dir'), { recursive: true });
      await writeFile(join(txdir, 'my-dir/keep'), 'x');
      await symlink(outside, join(txdir, 'link-to-outside'));
      await symlink(outside, join(txdir, 'mkq0abcd-00000000')); // txid-shaped name, but a symlink
      await mkdir(join(txdir, 'mkq0abcd-11111111')); // txid-shaped, but holds a foreign file
      await writeFile(join(txdir, 'mkq0abcd-11111111/user.txt'), 'foreign');
    };
    await plant();
    await mkdir(join(txdir, 'mkq0abcd-22222222')); // genuine orphan
    await writeFile(join(txdir, 'mkq0abcd-22222222/0.bak'), 'old');
    await writeFile(join(txdir, 'mkq0abcd-22222222/1.del'), 'old');
    const old = new Date(Date.now() - 120_000);
    for (const name of ['lock.stale.0123456789ab', 'lock.takeover']) {
      await mkdir(join(txdir, name));
      await utimes(join(txdir, name), old, old);
    }
    const survivors = async () => (await readdir(txdir)).sort();
    const expected = ['link-to-outside', 'mkq0abcd-00000000', 'mkq0abcd-11111111', 'my-dir', 'notes.txt'];
    expect((await recoverSyncTransaction(root)).recovered).toBe(false);
    expect(await survivors()).toEqual(expected);
    expect((await runSync(root, { targets: 'codex', config })).applied).toBe(true);
    expect(await survivors()).toEqual(expected);
    expect(await readFile(join(outside, 'precious.txt'), 'utf8')).toBe('precious');
    expect(await readFile(join(txdir, 'notes.txt'), 'utf8')).toBe('user file');
    expect(await readFile(join(txdir, 'mkq0abcd-11111111/user.txt'), 'utf8')).toBe('foreign');
  });
  it.each([1, 2])(
    '28: a kill in the middle of a restore (journal version %i) is recovered to the previous content',
    async (version) => {
      const root = await project();
      await runSync(root, { targets: 'claude-code' });
      const settled = await snapshot(root);
      const config = await withLanguage(root, 'en');
      const killed = { beforeRestore: () => Promise.reject(new Error('killed before the previous content was back')) };
      await expect(
        runSync(root, {
          targets: 'claude-code',
          config,
          txHooks: {
            beforeCommit: (i) => {
              if (i === 2) throw boom;
            },
            beforeRollback: () => {
              throw new Error('simulated kill');
            },
          },
        }),
      ).rejects.toBeTruthy();
      if (version === 1) await asVersion1(root);
      for (let kills = 0; kills < 2; kills++) {
        await expect(recoverSyncTransaction(root, killed)).rejects.toMatchObject({ code: 'FKR-SYN-002' });
        expect((await allPaths(root)).filter((p) => p.endsWith('.new')).length).toBeGreaterThan(0);
        expect(existsSync(join(root, SYNC_TX_DIR, 'journal.json'))).toBe(true);
      }
      expect(await recoverSyncTransaction(root)).toEqual({ recovered: true, external: [], preserved: [] });
      expect(await snapshot(root)).toEqual(settled);
      await expectNoLeftovers(root);
    },
  );
  it.skipIf(!posix)('29: a symlink swapped before its delete commit is not moved or deleted', async () => {
    for (const kind of ['regular file', 'different symlink'] as const) {
      const root = await project();
      await runSync(root, { targets: 'claude-code,codex' });
      // `.mcp.json` becomes a symlink the sync will want to delete (claude-code is dropped from the targets).
      const real = join(root, 'real-mcp.json');
      await writeFile(real, await readFile(join(root, '.mcp.json'), 'utf8'));
      await rm(join(root, '.mcp.json'));
      await symlink('real-mcp.json', join(root, '.mcp.json'));
      await runSync(root, { targets: 'claude-code,codex' }); // re-baseline the manifest
      const writes = (await runSync(root, { targets: 'codex', dryRun: true })).plan.writes;
      const index = writes.findIndex((w) => w.path === '.mcp.json' && w.content === null);
      expect(index).toBeGreaterThanOrEqual(0);
      const before = await snapshot(root);
      const swap = async () => {
        await rm(join(root, '.mcp.json'));
        if (kind === 'regular file') await writeFile(join(root, '.mcp.json'), 'replacement');
        else await symlink('elsewhere.md', join(root, '.mcp.json'));
      };
      await expect(
        runSync(root, {
          targets: 'codex',
          txHooks: {
            beforeCommit: async (i) => {
              if (i === index) await swap();
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'FKR-SYN-001' });
      if (kind === 'regular file') expect(await readFile(join(root, '.mcp.json'), 'utf8')).toBe('replacement');
      else expect(await readlink(join(root, '.mcp.json'))).toBe('elsewhere.md');
      const after = await snapshot(root);
      for (const [path, value] of Object.entries(before)) if (path !== '.mcp.json') expect(after[path]).toBe(value);
      await expectNoLeftovers(root);
    }
  });
  it('30: original content that rollback cannot put back is preserved under .foker/backups', async () => {
    const backupsDir = (root: string) => join(root, '.foker/backups');
    const firstBackup = async (root: string) => {
      const [txdir] = await readdir(backupsDir(root));
      return join(backupsDir(root), txdir as string);
    };

    // (a) A committed delete whose slot is taken by an external file before the rollback.
    const del = await project();
    await runSync(del, { targets: 'claude-code,codex' });
    const original = await readFile(join(del, '.mcp.json'), 'utf8');
    const writes = (await runSync(del, { targets: 'codex', dryRun: true })).plan.writes;
    const index = writes.findIndex((w) => w.path === '.mcp.json' && w.content === null);
    expect(index).toBeGreaterThanOrEqual(0);
    const settledDel = await snapshot(del);
    await expect(
      runSync(del, {
        targets: 'codex',
        txHooks: {
          afterCommit: async (i) => {
            if (i === index) await writeFile(join(del, '.mcp.json'), 'external file');
          },
          beforeCommit: (i) => {
            if (i === index + 1) throw boom;
          },
        },
      }),
    ).rejects.toThrow(/copia conservada en \.foker[\\/]backups[\\/]sync-/);
    expect(await readFile(join(del, '.mcp.json'), 'utf8')).toBe('external file');
    expect(await readFile(join(await firstBackup(del), '.mcp.json'), 'utf8')).toBe(original);
    const afterDel = await snapshot(del);
    for (const [path, value] of Object.entries(settledDel))
      if (path !== '.mcp.json') expect(afterDel[path]).toBe(value);
    expect((await allPaths(del)).filter((p) => p.includes('sync-tx') || p.endsWith('.tmp'))).toEqual([]);
    // Neither recovery nor an ordinary sync touches the preserved copy.
    await recoverSyncTransaction(del);
    await runSync(del, { targets: 'codex', force: true });
    expect(await readFile(join(await firstBackup(del), '.mcp.json'), 'utf8')).toBe(original);

    // (b) A written file modified externally after it was replaced: its previous managed content is preserved.
    const mod = await project();
    await runSync(mod, { targets: 'claude-code' });
    const config = await withLanguage(mod, 'en');
    const planned = (await runSync(mod, { targets: 'claude-code', config, dryRun: true })).plan.writes;
    const victim = planned[0]?.path as string;
    const previous = await readFile(join(mod, victim), 'utf8');
    await expect(
      runSync(mod, {
        targets: 'claude-code',
        config,
        txHooks: {
          afterCommit: async (i) => {
            if (i === 0) await writeFile(join(mod, victim), 'EXTERNAL EDIT');
          },
          beforeCommit: (i) => {
            if (i === 2) throw boom;
          },
        },
      }),
    ).rejects.toThrow(/copia conservada en/);
    expect(await readFile(join(mod, victim), 'utf8')).toBe('EXTERNAL EDIT');
    expect(await readFile(join(await firstBackup(mod), victim), 'utf8')).toBe(previous);
  });
  it.skipIf(!posix)(
    '31: read-only targets are refused before any change; deleting them keeps the old behavior',
    async () => {
      const root = await project();
      await runSync(root, { targets: 'claude-code' });
      await chmod(join(root, 'AGENTS.md'), 0o444);
      const before = await snapshot(root);
      const config = await withLanguage(root, 'en');
      await expect(runSync(root, { targets: 'claude-code', config })).rejects.toMatchObject({
        code: 'FKR-INP-001',
        message: expect.stringContaining('solo lectura'),
      });
      expect(await snapshot(root)).toEqual(before);
      expect((await stat(join(root, 'AGENTS.md'))).mode & 0o777).toBe(0o444);
      await expectNoLeftovers(root);

      // `foker language` surfaces the failure and restores the configuration.
      const io = { stdout: () => {}, stderr: () => {}, isTTY: false, prompt: async () => '' };
      const cli = await project();
      const quiet = ['--skip-spec', '--skip-attribution', '--skip-git-hooks', '--targets', 'claude-code'];
      expect(await main(['init', '--language', 'es', '--cwd', cli, ...quiet], {}, io)).toBe(0);
      await chmod(join(cli, 'AGENTS.md'), 0o444);
      const cliBefore = await snapshot(cli);
      expect(await main(['language', 'en', '--project', '--cwd', cli], {}, io)).not.toBe(0);
      expect(await snapshot(cli)).toEqual(cliBefore);

      // Deleting a read-only managed file still works, as it did with `rm(force)`.
      const del = await project();
      await runSync(del, { targets: 'claude-code,codex' });
      await chmod(join(del, '.mcp.json'), 0o444);
      expect((await runSync(del, { targets: 'codex' })).applied).toBe(true);
      expect(existsSync(join(del, '.mcp.json'))).toBe(false);
    },
  );

  it('32: foker language with a real, hook-free runSync failure restores config and managed files', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (x: string) => out.push(x),
      stderr: (x: string) => err.push(x),
      isTTY: false,
      prompt: async () => '',
    };
    const root = await project();
    const quiet = ['--skip-spec', '--skip-attribution', '--skip-git-hooks', '--targets', 'claude-code,codex'];
    expect(await main(['init', '--language', 'es', '--cwd', root, ...quiet], {}, io)).toBe(0);
    // A managed target path that is a non-empty directory: the preview swallows the read error and shows no
    // conflict, the real apply refuses it.
    await rm(join(root, '.codex/config.toml'));
    await mkdir(join(root, '.codex/config.toml'));
    await writeFile(join(root, '.codex/config.toml/keep'), 'x');
    const config = await readFile(join(root, 'foker.config.yaml'));
    const before = await snapshot(root);
    err.length = 0;
    const code = await main(['language', 'en', '--project', '--cwd', root], {}, io);
    expect(code).not.toBe(0);
    expect(err.join('')).toContain('config.toml');
    expect((await readFile(join(root, 'foker.config.yaml'))).equals(config)).toBe(true);
    expect(await snapshot(root)).toEqual(before);
    await expectNoLeftovers(root);
  });

  it('33: renameWithRetry retries only transient Windows errors, with growing backoff', async () => {
    const failing = (codes: string[]) => {
      const calls: number[] = [];
      const rename = async () => {
        calls.push(calls.length + 1);
        const code = codes[calls.length - 1];
        if (code) throw Object.assign(new Error(code), { code });
      };
      return { calls, rename };
    };
    const delays: number[] = [];
    const sleep = async (ms: number) => {
      delays.push(ms);
    };
    // Transient errors, then success.
    const ok = failing(['EPERM', 'EBUSY', 'EACCES']);
    await renameWithRetry('a', 'b', { rename: ok.rename, platform: 'win32', sleep });
    expect(ok.calls.length).toBe(4);
    expect(delays).toEqual([25, 50, 75]);
    // Exhaustion rethrows the last error after 5 attempts.
    delays.length = 0;
    const exhausted = failing(['EPERM', 'EPERM', 'EPERM', 'EPERM', 'EBUSY', 'EPERM']);
    await expect(renameWithRetry('a', 'b', { rename: exhausted.rename, platform: 'win32', sleep })).rejects.toThrow(
      'EBUSY',
    );
    expect(exhausted.calls.length).toBe(5);
    expect(delays).toEqual([25, 50, 75, 100]);
    // Non-transient codes are never retried, nor is any error outside win32.
    for (const code of ['ENOENT', 'EXDEV']) {
      const once = failing([code, code]);
      await expect(renameWithRetry('a', 'b', { rename: once.rename, platform: 'win32', sleep })).rejects.toThrow(code);
      expect(once.calls.length).toBe(1);
    }
    for (const platform of ['linux', 'darwin'] as const) {
      const once = failing(['EPERM']);
      await expect(renameWithRetry('a', 'b', { rename: once.rename, platform, sleep })).rejects.toThrow('EPERM');
      expect(once.calls.length).toBe(1);
    }
  });

  it.skipIf(!posix)('34: modes are preserved by replacements, rollback, tombstone restore and recovery', async () => {
    const reference = join(await mkdtemp(join(tmpdir(), 'foker-mode-')), 'ref');
    await writeFile(reference, 'x');
    const defaultMode = (await stat(reference)).mode & 0o777;

    const root = await project();
    await runSync(root, { targets: 'claude-code,codex' });
    await chmod(join(root, 'AGENTS.md'), 0o755);
    await chmod(join(root, '.claude/settings.json'), 0o600);
    await chmod(join(root, '.mcp.json'), 0o640);
    const settled = await snapshot(root);
    const modeOf = async (path: string) => (await stat(join(root, path))).mode & 0o777;

    // Replacement keeps the mode of existing files.
    const config = await withLanguage(root, 'en');
    const planned = (await runSync(root, { targets: 'claude-code,codex', config, dryRun: true })).plan.writes;
    expect(planned.map((w) => w.path)).toEqual(expect.arrayContaining(['AGENTS.md', '.claude/settings.json']));
    await runSync(root, { targets: 'claude-code,codex', config });
    expect(await modeOf('AGENTS.md')).toBe(0o755);
    expect(await modeOf('.claude/settings.json')).toBe(0o600);
    // Rollback after a later failure restores content and mode (snapshots include both).
    const back = await withLanguage(root, 'es');
    const afterEn = await snapshot(root);
    const total = (await runSync(root, { targets: 'claude-code,codex', config: back, dryRun: true })).plan.writes
      .length;
    await expect(
      runSync(root, { targets: 'claude-code,codex', config: back, txHooks: failAt(total - 1) }),
    ).rejects.toBe(boom);
    expect(await snapshot(root)).toEqual(afterEn);
    await runSync(root, { targets: 'claude-code,codex', config: back }); // back to the settled content
    expect(await modeOf('AGENTS.md')).toBe(0o755);

    // A deleted file restored from its tombstone keeps its mode.
    const deleting = (await runSync(root, { targets: 'codex', dryRun: true })).plan.writes;
    const last = deleting.length - 1;
    const beforeDelete = await snapshot(root);
    await expect(runSync(root, { targets: 'codex', txHooks: failAt(last) })).rejects.toBe(boom);
    expect(await snapshot(root)).toEqual(beforeDelete);
    expect(await modeOf('.mcp.json')).toBe(0o640);

    // Recovery after a crash restores content and mode, including a written file and a deleted one.
    const crash: TxHooks = {
      beforeCommit: (i) => {
        if (i === last) throw boom;
      },
      beforeRollback: () => {
        throw new Error('simulated kill');
      },
    };
    await expect(runSync(root, { targets: 'codex', txHooks: crash })).rejects.toBeTruthy();
    expect(await snapshot(root)).not.toEqual(beforeDelete);
    await recoverSyncTransaction(root);
    expect(await snapshot(root)).toEqual(beforeDelete);
    await expectNoLeftovers(root);
    expect(Object.keys(settled).length).toBeGreaterThan(0);

    // New files follow the process umask, like the old plain writeFile did.
    const fresh = await project();
    await runSync(fresh, { targets: 'codex' });
    expect((await stat(join(fresh, 'AGENTS.md'))).mode & 0o777).toBe(defaultMode);
  });

  it.skipIf(!posix)('35: a real SIGKILL at three points is recovered to the exact previous tree', async () => {
    const dist = fileURLToPath(new URL('../dist/commands/sync.js', import.meta.url));
    const engine = fileURLToPath(new URL('../../engine/dist/index.js', import.meta.url));
    expect(existsSync(dist), 'run `pnpm build` first').toBe(true);
    const scratch = await mkdtemp(join(tmpdir(), 'foker-kill-'));
    const script = join(scratch, 'child.mjs');
    await writeFile(
      script,
      `import { pathToFileURL } from 'node:url';
const [, , root, scenario, dist, engine] = process.argv;
const { runSync } = await import(pathToFileURL(dist).href);
const { loadConfig } = await import(pathToFileURL(engine).href);
const { config } = await loadConfig(root);
const next = { ...config, integrations: { ...config.integrations, language: 'en' } };
const kill = () => process.kill(process.pid, 'SIGKILL');
let rollbacks = 0;
const hooks = {
  a: { afterStaged: kill },
  b: { afterCommit: (i) => { if (i === 1) kill(); } },
  c: {
    beforeCommit: (i) => { if (i === 2) throw new Error('boom'); },
    beforeRollback: () => { if (rollbacks++ === 1) kill(); },
  },
}[scenario];
await runSync(root, { targets: 'claude-code', config: next, txHooks: hooks });
`,
    );
    for (const scenario of ['a', 'b', 'c']) {
      const root = await project();
      await runSync(root, { targets: 'claude-code' });
      const settled = await snapshot(root);
      const child = spawnSync(process.execPath, [script, root, scenario, dist, engine]);
      expect(child.signal, `${scenario}: ${child.stderr}`).toBe('SIGKILL');
      const journal = JSON.parse(await readFile(join(root, SYNC_TX_DIR, 'journal.json'), 'utf8'));
      expect(journal.state).toBe(scenario === 'a' ? 'staging' : 'committing');
      if (scenario !== 'a') expect(await snapshot(root)).not.toEqual(settled); // half-applied tree
      const owner = JSON.parse(await readFile(join(root, SYNC_TX_DIR, 'lock'), 'utf8'));
      expect(owner.pid).toBe(child.pid);
      expect(() => process.kill(owner.pid, 0)).toThrow(); // the dead owner's lock is taken over
      const report = await recoverSyncTransaction(root);
      expect(report.recovered).toBe(true);
      expect(await snapshot(root)).toEqual(settled);
      await expectNoLeftovers(root);
      // A plain sync after a kill recovers on its own and then completes.
      const again = spawnSync(process.execPath, [script, root, scenario, dist, engine]);
      expect(again.signal).toBe('SIGKILL');
      const config = await withLanguage(root, 'en');
      expect((await runSync(root, { targets: 'claude-code', config })).applied).toBe(true);
      expect((await runSync(root, { targets: 'claude-code', config, check: true })).plan.writes).toEqual([]);
      await expectNoLeftovers(root);
    }
  });
});

/**
 * The window between the last comparison of a file and its replacement. Editors and agents take no lock of Foker, so
 * every test acts as one of them at an exact step.
 */
describe('edits that no comparison saw in time', () => {
  const backups = async (root: string) => {
    const dir = join(root, '.foker/backups');
    const files = existsSync(dir) ? await readdir(dir, { recursive: true, withFileTypes: true }) : [];
    return Promise.all(files.filter((f) => f.isFile()).map((f) => readFile(join(f.parentPath, f.name), 'utf8')));
  };
  /** A project whose next sync rewrites, creates and deletes files. */
  async function pending() {
    const root = await project();
    await runSync(root, { targets: 'claude-code' });
    const config = await withLanguage(root, 'en');
    const { writes } = (await runSync(root, { targets: 'codex', config, dryRun: true })).plan;
    const index = {
      write: writes.findIndex((w) => w.path === 'AGENTS.md'),
      delete: writes.findIndex((w) => w.path === '.mcp.json' && w.content === null),
      create: writes.findIndex((w) => w.path === '.codex/config.toml'),
    };
    for (const i of Object.values(index)) expect(i).toBeGreaterThanOrEqual(0);
    const sync = (txHooks: TxHooks) => runSync(root, { targets: 'codex', config, txHooks });
    return {
      root,
      index,
      sync,
      before: await snapshot(root),
      path: (i: number) => join(root, writes[i]?.path as string),
    };
  }
  const only = (n: number, action: () => Promise<unknown>) => async (i: number) => {
    if (i === n) await action();
  };
  const atomicSave = async (file: string, text: string) => {
    await writeFile(`${file}.editor`, text);
    await rename(`${file}.editor`, file);
  };

  for (const kind of ['write', 'delete', 'create'] as const)
    for (const [how, save] of Object.entries({ 'a write in place': writeFile, 'an atomic save': atomicSave }))
      it(`36: ${how} between the comparison and the ${kind} stays in its place`, async () => {
        const { root, index, sync, before, path } = await pending();
        const file = path(index[kind]);
        await expect(sync({ afterCompare: only(index[kind], () => save(file, 'MY EDIT')) })).rejects.toMatchObject({
          code: 'FKR-SYN-001',
        });
        expect(await readFile(file, 'utf8')).toBe('MY EDIT');
        await rm(file);
        const after = await snapshot(root);
        for (const [name, value] of Object.entries(before))
          if (join(root, name) !== file) expect(after[name]).toBe(value);
        await expectNoLeftovers(root);
      });

  it('36b: a file deleted or replaced by a directory in the window is respected', async () => {
    const gone = await pending();
    const lost = gone.path(gone.index.write);
    await expect(gone.sync({ afterCompare: only(gone.index.write, () => rm(lost)) })).rejects.toMatchObject({
      code: 'FKR-SYN-001',
    });
    expect(existsSync(lost)).toBe(false);
    await expectNoLeftovers(gone.root);

    const dir = await pending();
    const file = dir.path(dir.index.write);
    const swap = async () => {
      await rm(file);
      await mkdir(file);
      await writeFile(join(file, 'inside'), 'MY FILE');
    };
    await expect(dir.sync({ afterCompare: only(dir.index.write, swap) })).rejects.toMatchObject({
      code: 'FKR-SYN-001',
    });
    expect(await readFile(join(file, 'inside'), 'utf8')).toBe('MY FILE');
    await expectNoLeftovers(dir.root);
  });

  it('37: a file created while the name is free is not replaced and the previous content is kept', async () => {
    const { root, index, sync, path } = await pending();
    const file = path(index.write);
    const previous = await readFile(file, 'utf8');
    await expect(sync({ afterDisplace: only(index.write, () => writeFile(file, 'MY EDIT')) })).rejects.toThrow(
      /cambió durante.*copia conservada en \.foker/s,
    );
    expect(await readFile(file, 'utf8')).toBe('MY EDIT');
    expect(await backups(root)).toEqual([previous]);
    await expectNoLeftovers(root);
  });

  // Windows refuses to rename a file that a program holds open without sharing its deletion; Node shares it.
  it('38: a program that keeps the file open and saves late loses nothing', async () => {
    for (const late of [false, true]) {
      const { root, index, sync, path } = await pending();
      // By its name: the handle goes on with the file that had it before.
      const contentOf = (n: number) => readFile(path(n), 'utf8');
      const handle = await open(path(index.write), 'r+');
      const save = async () => {
        await handle.truncate(0);
        await handle.write('MY EDIT', 0);
      };
      try {
        if (late) {
          // After the commit point the new file stays, and the edit is kept and reported.
          const result = await sync({ afterCommitPoint: save });
          expect(result.applied).toBe(true);
          expect(result.preserved).toHaveLength(1);
          expect(await backups(root)).toEqual(['MY EDIT']);
          expect(await contentOf(index.write)).not.toBe('MY EDIT');
        } else {
          await expect(sync({ afterCommit: only(index.write, save) })).rejects.toMatchObject({ code: 'FKR-SYN-001' });
          expect(await contentOf(index.write)).toBe('MY EDIT');
        }
      } finally {
        await handle.close();
      }
      await expectNoLeftovers(root);
    }
  });

  it('38b: an edit found while an interrupted cleanup is finished is kept and reported', async () => {
    const { root, index, sync, path } = await pending();
    const handle = await open(path(index.write), 'r+');
    try {
      await sync({ cleanupStep: (step) => (step === 'backups' ? Promise.reject(new Error('killed')) : undefined) });
      await handle.truncate(0);
      await handle.write('MY EDIT', 0);
    } finally {
      await handle.close();
    }
    const report = await recoverSyncTransaction(root);
    expect(report).toMatchObject({ recovered: false, external: [] });
    expect(report.preserved).toHaveLength(1);
    expect(await backups(root)).toEqual(['MY EDIT']);
    await expectNoLeftovers(root);
  });

  it.each([1, 2])('39: an edit in the window of a rollback (journal version %i) is not replaced', async (version) => {
    const { root, index, sync, path } = await pending();
    const file = path(index.write);
    const previous = await readFile(file, 'utf8');
    await expect(
      sync({
        cleanupStep: () => Promise.reject(boom),
        beforeRollback: () => Promise.reject(new Error('simulated kill')),
      }),
    ).rejects.toBeTruthy();
    if (version === 1) await asVersion1(root);
    const report = await recoverSyncTransaction(root, {
      beforeUndo: only(index.write, () => atomicSave(file, 'MY EDIT')),
    });
    expect(report.external).toEqual(['AGENTS.md']);
    expect(await readFile(file, 'utf8')).toBe('MY EDIT');
    expect(await backups(root)).toEqual([previous]);
    await expectNoLeftovers(root);
  });

  it('40: without hard links the new content still never replaces a name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'foker-place-'));
    const [source, target] = [join(dir, 'source'), join(dir, 'target')];
    await writeFile(source, 'new');
    const link = () => Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    await placeExclusive(source, target, { link });
    expect(await readFile(target, 'utf8')).toBe('new');
    await writeFile(target, 'MY EDIT');
    await expect(placeExclusive(source, target, { link })).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(placeExclusive(source, target)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(target, 'utf8')).toBe('MY EDIT');
  });
});
