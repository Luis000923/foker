/**
 * Issue #24 phase 2 · Grouped authorizations (bundles) over the approval grants. Repositories, grants and
 * trust live in temporaries; secrets are never involved.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { loadConfig } from '../src/config.js';
import {
  type BundleEntryInput,
  diagnoseTask,
  GrantStore,
  grantDigest,
  itemBinding,
  proposeBundle,
  proposeGrantBundle,
  type ResolveOptions,
  resolutionHistory,
  resolveTask,
} from '../src/resolve/index.js';
import { TaskStore } from '../src/tasks/index.js';
import { submitTask } from '../src/tasks/transaction.js';

const allPaths = ['package.json', 'pnpm-lock.yaml'];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const SHA = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;
const lock = (deps: Record<string, string>) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    ...Object.entries(deps).flatMap(([n, v]) => [`      ${n}:`, `        specifier: ${v}`, `        version: ${v}`]),
    '',
    'packages:',
    '',
    ...Object.entries(deps).flatMap(([n, v]) => [`  ${n}@${v}:`, `    resolution: {integrity: ${SHA}}`, '']),
  ].join('\n');
const pkg = (deps: Record<string, string>) =>
  `${JSON.stringify({ name: 'x', packageManager: 'pnpm@10.0.0', dependencies: deps }, null, 2)}\n`;
const BASE_DEPS = { zod: '3.23.8' };
const NEW_DEPS = { zod: '3.23.8', 'left-pad': '1.3.0' };
const PKG_BASE = pkg(BASE_DEPS);
const PKG_DEP = pkg(NEW_DEPS);
const CHECK =
  "import { readFileSync } from 'node:fs'; if (readFileSync('src/a.ts','utf8').includes('BAD')) process.exit(1);\n";

async function fixture(extraPolicy?: string) {
  const root = temp('res-repo-');
  const base = temp('res-base-');
  const tools = temp('res-tools-');
  writeFileSync(join(tools, 'check.mjs'), CHECK);
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const config = (policy = '') =>
    [
      'version: 1',
      'validation:',
      '  profiles:',
      '    default: { checks: [content, secrets] }',
      '  checks:',
      `    content: { run: ["node", ${JSON.stringify(join(tools, 'check.mjs'))}], timeout_s: 60 }`,
      '    secrets: { builtin: secret-scan }',
      policy,
      '',
    ].join('\n');
  write('foker.config.yaml', config(extraPolicy));
  for (const [path, text] of Object.entries({
    '.gitignore': '.env\ndist/\n.foker/\n',
    'AGENTS.md': '# Reglas\n',
    'README.md': 'hola\n',
    'data.json': '{"a":1}\n',
    'package.json': PKG_BASE,
    'pnpm-lock.yaml': lock(BASE_DEPS),
    'src/a.ts': 'export const a = 1;\n',
  }))
    write(path, text);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'res@example.invalid');
  git(root, 'config', 'user.name', 'res');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  const trust = async () => {
    await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
  };
  await trust();
  const store = new TaskStore(root, { authzBaseDir: base });
  const grants = new GrantStore(base);
  const opts: ResolveOptions = { grantsBaseDir: base, authzBaseDir: base };
  return { root, base, write, config, trust, store, grants, opts };
}
type Fx = Awaited<ReturnType<typeof fixture>>;

/** Tarea que añade una dependencia y espera aprobación. */
async function awaitingDeps(f: Fx, scope: [string, ...string[]] = ['**'], withLock = true) {
  const task = await f.store.begin({ description: 'deps', scope: { paths: scope } });
  f.write('package.json', PKG_DEP);
  if (withLock) f.write('pnpm-lock.yaml', lock(NEW_DEPS));
  const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.base });
  return { id: task.task_id, result };
}

const HOUR = 3_600_000;
const entry = (over: Partial<BundleEntryInput> = {}): BundleEntryInput => ({
  categories: ['dependency_change'],
  paths: allPaths,
  reason: 'bundle test',
  risks: 'manifest changes without per-task review',
  ttlMs: HOUR,
  maxUses: null,
  ...over,
});
async function bundle(
  f: Fx,
  entries: BundleEntryInput[],
  extra: Partial<Parameters<GrantStore['createBundle']>[0]> = {},
) {
  const loaded = await loadConfig(f.root);
  return f.grants.createBundle({
    root: f.root,
    entries,
    createdBy: 'cli:tester',
    policy: loaded.policy,
    origin: 'cli',
    commandsHash: loaded.commandsHash,
    ...extra,
  });
}

describe('bundles of grants (issue #24 phase 2)', () => {
  it('a grant reserved for one planned item is used only by the task begun for it, unchanged', async () => {
    const f = await fixture();
    const scope = allPaths as [string, ...string[]];
    const item = itemBinding({ item_id: 'P1', description: 'P1: deps', scope });
    // Reserved entries serve exactly one approval.
    await expect(bundle(f, [entry({ item, maxUses: 2 })])).rejects.toThrow(/un solo uso/);
    const [grant] = await bundle(f, [entry({ item, maxUses: 1 })]);
    const uses = async () => (await f.grants.forRepo(f.root)).find((g) => g.id === grant?.id)?.uses;
    const attempt = async (description: string, itemId?: string) => {
      const task = await f.store.begin({ description, scope: { paths: scope } }, undefined, {
        ...(itemId ? { item_id: itemId } : {}),
      });
      f.write('package.json', PKG_DEP);
      f.write('pnpm-lock.yaml', lock(NEW_DEPS));
      expect((await submitTask(f.root, task.task_id, { trustBaseDir: f.base })).state).toBe('AWAITING_APPROVAL');
      const outcome = (await resolveTask(f.root, task.task_id, f.opts)).record.outcome;
      if (outcome !== 'auto_approved') {
        await f.store.cancel(task.task_id);
        git(f.root, 'checkout', '--', '.');
      }
      return outcome;
    };
    // Same paths, same description, but not the item's task (no item, or another item): never used.
    expect(await attempt('P1: deps')).toBe('kept_blocked');
    expect(await attempt('P1: deps', 'P2')).toBe('kept_blocked');
    // The item's task with another description or scope is not the authorized work either.
    expect(await attempt('P1: other work', 'P1')).toBe('kept_blocked');
    expect(await uses()).toBe(0);
    expect(await attempt('P1: deps', 'P1')).toBe('auto_approved');
    expect(await uses()).toBe(1);
  });

  it('creates all entries atomically under one bundle id; MCP origin is refused', async () => {
    const f = await fixture();
    const grants = await bundle(f, [entry(), entry({ categories: ['approval_path'], paths: ['docs/**'] })]);
    expect(grants).toHaveLength(2);
    expect(new Set(grants.map((g) => g.bundle)).size).toBe(1);
    expect(grants[0]?.bundle).toMatch(/^bndl_[a-z0-9]{20}$/);
    expect(await f.grants.forRepo(f.root)).toHaveLength(2);
    await expect(bundle(f, [entry()], { origin: 'mcp' })).rejects.toThrow(/MCP nunca/);
    await expect(bundle(f, [entry()], { createdBy: 'mcp:agent' })).rejects.toThrow(/actor humano/);
  });

  it('one invalid entry rejects the whole bundle (nothing written)', async () => {
    const f = await fixture();
    await expect(bundle(f, [entry(), entry({ paths: ['**'] })])).rejects.toThrow(/demasiado amplia/);
    expect(await f.grants.forRepo(f.root)).toHaveLength(0);
  });

  it.each(['**', '**/*.json', '*/**', 'src*/**', '/etc/**', '../x'])(
    'refuses the universal or escaping glob %s',
    async (glob) => {
      const f = await fixture();
      await expect(bundle(f, [entry({ paths: [glob] })])).rejects.toThrow();
    },
  );

  it('refuses protected and secret paths', async () => {
    const f = await fixture();
    await expect(bundle(f, [entry({ paths: ['.env'] })])).rejects.toThrow(/protegida|secretos/);
  });

  it('requires expiry (<= 30 days) and risks on every entry', async () => {
    const f = await fixture();
    await expect(bundle(f, [entry({ ttlMs: Number.NaN })])).rejects.toThrow(/caducidad/);
    await expect(bundle(f, [entry({ ttlMs: 31 * 24 * HOUR })])).rejects.toThrow(/caducidad/);
    await expect(bundle(f, [entry({ risks: '  ' })])).rejects.toThrow(/riesgos/);
    await expect(bundle(f, [])).rejects.toThrow(/entre 1 y/);
  });

  it('expired bundle is unusable', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await bundle(f, [entry()], { now: Date.now() - 2 * HOUR });
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.ignored_grants[0]?.reason).toBe('expired');
    expect((await resolveTask(f.root, id, f.opts)).record.outcome).toBe('kept_blocked');
  });

  it('exclusions are honoured: an excluded path stays human', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await bundle(f, [entry({ exclusions: ['pnpm-lock.yaml'] })]);
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.blockers.find((b) => b.file === 'pnpm-lock.yaml')?.authority).toBe('human');
  });

  it('is invalidated when the validation commands change (command binding)', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await bundle(f, [entry()]);
    expect((await diagnoseTask(f.root, id, f.opts)).resolution).toBe('auto');
    f.write('foker.config.yaml', `${f.config()}\n`.replace('timeout_s: 60', 'timeout_s: 61'));
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.ignored_grants.map((g) => g.reason)).toContain('commands_changed');
  });

  it('two concurrent resolutions never exceed max uses of a bundle entry', async () => {
    const f = await fixture();
    const a = await f.store.begin({ description: 'a', scope: { paths: ['**'] } });
    const b = await f.store.begin({ description: 'b', scope: { paths: ['**'] } });
    f.write('package.json', PKG_DEP);
    f.write('pnpm-lock.yaml', lock(NEW_DEPS));
    for (const t of [a, b])
      expect((await submitTask(f.root, t.task_id, { trustBaseDir: f.base })).state).toBe('AWAITING_APPROVAL');
    await bundle(f, [entry({ maxUses: 1 })]);
    const settled = await Promise.all([resolveTask(f.root, a.task_id, f.opts), resolveTask(f.root, b.task_id, f.opts)]);
    expect(settled.filter((r) => r.record.outcome === 'auto_approved')).toHaveLength(1);
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(1);
  });

  it('revoke by bundle id revokes every entry at once, idempotently; MCP-style revoke needs no origin', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const grants = await bundle(f, [entry(), entry({ categories: ['approval_path'], paths: ['docs/**'] })]);
    const revoked = await f.grants.revokeAll(grants[0]?.bundle as string);
    expect(revoked).toHaveLength(2);
    expect((await f.grants.revokeAll(grants[0]?.bundle as string)).every((g) => g.revoked_at)).toBe(true);
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.ignored_grants.every((g) => g.reason === 'revoked')).toBe(true);
    await expect(f.grants.revokeAll('bndl_missing')).rejects.toThrow(/desconocida/);
  });

  it('a bundle resolves a task through the normal write-ahead path (grant actor, tokens 0)', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const [g] = await bundle(f, [entry()]);
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record).toMatchObject({ outcome: 'auto_approved', tokens: 0, grants: [g?.id] });
    expect((await resolutionHistory(f.root, id)).map((h) => h.outcome)).toEqual(['intent', 'auto_approved']);
  });
});

describe('single grants are bound to the validation commands', () => {
  it('a new single grant carries commands_hash and stops applying when the commands change', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const grant = await f.grants.create({
      root: f.root,
      categories: ['dependency_change'],
      paths: allPaths,
      reason: 'single',
      ttlMs: HOUR,
      createdBy: 'cli:tester',
      policy: (await loadConfig(f.root)).policy,
      origin: 'cli',
    });
    expect(grant.commands_hash).toBe((await loadConfig(f.root)).commandsHash);
    expect((await diagnoseTask(f.root, id, f.opts)).resolution).toBe('auto');
    f.write('foker.config.yaml', f.config().replace('timeout_s: 60', 'timeout_s: 61'));
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.ignored_grants).toContainEqual({ id: grant.id, reason: 'commands_changed' });
  });

  it('a legacy grant without commands_hash is invalidated as commands_unbound (fail closed)', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const grant = await f.grants.create({
      root: f.root,
      categories: ['dependency_change'],
      paths: allPaths,
      reason: 'legacy',
      ttlMs: HOUR,
      createdBy: 'cli:tester',
      policy: (await loadConfig(f.root)).policy,
      origin: 'cli',
    });
    const entries = JSON.parse(readFileSync(f.grants.path, 'utf8')) as Record<string, unknown>[];
    const { commands_hash: _drop, digest: _d, ...legacy } = entries[0] as Record<string, unknown>;
    writeFileSync(
      f.grants.path,
      JSON.stringify([{ ...legacy, digest: grantDigest(legacy as Parameters<typeof grantDigest>[0]) }]),
    );
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.ignored_grants).toContainEqual({ id: grant.id, reason: 'commands_unbound' });
    expect((await resolveTask(f.root, id, f.opts)).record.outcome).toBe('kept_blocked');
  });
});

describe('grouping pending approvals into ONE bundle proposal', () => {
  const diag = (task_id: string, file: string, categories: ('dependency_change' | 'approval_path')[]) =>
    ({
      task_id,
      state: 'AWAITING_APPROVAL',
      resolution: 'human',
      blockers: [{ kind: categories.join('+'), file, authority: 'human', categories }],
    }) as unknown as Parameters<typeof proposeBundle>[0][number];
  const policy = {
    approval_required: { paths: [], dependency_changes: true, file_deletions_outside_scope: true },
    protected_paths: ['.github/**'],
    secret_globs: ['.env'],
  };

  it('N compatible tasks -> one command with exact files, never **, uses = needs', () => {
    const p = proposeBundle(
      [
        diag('t1', 'package.json', ['dependency_change']),
        diag('t2', 'package.json', ['dependency_change']),
        diag('t3', 'docs/a.md', ['approval_path']),
        diag('t4', '.github/workflows/ci.yml', ['approval_path']),
      ],
      policy,
      false,
    );
    expect(p?.entries.map((e) => [e.categories[0], e.paths, e.max_uses])).toEqual([
      ['approval_path', ['docs/a.md'], 1],
      ['dependency_change', ['package.json'], 2],
    ]);
    expect(p?.excluded).toEqual([{ task_id: 't4', reason: 'not_grantable:approval_path' }]);
    expect(p?.command.startsWith("foker approvals grant --bundle '")).toBe(true);
    expect(p?.command).not.toContain('**');
    const json = JSON.parse((p?.command ?? '').replace(/^foker approvals grant --bundle '/, '').slice(0, -1));
    expect(json.entries).toHaveLength(2);
    expect(json.entries.every((e: { ttl: string; risks: string }) => e.ttl === '7d' && e.risks)).toBe(true);
  });

  it('enforced mode proposes nothing', () => {
    expect(proposeBundle([diag('t1', 'package.json', ['dependency_change'])], policy, true)).toBeNull();
  });

  it('the proposal of a real pending task, once granted, makes the task auto-resolvable', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const p = await proposeGrantBundle(f.root, f.opts);
    expect(p?.entries[0]?.paths).toEqual(allPaths);
    const parsed = JSON.parse((p?.command ?? '').replace(/^foker approvals grant --bundle '/, '').slice(0, -1)) as {
      entries: {
        categories: string[];
        paths: string[];
        ttl: string;
        max_uses: number;
        reason: string;
        risks: string;
      }[];
    };
    await bundle(
      f,
      parsed.entries.map((e) =>
        entry({
          categories: e.categories as ['dependency_change'],
          paths: e.paths,
          maxUses: e.max_uses,
          reason: e.reason,
          risks: e.risks,
        }),
      ),
    );
    expect((await diagnoseTask(f.root, id, f.opts)).resolution).toBe('auto');
  });
});
