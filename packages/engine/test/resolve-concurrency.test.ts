/**
 * Issue #24 (ADR-051) · Concurrencia de resolveTask y preautorizaciones con max_uses.
 * Repositorios, preautorizaciones y registro siempre en temporales; secretos solo sintéticos.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrustStore } from '@foker/policy';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { GrantStore, type ResolveOptions, resolutionHistory, resolveTask } from '../src/resolve/index.js';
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
    const loaded = await loadConfig(root);
    await new TrustStore(base).approve(root, loaded.commandsHash, 'test');
  };
  await trust();
  const store = new TaskStore(root, { authzBaseDir: base });
  const grants = new GrantStore(base);
  const opts: ResolveOptions = { grantsBaseDir: base, authzBaseDir: base };
  return { root, base, write, config, trust, store, grants, opts };
}
type Fx = Awaited<ReturnType<typeof fixture>>;

const policyOf = async (root: string) => (await loadConfig(root)).policy;
const grantFor = async (
  f: Fx,
  paths: string[],
  extra: Partial<Parameters<GrantStore['create']>[0]> = {},
  categories: ('dependency_change' | 'approval_path')[] = ['dependency_change'],
) =>
  f.grants.create({
    root: f.root,
    categories,
    paths,
    reason: 'test',
    ttlMs: 3_600_000,
    createdBy: 'cli:tester',
    policy: await policyOf(f.root),
    origin: 'cli',
    ...extra,
  });

/** Tarea que añade una dependencia y espera aprobación. */
async function awaitingDeps(f: Fx, scope: [string, ...string[]] = ['**'], withLock = true) {
  const task = await f.store.begin({ description: 'deps', scope: { paths: scope } });
  f.write('package.json', PKG_DEP);
  if (withLock) f.write('pnpm-lock.yaml', lock(NEW_DEPS));
  const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.base });
  return { id: task.task_id, result };
}

const grantEvents = async (f: Fx, id: string) => (await f.store.ledger(id)).filter((e) => e.actor.startsWith('grant:'));

describe('resolución concurrente (issue #24)', () => {
  it('dos resolveTask concurrentes sobre la misma tarea con max_uses 1: una sola aprobación y un uso', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths, { maxUses: 1 });
    const settled = await Promise.allSettled([resolveTask(f.root, id, f.opts), resolveTask(f.root, id, f.opts)]);
    const won = settled.filter((s) => s.status === 'fulfilled' && s.value.record.outcome === 'auto_approved');
    expect(won).toHaveLength(1);
    // El perdedor no falla ni aprueba: devuelve un resultado sin aprobación (la tarea ya no espera aprobación).
    for (const s of settled.filter((x) => !won.includes(x))) {
      expect(s.status).toBe('fulfilled');
      if (s.status === 'fulfilled') expect(s.value.record.outcome).not.toBe('auto_approved');
    }
    expect(await grantEvents(f, id)).toHaveLength(1);
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(1);
    const journal = await resolutionHistory(f.root, id);
    expect(journal.filter((r) => r.outcome === 'auto_approved')).toHaveLength(1);
    expect(journal.filter((r) => r.outcome === 'intent')).toHaveLength(1);
    expect(['APPROVED', 'COMPLETED']).toContain((await f.store.inspect(id)).state);
    expect(await f.store.verifyLedger(id)).toBe(true);
  });

  it('dos tareas que comparten un grant max_uses 1: solo una auto-aprueba, la otra queda human', async () => {
    const f = await fixture();
    const a = await f.store.begin({ description: 'a', scope: { paths: ['**'] } });
    const b = await f.store.begin({ description: 'b', scope: { paths: ['**'] } });
    f.write('package.json', PKG_DEP);
    f.write('pnpm-lock.yaml', lock(NEW_DEPS));
    for (const t of [a, b]) {
      const r = await submitTask(f.root, t.task_id, { trustBaseDir: f.base });
      expect(r.state).toBe('AWAITING_APPROVAL');
    }
    const grant = await grantFor(f, allPaths, { maxUses: 1 });
    const settled = await Promise.allSettled([
      resolveTask(f.root, a.task_id, f.opts),
      resolveTask(f.root, b.task_id, f.opts),
    ]);
    expect(settled.every((s) => s.status === 'fulfilled')).toBe(true);
    const results = settled.map((s) => (s as PromiseFulfilledResult<Awaited<ReturnType<typeof resolveTask>>>).value);
    expect(results.filter((r) => r.record.outcome === 'auto_approved')).toHaveLength(1);
    const loser = results.find((r) => r.record.outcome !== 'auto_approved');
    expect(loser?.task.state).toBe('AWAITING_APPROVAL');
    expect(loser?.diagnosis.resolution).toBe('human');
    expect((await f.grants.forRepo(f.root)).find((g) => g.id === grant.id)?.uses).toBe(1);
    const total = (await grantEvents(f, a.task_id)).length + (await grantEvents(f, b.task_id)).length;
    expect(total).toBe(1);
  });

  it('cambio previo a begin en ruta de aprobación no cubierta por el grant: human, sin consumo', async () => {
    const f = await fixture();
    // AGENTS.md modificado sin commit antes de `task begin`; el grant solo cubre dependency_change.
    f.write('AGENTS.md', '# otro\n');
    const { id, result } = await awaitingDeps(f);
    expect(result.state).toBe('AWAITING_APPROVAL');
    await grantFor(f, allPaths, { maxUses: 1 });
    const d = await resolveTask(f.root, id, f.opts);
    expect(d.diagnosis.resolution).toBe('human');
    expect(d.diagnosis.blockers.some((b) => b.file === 'AGENTS.md' && b.authority === 'human')).toBe(true);
    expect(d.record.outcome).toBe('kept_blocked');
    expect(d.task.state).toBe('AWAITING_APPROVAL');
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(0);
    expect(await grantEvents(f, id)).toHaveLength(0);
    expect(d.task.approvals).toHaveLength(0);
    expect((await resolutionHistory(f.root, id)).some((r) => r.outcome === 'intent')).toBe(false);
  });
});
