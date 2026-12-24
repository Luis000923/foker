/**
 * FTIE-7.1 · Linealización de autorizaciones L2 frente a revocación (A1, opción B).
 *
 * Intercalados deterministas: el punto de intercalado se dispara desde el reloj o el `now` inyectados y solo
 * cuando el contexto asíncrono ya tiene `registry.lock` (`heldLocks()`), no por temporizadores. Las operaciones
 * concurrentes se lanzan fuera del contexto de locks con `AsyncLocalStorage.snapshot()`. Repositorios, anclas y
 * claves son sintéticos y temporales.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { builtPath } from '../../../scripts/lib/built.mjs';
import { applyRegistryChange, genesisChallenge, registryChallenge } from '../src/authz/admin.js';
import { refreshAuthz, resolveAuthz } from '../src/authz/authority.js';
import { type AuthzChallenge, challengeBytes } from '../src/authz/challenge.js';
import { AuthorizationError } from '../src/authz/model.js';
import { authzDir, readRegistry, withRegistryLock } from '../src/authz/registry.js';
import { consume, listReplayState } from '../src/authz/replay.js';
import { signFile } from '../src/authz/sshsig.js';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { recoverRepository, TaskStore } from '../src/tasks/index.js';
import { acquireLock, heldLocks, lockKey, withLock } from '../src/tasks/storage.js';
import { submitTask } from '../src/tasks/transaction.js';

const KILLABLE = process.platform !== 'win32';
const outside = AsyncLocalStorage.snapshot();

const dirs: string[] = [];
afterEach(() => {
  // Windows releases directory entries asynchronously after the last handle closes: bounded retry on EBUSY/EPERM.
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

interface Key {
  priv: string;
  pub: string;
}
const keys = mkdtempSync(join(tmpdir(), 'ftie7-keys-'));
afterAll(() => rmSync(keys, { recursive: true, force: true }));
function key(name: string): Key {
  const priv = join(keys, name);
  if (!existsSync(priv)) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', priv]);
  return { priv, pub: readFileSync(`${priv}.pub`, 'utf8').trim() };
}
const identity = (id: string, type: string, k: Key, operations: string[]) => ({
  id,
  type,
  public_key: k.pub,
  operations,
  scope: { repos: ['*'] },
  assurance: 'L2',
  key_options: { verify_required: false },
  status: 'active',
  valid_from: '2026-01-01T00:00:00Z',
  valid_until: null,
  revocation: null,
});
const ADMIN_OPS = ['registry.genesis', 'registry.add', 'registry.update', 'registry.revoke', 'trust.grant'];
const APPROVER_OPS = ['task.approve', 'task.reject', 'task.unblock', 'task.scope_expand'];

async function sign(challenge: AuthzChallenge, k: Key): Promise<string> {
  const file = join(temp('ftie7-sig-'), 'c.json');
  writeFileSync(file, challengeBytes(challenge));
  return signFile({ keyPath: k.priv, file });
}

const CHECK = 'process.exit(0);\n';

/** Repositorio con una tarea en AWAITING_APPROVAL (cambio en AGENTS.md) y, si se pide, registro enforced. */
async function fixture(options: { enforced?: boolean; clock?: () => number; lockWaitMs?: number } = {}) {
  const root = temp('ftie7-repo-');
  const base = temp('ftie7-base-');
  const tools = temp('ftie7-tools-');
  writeFileSync(join(tools, 'check.mjs'), CHECK);
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write(
    'foker.config.yaml',
    [
      'version: 1',
      'validation:',
      '  isolation: { mode: snapshot }',
      '  profiles:',
      '    default: { checks: [content] }',
      '  checks:',
      `    content: { run: ["node", ${JSON.stringify(join(tools, 'check.mjs'))}], timeout_s: 60 }`,
      '',
    ].join('\n'),
  );
  write('AGENTS.md', '# Reglas\n');
  write('src/a.ts', 'export const a = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ftie@example.invalid');
  git(root, 'config', 'user.name', 'ftie');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
  const store = new TaskStore(root, {
    authzBaseDir: base,
    registryLockWaitMs: options.lockWaitMs ?? 10_000,
    ...(options.clock ? { clock: options.clock } : {}),
  });
  const task = await store.begin({ description: 'ftie7', scope: { paths: ['**'] } });
  write('AGENTS.md', '# Reglas\n- nueva\n');
  expect((await submitTask(root, task.task_id, { trustBaseDir: base })).state).toBe('AWAITING_APPROVAL');
  const common = join(root, '.git');
  const admin = key('admin');
  const approver = key('approver');
  if (options.enforced !== false) {
    const identities = [
      identity('admin', 'policy_admin', admin, ADMIN_OPS),
      identity('approver', 'approver', approver, APPROVER_OPS),
    ];
    const { challenge } = await genesisChallenge(
      root,
      { identities, profile: 'standard', authorizer: 'admin', requester: 'cli:test' },
      { baseDir: base },
    );
    await applyRegistryChange(root, { challenge, signature: await sign(challenge, admin) }, { baseDir: base });
  }
  const signedApprove = async () => {
    const { challenge } = await store.challenge(task.task_id, 'task.approve', {
      authorizer: 'approver',
      requester: 'cli:test',
    });
    return { challenge, signature: await sign(challenge, approver) };
  };
  const signedRevoke = async () => {
    const { challenge } = await registryChallenge(
      root,
      { change: { op: 'revoke', identity_id: 'approver', reason: 'ftie7' }, authorizer: 'admin', requester: 'x' },
      { baseDir: base },
    );
    return { challenge, signature: await sign(challenge, admin) };
  };
  return { root, base, common, store, id: task.task_id, signedApprove, signedRevoke };
}

const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (error) {
    return error instanceof AuthorizationError
      ? error.reason
      : `${(error as { code?: string }).code ?? 'error'}:${(error as Error).message}`;
  }
};
const revoked = async (common: string) =>
  ((await readRegistry(common))?.entries ?? []).some(
    (e) => (e.challenge.params['change'] as { op?: string } | undefined)?.op === 'revoke',
  );
const consumedOk = async (common: string) =>
  (await listReplayState(common)).consumed.filter((c) => c.operation === 'task.approve');
const inRegistrySection = () => heldLocks().some((h) => h.order === 'registry');

describe('FTIE-7.1 · linealización revocación / consumo L2', () => {
  it('revocación confirmada antes del consumo: approve rechazado, nonce sin gastar, sin evento', async () => {
    const f = await fixture();
    const auth = await f.signedApprove();
    await applyRegistryChange(f.root, await f.signedRevoke(), { baseDir: f.base });
    expect(await outcome(f.store.approve(f.id, 'cli:test', undefined, { authorization: auth }))).toBe(
      'identity_revoked',
    );
    expect((await f.store.inspect(f.id)).state).toBe('AWAITING_APPROVAL');
    expect(await consumedOk(f.common)).toEqual([]);
  });

  it('consumo confirmado antes de la revocación: la transición queda y la revocación posterior no la deshace', async () => {
    const f = await fixture();
    await f.store.approve(f.id, 'cli:test', undefined, { authorization: await f.signedApprove() });
    await applyRegistryChange(f.root, await f.signedRevoke(), { baseDir: f.base });
    expect(['APPROVED', 'COMPLETED']).toContain((await f.store.inspect(f.id)).state);
    expect((await consumedOk(f.common)).map((c) => c.status)).toEqual(['applied']);
    expect(await revoked(f.common)).toBe(true);
  });

  it('revocación concurrente que toma registry.lock primero: el approve en espera la observa y se rechaza', async () => {
    const f = await fixture();
    const auth = await f.signedApprove();
    let approve: Promise<string> | undefined;
    const now = () => {
      // Dentro de la sección de la revocación (registry.lock tomado), antes de escribir el registro.
      if (!approve && inRegistrySection())
        approve = outside(() => outcome(f.store.approve(f.id, 'cli:test', undefined, { authorization: auth })));
      return Date.now();
    };
    await applyRegistryChange(f.root, await f.signedRevoke(), { baseDir: f.base, now });
    expect(approve).toBeDefined();
    expect(await approve).toBe('identity_revoked');
    expect((await f.store.inspect(f.id)).state).toBe('AWAITING_APPROVAL');
    expect(await consumedOk(f.common)).toEqual([]);
  });

  it('A1 invertido: revocación lanzada durante el approve espera al consumo y se aplica después', async () => {
    let revoke: Promise<string> | undefined;
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    let revokeAuth: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['signedRevoke']>> | undefined;
    let eventsAtRevokeEnd = -1;
    const clock = () => {
      // Dentro de la sección del approve (registry.lock tomado): la revocación debe esperar al lock.
      if (f && revokeAuth && !revoke && inRegistrySection()) {
        const g = f;
        const auth = revokeAuth;
        revoke = outside(async () => {
          const r = await outcome(applyRegistryChange(g.root, auth, { baseDir: g.base }));
          eventsAtRevokeEnd = (await g.store.ledger(g.id)).length;
          return r;
        });
      }
      return Date.now();
    };
    f = await fixture({ clock });
    const auth = await f.signedApprove();
    revokeAuth = await f.signedRevoke();
    expect(await outcome(f.store.approve(f.id, 'cli:test', undefined, { authorization: auth }))).toBe('ok');
    expect(revoke).toBeDefined();
    expect(await revoke).toBe('ok');
    // La revocación se confirmó cuando el evento del approve ya estaba en el ledger.
    const events = await f.store.ledger(f.id);
    expect(events.some((e) => e.authorization?.identity === 'approver')).toBe(true);
    expect(eventsAtRevokeEnd).toBe(events.length);
    expect(await revoked(f.common)).toBe(true);
    expect((await consumedOk(f.common)).map((c) => c.status)).toEqual(['applied']);
  });

  it('espera del lock de tarea: approve retiene registry.lock y una revocación posterior espera detrás', async () => {
    const f = await fixture();
    const auth = await f.signedApprove();
    const revokeAuth = await f.signedRevoke();
    const taskLock = await acquireLock(join(f.root, '.foker/tasks', `${f.id}.lock`));
    const order: string[] = [];
    const approve = outcome(f.store.approve(f.id, 'cli:test', undefined, { authorization: auth })).then((r) => {
      order.push('approve');
      return r;
    });
    // Barrera por estado observable: approve ya tiene registry.lock (y espera el de la tarea).
    const registryLock = join(authzDir(f.common), 'registry.lock');
    while (!existsSync(registryLock)) await new Promise((r) => setImmediate(r));
    const revoke = outcome(applyRegistryChange(f.root, revokeAuth, { baseDir: f.base })).then((r) => {
      order.push('revoke');
      return r;
    });
    await taskLock.release();
    expect(await approve).toBe('ok');
    expect(await revoke).toBe('ok');
    expect(order).toEqual(['approve', 'revoke']);
    expect(['APPROVED', 'COMPLETED']).toContain((await f.store.inspect(f.id)).state);
  });

  it('orden global: registry.lock pedido con un lock de tarea tomado falla al instante (sin esperar)', async () => {
    const f = await fixture();
    const auth = await f.signedApprove();
    const started = Date.now();
    const r = await outcome(
      withLock(
        join(f.root, '.foker/tasks', `${f.id}.lock`),
        () => f.store.approve(f.id, 'cli:test', undefined, { authorization: auth }),
        { order: 'task' },
      ),
    );
    expect(r).toMatch(/^FKR-INT-001:Orden de locks invertido/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await consumedOk(f.common)).toEqual([]);
  });

  it('reentrada: registry.lock dentro de registry.lock falla al instante; una revocación dentro también', async () => {
    const f = await fixture();
    const revokeAuth = await f.signedRevoke();
    const r1 = await outcome(withRegistryLock(f.common, () => withRegistryLock(f.common, async () => 1)));
    expect(r1).toMatch(/^FKR-INT-001:Reentrada/);
    const r2 = await outcome(
      withRegistryLock(f.common, () => applyRegistryChange(f.root, revokeAuth, { baseDir: f.base })),
    );
    expect(r2).toMatch(/^FKR-INT-001:Reentrada/);
    expect(await revoked(f.common)).toBe(false);
    expect(heldLocks()).toEqual([]);
  });

  it('la decisión firmada se toma una vez: borrar options.authorization durante la espera no salta la firma', async () => {
    const f = await fixture();
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const holder = outside(() => withRegistryLock(f.common, () => gate));
    const dir = authzDir(f.common);
    while (!existsSync(join(dir, 'registry.lock'))) await new Promise((r) => setTimeout(r, 5));
    const options: { authorization?: Awaited<ReturnType<typeof f.signedApprove>> } = {
      authorization: await f.signedApprove(),
    };
    const approving = outside(() => outcome(f.store.approve(f.id, 'cli:test', undefined, options)));
    // approve ya comprobó la firma y espera registry.lock: el llamador muta sus opciones.
    while (!readdirSync(dir).some((n) => n.startsWith('registry.lock.') && n.endsWith('.tmp')))
      await new Promise((r) => setTimeout(r, 5));
    delete options.authorization;
    release();
    await holder;
    expect(await approving).toBe('ok');
    // Se consumió por la rama firmada: nonce aplicado (la rama sin firma no deja marcador).
    expect((await consumedOk(f.common)).map((c) => c.status)).toEqual(['applied']);
  });

  it('withLock: reentrada sin orden falla al instante; un callback tras liberar no hereda el lock', async () => {
    const dir = temp('ftie7-lock-');
    const path = join(dir, 'x.lock');
    const started = Date.now();
    await expect(withLock(path, () => withLock(path, async () => 1))).rejects.toMatchObject({ code: 'FKR-INT-001' });
    expect(Date.now() - started).toBeLessThan(2000);
    let later: (() => Promise<string>) | undefined;
    await withLock(
      path,
      async () => {
        later = () => withLock(path, async () => 'ok');
      },
      { order: 'task' },
    );
    expect(await later?.()).toBe('ok');
    // Identidad del lock: Windows compara sin mayúsculas; el resto respeta el volumen. Un alias simbólico del
    // directorio es el mismo lock.
    expect(lockKey('/A/B.lock', 'win32')).toBe(lockKey('/a/b.lock', 'win32'));
    expect(lockKey('/A/B.lock', 'linux')).not.toBe(lockKey('/a/b.lock', 'linux'));
    if (process.platform !== 'win32') {
      symlinkSync(dir, join(dir, '..', `${dir.split('/').pop()}-alias`));
      const alias = join(`${dir}-alias`, 'x.lock');
      dirs.push(`${dir}-alias`);
      expect(lockKey(alias)).toBe(lockKey(path));
      await expect(withLock(path, () => withLock(alias, async () => 1))).rejects.toMatchObject({ code: 'FKR-INT-001' });
    }
  });

  it('consumo concurrente del mismo nonce: una sola transición, el resto replay', async () => {
    const f = await fixture();
    const auth = await f.signedApprove();
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        outside(() => outcome(f.store.approve(f.id, 'cli:test', undefined, { authorization: auth }))),
      ),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect((await consumedOk(f.common)).map((c) => c.status)).toEqual(['applied']);
    const transitions = (await f.store.ledger(f.id)).filter((e) => e.authorization);
    expect(transitions).toHaveLength(1);
  });

  it('timeout acotado: registry.lock ajeno retenido → FKR-VAL-003 sin consumir ni cambiar estado', async () => {
    // Short wait: the timeout path is bounded by the option, not by the (slow on Windows) fixture. A 10s wait plus
    // the git/ssh-keygen setup exceeded the test timeout there, vitest abandoned the body with the lock and the
    // in-flight approve still holding handles, and afterEach's rmdir failed with EBUSY.
    const WAIT = 1_500;
    const f = await fixture({ lockWaitMs: WAIT });
    const auth = await f.signedApprove();
    const held = await acquireLock(join(authzDir(f.common), 'registry.lock'));
    try {
      const started = Date.now();
      const r = await outcome(f.store.approve(f.id, 'cli:test', undefined, { authorization: auth }));
      const waited = Date.now() - started;
      expect(r).toMatch(/^FKR-VAL-003:Registro de autorización ocupado/);
      expect(waited).toBeGreaterThanOrEqual(WAIT - 200);
      expect(waited).toBeLessThan(WAIT + 8_000);
    } finally {
      await held.release();
    }
    expect((await f.store.inspect(f.id)).state).toBe('AWAITING_APPROVAL');
    expect(await consumedOk(f.common)).toEqual([]);
    // Liberado el lock, la misma autorización se puede usar: el timeout no la gastó.
    expect(await outcome(f.store.approve(f.id, 'cli:test', undefined, { authorization: auth }))).toBe('ok');
  }, 30_000);

  it('repeated acquireLock timeouts leave no temp files or handles; the directory is removed without retries', async () => {
    const dir = temp('ftie7-lockleak-');
    const path = join(dir, 'x.lock');
    const held = await acquireLock(path);
    for (let i = 0; i < 20; i++)
      await expect(acquireLock(path, { waitMs: 0, busy: 'ocupado' })).rejects.toThrow(/ocupado/);
    expect(readdirSync(dir)).toEqual(['x.lock']);
    await held.release();
    expect(readdirSync(dir)).toEqual([]);
    // Without retries: any leaked handle would make this fail on Windows.
    rmSync(dir, { recursive: true });
    expect(existsSync(dir)).toBe(false);
  });

  it('refreshAuthz: cadena sin cambios reutiliza el estado verificado; una revocación obliga a releer', async () => {
    const f = await fixture();
    const first = await resolveAuthz(f.root, { baseDir: f.base });
    expect(await refreshAuthz(f.root, first, { baseDir: f.base })).toBe(first);
    await applyRegistryChange(f.root, await f.signedRevoke(), { baseDir: f.base });
    const next = await refreshAuthz(f.root, first, { baseDir: f.base });
    expect(next).not.toBe(first);
    expect(next.mode === 'enforced' && first.mode === 'enforced' && next.state.seq).toBe(
      first.mode === 'enforced' ? first.state.seq + 1 : -1,
    );
  });

  it('legacy: approve sin firma no toma registry.lock ni crea estado de autorización', async () => {
    const f = await fixture({ enforced: false });
    await f.store.approve(f.id, 'cli:test');
    expect(['APPROVED', 'COMPLETED']).toContain((await f.store.inspect(f.id)).state);
    expect(existsSync(authzDir(f.common))).toBe(false);
  });
});

// Counterexample of formal/core/TaskTxn.tla (variant "blindabort"): a write fails after the event reached the ledger
// and the process goes on. Nobody is killed, so consume() itself decides what the marker says.
describe('marker of an authorization whose transition fails half way (formal/core/TaskTxn.tla)', () => {
  /** Approves while the anchor cannot be written: the event and the record are already on disk. */
  async function failedAfterCommit() {
    const f = await fixture();
    const auth = await f.signedApprove();
    const anchor = join(f.root, '.foker/tasks', `${f.id}.integrity.json`);
    const saved = readFileSync(anchor, 'utf8');
    let armed = false;
    const store = new TaskStore(f.root, {
      authzBaseDir: f.base,
      clock: () => {
        // The clock is read inside the transition, once the marker exists and before anything is written.
        if (!armed && readdirSync(join(authzDir(f.common), 'consumed')).length > 1) {
          armed = true;
          rmSync(anchor);
          mkdirSync(join(anchor, 'busy'), { recursive: true });
        }
        return Date.now();
      },
    });
    expect(await outcome(store.approve(f.id, 'cli:test', undefined, { authorization: auth }))).not.toBe('ok');
    expect(armed).toBe(true);
    const event = readFileSync(join(f.root, '.foker/tasks', `${f.id}.events.jsonl`), 'utf8').includes('"approver"');
    expect(event).toBe(true);
    return { ...f, anchor, saved };
  }

  it('never says aborted when the ledger has the event; recover closes it as applied', async () => {
    const f = await failedAfterCommit();
    // The files cannot be repaired yet, so the result is not known: the marker stays open and spent.
    expect((await consumedOk(f.common)).map((c) => c.status)).toEqual(['consuming']);
    rmSync(f.anchor, { recursive: true });
    writeFileSync(f.anchor, f.saved);
    const report = await recoverRepository(f.root, f.store);
    expect(report.authorizations).toMatchObject([{ task_id: f.id, result: 'applied' }]);
    expect((await consumedOk(f.common)).map((c) => c.status)).toEqual(['applied']);
    expect(['APPROVED', 'COMPLETED']).toContain((await f.store.inspect(f.id)).state);
  });

  it.each([
    ['applied', 'finds the event', async (): Promise<boolean> => true],
    ['aborted', 'finds no event', async (): Promise<boolean> => false],
    ['consuming', 'cannot read the ledger', async (): Promise<boolean> => Promise.reject(new Error('unreadable'))],
    ['aborted', 'does not exist', undefined],
  ] as const)(
    'consume() records %s when the probe %s',
    async (status, _, found) => {
      const f = await fixture();
      const { challenge, signature } = await f.signedApprove();
      const failing = consume(
        f.common,
        challenge,
        signature,
        'approver',
        () => Promise.reject(new Error('disk full')),
        ...(found ? [{ applied: found }] : []),
      );
      await expect(failing).rejects.toThrow('disk full');
      expect((await consumedOk(f.common)).map((c) => c.status)).toEqual([status]);
    },
    30_000,
  );
});

// Interrupción dentro de la sección crítica (proceso hijo con SIGKILL) y recuperación posterior.
const CHILD = `
const [engineUrl, root, base, id, auth] = process.argv.slice(2);
const { TaskStore } = await import(engineUrl);
try {
  await new TaskStore(root, { authzBaseDir: base }).approve(id, 'cli:test', undefined, { authorization: JSON.parse(auth) });
  process.stdout.write('ok');
} catch (error) {
  process.stdout.write('error:' + (error.reason ?? error.code ?? error.message));
}
`;
let script: string | undefined;
function child(args: string[], fault: string): Promise<{ out: string; signal: NodeJS.Signals | null }> {
  if (!script) {
    script = join(mkdtempSync(join(tmpdir(), 'ftie7-child-')), 'child.mjs');
    writeFileSync(script, CHILD);
  }
  const path = script;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path, pathToFileURL(builtPath('engine')).href, ...args], {
      env: { ...process.env, FOKER_FAULT_INJECT: fault },
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.on('close', (_code, signal) => resolve({ out, signal }));
  });
}

describe.skipIf(!KILLABLE)('FTIE-7.1 · interrupción en la sección crítica', () => {
  for (const point of ['authz.after-marker', 'task.after-append', 'authz.after-apply']) {
    it(`SIGKILL en ${point}: registry.lock huérfano se recupera; recover converge; la revocación posterior se aplica`, async () => {
      const f = await fixture();
      const auth = await f.signedApprove();
      const r = await child([f.root, f.base, f.id, JSON.stringify(auth)], point);
      expect(r.signal).toBe('SIGKILL');
      expect(existsSync(join(authzDir(f.common), 'registry.lock'))).toBe(true);
      await recoverRepository(f.root, f.store);
      const state = (await f.store.inspect(f.id)).state;
      const applied = (await f.store.ledger(f.id)).some((e) => e.authorization?.identity === 'approver');
      expect(applied ? ['APPROVED', 'COMPLETED'] : ['AWAITING_APPROVAL']).toContain(state);
      // El nonce sigue gastado en cualquier caso (marcador applied o aborted): no se puede reutilizar.
      expect((await consumedOk(f.common)).length).toBe(1);
      expect(await outcome(f.store.approve(f.id, 'cli:test', undefined, { authorization: auth }))).not.toBe('ok');
      // El lock huérfano (pid muerto) no bloquea la revocación posterior.
      expect(await outcome(applyRegistryChange(f.root, await f.signedRevoke(), { baseDir: f.base }))).toBe('ok');
    }, 30_000);
  }
});
