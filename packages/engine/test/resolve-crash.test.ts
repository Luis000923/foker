/**
 * Issue #24 (ADR-051) · Diario write-ahead: SIGKILL durante resolveTask y recuperación.
 * Repositorios, preautorizaciones y registro siempre en temporales; secretos solo sintéticos.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TrustStore } from '@foker/policy';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { builtPath } from '../../../scripts/lib/built.mjs';
import { loadConfig } from '../src/config.js';
import {
  GrantStore,
  type ResolveOptions,
  recoverResolutions,
  resolutionHistory,
  resolveTask,
} from '../src/resolve/index.js';
import { recoverRepository, TaskStore } from '../src/tasks/index.js';
import { submitTask } from '../src/tasks/transaction.js';

const KILLABLE = process.platform !== 'win32';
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
    '.gitignore': '.env\ndist/\n',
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

const CHILD = `
const [engineUrl, root, base, id] = process.argv.slice(2);
const { resolveTask } = await import(engineUrl);
try {
  const r = await resolveTask(root, id, { grantsBaseDir: base, authzBaseDir: base });
  process.stdout.write('ok:' + r.record.outcome);
} catch (error) {
  process.stdout.write('error:' + (error.reason ?? error.code ?? error.message));
}
`;
let script: string | undefined;
afterAll(() => {
  if (script) rmSync(join(script, '..'), { recursive: true, force: true });
});
function child(root: string, base: string, id: string, fault: string) {
  script ??= join(mkdtempSync(join(tmpdir(), 'res-child-')), 'child.mjs');
  writeFileSync(script, CHILD);
  const path = script;
  return new Promise<{ out: string; signal: NodeJS.Signals | null }>((resolve) => {
    const p = spawn(process.execPath, [path, pathToFileURL(builtPath('engine')).href, root, base, id], {
      env: { ...process.env, FOKER_FAULT_INJECT: fault },
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.on('close', (_code, signal) => resolve({ out, signal }));
  });
}

const grantEvents = async (f: Fx, id: string) => (await f.store.ledger(id)).filter((e) => e.actor.startsWith('grant:'));
/** Invariante (a): toda aprobación grant: del ledger tiene su auto_approved en el diario. */
async function expectNoOrphanApproval(f: Fx, id: string) {
  const journal = await resolutionHistory(f.root, id);
  for (const event of await grantEvents(f, id)) {
    const intent = /intent=(rsl_[a-z0-9]+)/.exec(event.reason ?? '')?.[1];
    expect(intent).toBeDefined();
    expect(journal.some((r) => r.outcome === 'auto_approved' && r.intent === intent)).toBe(true);
  }
  // Y ningún intent queda sin cierre.
  for (const r of journal.filter((x) => x.outcome === 'intent'))
    expect(journal.some((x) => x.intent === r.intent && x.outcome !== 'intent')).toBe(true);
}
const uses = async (f: Fx) => (await f.grants.forRepo(f.root))[0]?.uses;
const crash = async (f: Fx, id: string, point: string) => {
  const r = await child(f.root, f.base, id, point);
  expect([r.signal, r.out]).toEqual(['SIGKILL', '']);
  await recoverRepository(f.root, f.store);
};

describe.skipIf(!KILLABLE)('resolución · SIGKILL en el diario write-ahead (issue #24)', () => {
  for (const point of ['resolve.after-intent', 'resolve.after-consume']) {
    it(`${point}: la recuperación escribe aborted, la tarea sigue AWAITING_APPROVAL y resolver de nuevo aprueba`, async () => {
      const f = await fixture();
      const { id } = await awaitingDeps(f);
      await grantFor(f, allPaths, { maxUses: 3 });
      await crash(f, id, point);
      expect((await resolutionHistory(f.root, id)).map((r) => r.outcome)).toEqual(['intent']);
      expect(await grantEvents(f, id)).toHaveLength(0);
      const added = await recoverResolutions(f.root, id, f.opts);
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ outcome: 'aborted', recovered: true, reason: 'interrupted_before_approval' });
      expect((await f.store.inspect(id)).state).toBe('AWAITING_APPROVAL');
      await expectNoOrphanApproval(f, id);
      expect(await uses(f)).toBe(point === 'resolve.after-consume' ? 1 : 0);
      const r = await resolveTask(f.root, id, f.opts);
      expect(r.record.outcome).toBe('auto_approved');
      expect(['APPROVED', 'COMPLETED']).toContain(r.task.state);
      await expectNoOrphanApproval(f, id);
      expect(await f.store.verifyLedger(id)).toBe(true);
    });
  }

  it('resolve.after-consume con max_uses 1 agotado: tras recuperar queda human y no hay aprobación', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths, { maxUses: 1 });
    await crash(f, id, 'resolve.after-consume');
    expect(await uses(f)).toBe(1);
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record.outcome).toBe('kept_blocked');
    expect(r.diagnosis.resolution).toBe('human');
    expect(r.task.state).toBe('AWAITING_APPROVAL');
    expect(await grantEvents(f, id)).toHaveLength(0);
    expect(await uses(f)).toBe(1);
    await expectNoOrphanApproval(f, id);
  });

  it('resolve.after-intent con max_uses 1: no se consumió, resolver de nuevo aprueba', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths, { maxUses: 1 });
    await crash(f, id, 'resolve.after-intent');
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record.outcome).toBe('auto_approved');
    expect(await uses(f)).toBe(1);
  });

  it('resolve.after-approve: la recuperación cierra con auto_approved recovered; estado aprobado y ledger íntegro', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths, { maxUses: 3 });
    await crash(f, id, 'resolve.after-approve');
    expect(await grantEvents(f, id)).toHaveLength(1);
    const added = await recoverResolutions(f.root, id, f.opts);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      outcome: 'auto_approved',
      recovered: true,
      reason: 'recovered_from_ledger',
    });
    expect(['APPROVED', 'COMPLETED']).toContain((await f.store.inspect(id)).state);
    expect(await f.store.verifyLedger(id)).toBe(true);
    await expectNoOrphanApproval(f, id);
    expect(await uses(f)).toBe(1);
    // d) idempotente.
    expect(await recoverResolutions(f.root, id, f.opts)).toEqual([]);
    expect(await recoverResolutions(f.root, id, f.opts)).toEqual([]);
  });

  it('recuperación idempotente también tras aborted', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths, { maxUses: 3 });
    await crash(f, id, 'resolve.after-intent');
    expect(await recoverResolutions(f.root, id, f.opts)).toHaveLength(1);
    expect(await recoverResolutions(f.root, id, f.opts)).toEqual([]);
    expect(await resolutionHistory(f.root, id)).toHaveLength(2);
  });

  it('resolveTask recupera por sí mismo al empezar (sin llamar antes a recoverResolutions)', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths, { maxUses: 3 });
    await crash(f, id, 'resolve.after-approve');
    const r = await resolveTask(f.root, id, f.opts);
    expect(['nothing_to_do', 'kept_blocked']).toContain(r.record.outcome);
    await expectNoOrphanApproval(f, id);
    expect(await recoverResolutions(f.root, id, f.opts)).toEqual([]);
  });
});

describe('resolución · diario borrado tras aprobar (issue #24)', () => {
  it('reconstructed_from_ledger repone la aprobación y no se duplica', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const grant = await grantFor(f, allPaths);
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record.outcome).toBe('auto_approved');
    const path = join(f.root, '.foker/resolutions', `${id}.jsonl`);
    expect(existsSync(path)).toBe(true);
    unlinkSync(path);
    const added = await recoverResolutions(f.root, id, f.opts);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      outcome: 'auto_approved',
      reason: 'reconstructed_from_ledger',
      recovered: true,
      grants: [grant.id],
    });
    expect(added[0]?.intent).toBe(r.record.intent);
    await expectNoOrphanApproval(f, id);
    expect(await recoverResolutions(f.root, id, f.opts)).toEqual([]);
    expect(await resolutionHistory(f.root, id)).toHaveLength(1);
  });
});

describe('resolución · aprobación grant: sin intent en el ledger (revisión issue #24)', () => {
  it('se reconstruye una sola vez y no infla el límite de ciclos', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const grant = await grantFor(f, allPaths);
    // Aprobación con el formato anterior al diario write-ahead: razón sin `intent=`.
    await f.store.autoApprove(id, async () => ({
      actor: `grant:${grant.id}` as const,
      reason: `auto_approved: ${grant.id} (legacy)`,
      commit: async () => true,
    }));
    const first = await recoverResolutions(f.root, id, f.opts);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ reason: 'reconstructed_from_ledger', recovered: true });
    expect(first[0]?.source_event).toMatch(/\|grant:grt_/);
    for (let i = 0; i < 3; i++) expect(await recoverResolutions(f.root, id, f.opts)).toEqual([]);
    expect((await resolutionHistory(f.root, id)).filter((r) => r.outcome === 'auto_approved')).toHaveLength(1);
  });
});
