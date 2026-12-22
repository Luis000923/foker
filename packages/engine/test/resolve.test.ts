/**
 * Issue #24 (ADR-051) · Resolución determinista de bloqueos, E2E con TaskStore y submitTask reales.
 * Repositorios, preautorizaciones y registro de autorización siempre en temporales: nunca ~/.config.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRegistryChange, genesisChallenge } from '../src/authz/admin.js';
import type { AuthzChallenge } from '../src/authz/challenge.js';
import { challengeBytes } from '../src/authz/challenge.js';
import { signFile, sshCapabilities } from '../src/authz/sshsig.js';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { loadConfig } from '../src/config.js';
import {
  classifyBlockers,
  diagnoseTask,
  GrantStore,
  MAX_AUTO_APPROVALS,
  policyHash,
  type ResolveOptions,
  resolutionHistory,
  resolveTask,
} from '../src/resolve/index.js';
import { TaskStore } from '../src/tasks/index.js';
import { submitTask } from '../src/tasks/transaction.js';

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
    await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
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
const allPaths = ['package.json', 'pnpm-lock.yaml'];

describe('resolución determinista de bloqueos (issue #24)', () => {
  it('a: sin preautorización el diagnóstico es humano y resolve conserva el bloqueo', async () => {
    const f = await fixture();
    const { id, result } = await awaitingDeps(f);
    expect(result.state).toBe('AWAITING_APPROVAL');
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.reason).toBe('human_approval_required');
    expect(d.blockers.some((b) => b.kind === 'dependency_change' && b.authority === 'human')).toBe(true);
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record.outcome).toBe('kept_blocked');
    expect(r.task.state).toBe('AWAITING_APPROVAL');
    expect((await f.store.inspect(id)).approvals).toHaveLength(0);
  });

  it('b: con preautorización vigente aprueba con actor grant:, ledger íntegro, diario con 0 tokens y huella reproducible', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const grant = await grantFor(f, allPaths);
    const real = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('red prohibida en resolución');
    }) as typeof fetch;
    try {
      const d1 = await diagnoseTask(f.root, id, f.opts);
      const d2 = await diagnoseTask(f.root, id, f.opts);
      expect(d1.resolution).toBe('auto');
      expect(d1.reason).toBe('all_covered_by_grants');
      expect(d1.grants).toEqual([grant.id]);
      expect(d1.fingerprint).toBe(d2.fingerprint);
      expect(JSON.stringify(d1)).toBe(JSON.stringify(d2));
      const r = await resolveTask(f.root, id, f.opts);
      expect(r.record.outcome).toBe('auto_approved');
      expect(r.record.fingerprint).toBe(d1.fingerprint);
      expect(r.record.tokens).toBe(0);
      expect(r.task.state).toBe('COMPLETED');
    } finally {
      globalThis.fetch = real;
    }
    const task = await f.store.inspect(id);
    const approval = task.approvals.at(-1);
    expect(approval?.actor).toBe(`grant:${grant.id}`);
    expect(grant.id).toMatch(/^grt_[a-z0-9]{20}$/);
    const events = await f.store.ledger(id);
    expect(events.at(-1)?.actor).toBe(`grant:${grant.id}`);
    expect(await f.store.verifyLedger(id)).toBe(true);
    const history = await resolutionHistory(f.root, id);
    expect(history.at(-1)).toMatchObject({ outcome: 'auto_approved', tokens: 0, grants: [grant.id] });
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(1);
  });

  describe('c: preautorizaciones no aplicables conservan el bloqueo', () => {
    const expectIgnored = async (f: Fx, id: string, grantId: string, why: string, options: ResolveOptions = f.opts) => {
      const d = await diagnoseTask(f.root, id, options);
      expect(d.resolution).toBe('human');
      expect(d.ignored_grants).toContainEqual({ id: grantId, reason: why });
      const r = await resolveTask(f.root, id, options);
      expect(r.record.outcome).toBe('kept_blocked');
      expect(r.task.state).toBe('AWAITING_APPROVAL');
    };

    it('caducada (reloj inyectado)', async () => {
      const f = await fixture();
      const { id } = await awaitingDeps(f);
      const g = await grantFor(f, allPaths, { ttlMs: 3_600_000 });
      await expectIgnored(f, id, g.id, 'expired', { ...f.opts, now: () => Date.now() + 2 * 3_600_000 });
    });
    it('revocada', async () => {
      const f = await fixture();
      const { id } = await awaitingDeps(f);
      const g = await grantFor(f, allPaths);
      await f.grants.revoke(g.id);
      await expectIgnored(f, id, g.id, 'revoked');
    });
    it('de otro repositorio no se aplica ni se filtra al diagnóstico; classifyBlockers la descarta como other_repo', async () => {
      const f = await fixture();
      const other = await fixture();
      const { id } = await awaitingDeps(f);
      const foreign = await other.grants.create({
        root: other.root,
        categories: ['dependency_change'],
        paths: allPaths,
        reason: 'ajena',
        ttlMs: 3_600_000,
        createdBy: 'cli:tester',
        policy: await policyOf(other.root),
        origin: 'cli',
      });
      // Mismo almacén para ambos repositorios.
      const shared = { grantsBaseDir: other.base, authzBaseDir: f.base };
      const d = await diagnoseTask(f.root, id, shared);
      expect(d.resolution).toBe('human');
      expect(d.ignored_grants).toEqual([]);
      expect((await resolveTask(f.root, id, shared)).record.outcome).toBe('kept_blocked');
      const task = await f.store.inspect(id);
      const direct = classifyBlockers(task, {
        repo: realpathSync(f.root),
        policyHash: policyHash(await policyOf(f.root)),
        now: Date.now(),
        grants: [foreign],
        enforced: false,
        autoApprovals: 0,
      });
      expect(direct.resolution).toBe('human');
      expect(direct.ignored_grants).toEqual([{ id: foreign.id, reason: 'other_repo' }]);
    });
    it('política cambiada tras crear la preautorización', async () => {
      const f = await fixture();
      const { id } = await awaitingDeps(f);
      const g = await grantFor(f, allPaths);
      f.write(
        'foker.config.yaml',
        `${readFileSync(join(f.root, 'foker.config.yaml'), 'utf8')}policy:\n  approval_required:\n    paths: ['docs/**']\n`,
      );
      await f.trust();
      await expectIgnored(f, id, g.id, 'policy_changed');
    });
    it('max_uses agotado', async () => {
      const f = await fixture();
      const { id } = await awaitingDeps(f);
      const g = await grantFor(f, allPaths, { maxUses: 1 });
      const ok = await f.grants.consume([g.id], {
        repo: g.repo,
        policyHash: g.policy_hash,
        commandsHash: g.commands_hash as string,
        now: Date.now(),
      });
      expect(ok).toBe(true);
      await expectIgnored(f, id, g.id, 'exhausted');
    });
    it('digest alterado a mano en el JSON', async () => {
      const f = await fixture();
      const { id } = await awaitingDeps(f);
      const g = await grantFor(f, ['package.json']);
      const raw = JSON.parse(readFileSync(f.grants.path, 'utf8')) as { paths: string[] }[];
      (raw[0] as { paths: string[] }).paths = ['package.json', 'pnpm-lock.yaml'];
      writeFileSync(f.grants.path, JSON.stringify(raw));
      await expectIgnored(f, id, g.id, 'tampered');
    });
  });

  it('d: la preautorización solo cubre package.json y la tarea toca también AGENTS.md: humano', async () => {
    const f = await fixture();
    const task = await f.store.begin({ description: 'mixta', scope: { paths: ['**'] } });
    f.write('package.json', PKG_DEP);
    f.write('pnpm-lock.yaml', lock(NEW_DEPS));
    f.write('AGENTS.md', '# Reglas\n- nueva\n');
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.base });
    expect(result.state).toBe('AWAITING_APPROVAL');
    await grantFor(f, allPaths);
    const d = await diagnoseTask(f.root, task.task_id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.reason).toBe('human_approval_required');
    const agents = d.blockers.find((b) => b.file === 'AGENTS.md');
    expect(agents?.authority).toBe('human');
    expect(d.blockers.filter((b) => b.authority === 'grant').map((b) => b.file)).toEqual([
      'package.json',
      'pnpm-lock.yaml',
    ]);
    // Categoría equivocada para AGENTS.md: tampoco cubre.
    await grantFor(f, ['package.json'], {}, ['dependency_change']);
    expect((await diagnoseTask(f.root, task.task_id, f.opts)).resolution).toBe('human');
    expect((await resolveTask(f.root, task.task_id, f.opts)).task.state).toBe('AWAITING_APPROVAL');
  });

  it('e: un borrado fuera de alcance es siempre humano aunque exista preautorización', async () => {
    const f = await fixture();
    const task = await f.store.begin({ description: 'borrado', scope: { paths: ['src/**'] } });
    rmSync(join(f.root, 'data.json'));
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.base });
    expect(result.state).toBe('AWAITING_APPROVAL');
    await grantFor(f, ['data.json', 'src/**'], {}, ['dependency_change', 'approval_path']);
    const d = await diagnoseTask(f.root, task.task_id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.blockers.some((b) => b.kind === 'deletion_outside_scope' && b.authority === 'human')).toBe(true);
    expect((await resolveTask(f.root, task.task_id, f.opts)).record.outcome).toBe('kept_blocked');
    expect((await f.store.inspect(task.task_id)).state).toBe('AWAITING_APPROVAL');
  });

  describe('f: rutas protegidas y secretos', () => {
    it('ruta protegida: BLOCKED y diagnóstico humano', async () => {
      const f = await fixture();
      const task = await f.store.begin({ description: 'prot', scope: { paths: ['**'] } });
      f.write('.claude/settings.json', '{}\n');
      const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.base });
      expect(result.state).toBe('BLOCKED');
      const d = await diagnoseTask(f.root, task.task_id, f.opts);
      expect(d.resolution).toBe('human');
      expect(d.blockers.some((b) => b.kind === 'protected_path')).toBe(true);
      expect((await resolveTask(f.root, task.task_id, f.opts)).task.state).toBe('BLOCKED');
    });
    it('secreto sintético añadido: BLOCKED y diagnóstico humano', async () => {
      const f = await fixture();
      const task = await f.store.begin({ description: 'secreto', scope: { paths: ['**'] } });
      const fake = `AKIA${'Q7ZX'.repeat(4)}`;
      f.write('src/cfg.ts', `export const k = '${fake}';\n`);
      const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.base });
      expect(result.state).toBe('BLOCKED');
      const d = await diagnoseTask(f.root, task.task_id, f.opts);
      expect(d.resolution).toBe('human');
      expect(d.blockers.some((b) => b.kind === 'secret_added')).toBe(true);
      expect(JSON.stringify(d)).not.toContain(fake);
    });
    it('GrantStore.create rechaza rutas protegidas, secretos, comodines amplios, MCP, actores no humanos y TTL excesivo', async () => {
      const f = await fixture();
      const policy = await policyOf(f.root);
      const base = {
        root: f.root,
        categories: ['approval_path' as const],
        reason: 'x',
        ttlMs: 3_600_000,
        createdBy: 'cli:t',
        policy,
        origin: 'cli' as const,
      };
      for (const paths of [
        ['.claude/x.md'],
        ['foker.config.yaml'],
        ['.env'],
        ['.env.local'],
        ['keys/a.pem'],
        ['**'],
        ['*'],
        ['**/*'],
        ['/etc/passwd'],
        ['../x'],
      ])
        await expect(f.grants.create({ ...base, paths }), paths[0]).rejects.toThrow();
      await expect(f.grants.create({ ...base, paths: ['AGENTS.md'], origin: 'mcp' })).rejects.toThrow(/MCP/);
      await expect(f.grants.create({ ...base, paths: ['AGENTS.md'], createdBy: 'agent:x' })).rejects.toThrow(/cli:/);
      await expect(f.grants.create({ ...base, paths: ['AGENTS.md'], createdBy: 'mcp' })).rejects.toThrow();
      await expect(f.grants.create({ ...base, paths: ['AGENTS.md'], ttlMs: 31 * 86_400_000 })).rejects.toThrow(
        /30 días/,
      );
      await expect(f.grants.create({ ...base, paths: ['AGENTS.md'], ttlMs: 0 })).rejects.toThrow();
      await expect(f.grants.create({ ...base, paths: ['AGENTS.md'], maxUses: 0 })).rejects.toThrow();
      expect(await f.grants.forRepo(f.root)).toEqual([]);
      const ok = await f.grants.create({ ...base, paths: ['AGENTS.md'], ttlMs: 30 * 86_400_000 });
      expect(ok.paths).toEqual(['AGENTS.md']);
    });
  });

  it('g: modo enforced no resuelve automáticamente (classifyBlockers y TaskStore.autoApprove)', async () => {
    const caps = await sshCapabilities();
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    const g = await grantFor(f, allPaths);
    const task = await f.store.inspect(id);
    const ctx = {
      repo: g.repo,
      policyHash: g.policy_hash,
      commandsHash: g.commands_hash as string,
      now: Date.now(),
      grants: [g],
      enforced: true,
      autoApprovals: 0,
    };
    const pure = classifyBlockers(task, ctx);
    expect(pure.resolution).toBe('human');
    expect(pure.reason).toBe('signature_required');
    expect(classifyBlockers(task, { ...ctx, enforced: false, evidenceMatches: true }).resolution).toBe('auto');
    // Sin evidencia comprobada no hay aprobación automática (fail-closed).
    expect(classifyBlockers(task, { ...ctx, enforced: false }).reason).toBe('evidence_mismatch');
    if (!caps.supported) return; // sin OpenSSH no se puede montar el registro firmado
    const keys = temp('res-keys-');
    const priv = join(keys, 'admin');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'admin', '-f', priv]);
    const pub = readFileSync(`${priv}.pub`, 'utf8').trim();
    const identities = [
      {
        id: 'admin',
        type: 'policy_admin',
        public_key: pub,
        operations: [
          'registry.genesis',
          'registry.add',
          'registry.update',
          'registry.revoke',
          'security.level',
          'trust.grant',
        ],
        scope: { repos: ['*'] },
        assurance: 'L2',
        key_options: { verify_required: false },
        status: 'active',
        valid_from: '2026-01-01T00:00:00Z',
        valid_until: null,
        revocation: null,
      },
    ];
    const { challenge } = await genesisChallenge(
      f.root,
      { identities, profile: 'standard', authorizer: 'admin', requester: 'cli:test' },
      { baseDir: f.base },
    );
    const file = join(keys, 'c.json');
    writeFileSync(file, challengeBytes(challenge as AuthzChallenge));
    const signature = await signFile({ keyPath: priv, file });
    await applyRegistryChange(f.root, { challenge, signature }, { baseDir: f.base });
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.reason).toBe('signature_required');
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record.outcome).toBe('kept_blocked');
    expect(r.task.state).toBe('AWAITING_APPROVAL');
    await expect(
      f.store.autoApprove(id, async () => ({ actor: `grant:${g.id}`, reason: 'x', commit: async () => true })),
    ).rejects.toThrow(/desafío firmado/);
    expect((await f.store.inspect(id)).approvals).toHaveLength(0);
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(0);
  });

  it('h: con 3 aprobaciones automáticas previas en el diario, el límite de ciclo exige humano', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths);
    const dir = join(f.root, '.foker/resolutions');
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ schema: 'foker.resolution/1', task_id: id, outcome: 'auto_approved' });
    writeFileSync(join(dir, `${id}.jsonl`), `${`${line}\n`.repeat(MAX_AUTO_APPROVALS)}`);
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.resolution).toBe('human');
    expect(d.reason).toBe('loop_limit');
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record.outcome).toBe('kept_blocked');
    expect(r.task.state).toBe('AWAITING_APPROVAL');
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(0);
    // Con un límite mayor sí resuelve.
    expect((await resolveTask(f.root, id, { ...f.opts, maxAutoApprovals: 4 })).task.state).toBe('COMPLETED');
  });

  it('i: dos resolveTask en paralelo con max_uses=1 aprueban exactamente una vez', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths, { maxUses: 1 });
    const settled = await Promise.allSettled([resolveTask(f.root, id, f.opts), resolveTask(f.root, id, f.opts)]);
    const applied = settled.filter((s) => s.status === 'fulfilled' && s.value.record.outcome === 'auto_approved');
    expect(applied).toHaveLength(1);
    for (const s of settled)
      if (s.status === 'rejected')
        expect(String((s.reason as Error).message)).toMatch(/FKR-TSK-002|FKR-VAL-003|no permitida|ocupad/i);
    const task = await f.store.inspect(id);
    expect(task.state).toBe('COMPLETED');
    expect(task.approvals.filter((a) => a.actor.startsWith('grant:'))).toHaveLength(1);
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(1);
    expect(await f.store.verifyLedger(id)).toBe(true);
  });

  it('j: un candidato modificado tras AWAITING_APPROVAL no se aprueba', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths, { maxUses: 5 });
    appendFileSync(join(f.root, 'src/a.ts'), 'export const sneaky = 1;\n');
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record.outcome).toBe('invalidated');
    const task = await f.store.inspect(id);
    expect(task.state).toBe('RUNNING');
    expect(task.approvals.filter((a) => a.actor.startsWith('grant:'))).toHaveLength(0);
    // Fail-safe documentado: la preautorización se consume antes de la comprobación de integridad.
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBeLessThanOrEqual(1);
    expect(await f.store.verifyLedger(id)).toBe(true);
  });

  it('k: diario de resoluciones truncado o ilegible produce FKR-VAL-003 sin aprobar', async () => {
    const f = await fixture();
    const { id } = await awaitingDeps(f);
    await grantFor(f, allPaths);
    const dir = join(f.root, '.foker/resolutions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), '{"schema":"foker.resolution/1","outcome":"auto_appr');
    await expect(diagnoseTask(f.root, id, f.opts)).rejects.toThrow(/FKR-VAL-003|ilegible/);
    await expect(resolveTask(f.root, id, f.opts)).rejects.toMatchObject({ code: 'FKR-VAL-003' });
    expect((await f.store.inspect(id)).state).toBe('AWAITING_APPROVAL');
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(0);
  });

  it('l: el motor de resolución no usa red ni proveedores de IA', () => {
    const dir = join(__dirname, '../src/resolve');
    for (const name of ['grants.ts', 'diagnose.ts', 'index.ts']) {
      const text = readFileSync(join(dir, name), 'utf8');
      expect(text, name).not.toMatch(
        /\bfetch\s*\(|node:(https?|net|tls|dgram)|undici|XMLHttpRequest|WebSocket|API_KEY/,
      );
    }
  });
});
