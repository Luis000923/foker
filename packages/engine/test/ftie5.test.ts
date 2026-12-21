/**
 * FTIE-5 · Fault injection, concurrencia y recuperación idempotente.
 *
 * Los procesos hijo cargan el `dist/` comprobado (scripts/lib/built.mjs, contrato P2-08) y terminan con
 * SIGKILL en el punto indicado por FOKER_FAULT_INJECT. Repositorios, trust y desafíos son sintéticos y
 * temporales: nunca se usa la configuración personal ni tareas reales.
 */
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust } from '../src/authz/trust.js';

/** La inyección de fallos mata el proceso con SIGKILL; Windows no tiene esa señal (el proceso termina con signal null). */
const KILLABLE = process.platform !== 'win32';

import { builtPath } from '../../../scripts/lib/built.mjs';
import { challengeDigest } from '../src/authz/challenge.js';
import { authzDir } from '../src/authz/registry.js';
import { readMarker, recordPending } from '../src/authz/replay.js';
import { NOTES_REF } from '../src/integrity/commit.js';
import { verifyCommit } from '../src/integrity/verify-commit.js';
import { recoverRepository, TaskStore } from '../src/tasks/index.js';
import { acquireLock, processStartTime } from '../src/tasks/storage.js';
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

const engineUrl = pathToFileURL(builtPath('engine')).href;
const replayUrl = pathToFileURL(builtPath('engine', 'authz/replay.js')).href;

/** Proceso hijo: ejecuta una operación del motor y escribe `ok` o el error. */
const CHILD = `
const [engineUrl, replayUrl, op, root, id, extra] = process.argv.slice(2);
const { TaskStore } = await import(engineUrl);
const { consume } = await import(replayUrl);
try {
  if (op === 'approve') await new TaskStore(root).approve(id, 'cli:test');
  else if (op === 'commit') await new TaskStore(root).commit(id, { message: 'ftie5' });
  else if (op === 'consume') {
    const challenge = JSON.parse(extra);
    await consume(id, challenge, 'sig', 'signer', async () => {});
  }
  process.stdout.write('ok');
} catch (error) {
  process.stdout.write('error:' + (error.reason ?? error.code ?? error.message));
}
`;

// El script vive fuera del repositorio de prueba: dentro, el Approval Integrity Gate lo vería como cambio.
let script: string | undefined;
function child(_dir: string, args: string[], fault?: string): Promise<{ out: string; signal: NodeJS.Signals | null }> {
  if (!script) {
    script = join(mkdtempSync(join(tmpdir(), 'ftie5-child-')), 'child.mjs');
    writeFileSync(script, CHILD);
  }
  const path = script;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path, engineUrl, replayUrl, ...args], {
      env: { ...process.env, ...(fault ? { FOKER_FAULT_INJECT: fault } : {}) },
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.on('close', (_code, signal) => resolve({ out, signal }));
  });
}

async function repo() {
  const root = temp('ftie5-');
  const trustBaseDir = temp('ftie5-trust-');
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write(
    'foker.config.yaml',
    [
      'version: 1',
      'validation:',
      '  profiles:',
      '    default: { checks: [secrets] }',
      '  checks:',
      '    secrets: { builtin: secret-scan }',
      'policy:',
      '  approval_required:',
      '    paths: ["docs/**"]',
      '',
    ].join('\n'),
  );
  write('README.md', 'hola\n');
  write('docs/a.md', 'a\n');
  write('src/a.ts', 'export const a = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ftie@example.invalid');
  git(root, 'config', 'user.name', 'ftie');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  const store = new TaskStore(root);
  const begin = async (commit_required = false) =>
    (
      await store.begin({ description: 'ftie5', scope: { paths: ['src/**', 'docs/**'] } }, undefined, {
        commit_required,
      })
    ).task_id;
  const submit = (id: string) => submitTask(root, id, { trustBaseDir });
  /** Tarea en AWAITING_APPROVAL (cambio en docs/**). */
  const awaiting = async (commit_required = false) => {
    const id = await begin(commit_required);
    write('docs/a.md', `cambio ${id}\n`);
    expect((await submit(id)).state).toBe('AWAITING_APPROVAL');
    return id;
  };
  /** Tarea en VALIDATED (commit_required, sin aprobación). */
  const validated = async () => {
    const id = await begin(true);
    write('src/a.ts', `export const a = ${Date.now()};\n`);
    expect((await submit(id)).state).toBe('VALIDATED');
    return id;
  };
  return { root, write, store, awaiting, validated };
}

const recoverTwice = async (root: string, store: TaskStore) => {
  const first = await recoverRepository(root, store);
  const second = await recoverRepository(root, store);
  return { first, second };
};

describe.skipIf(!KILLABLE)('FTIE-5 · journal del ledger (inyección de fallos)', () => {
  const points = [
    'task.after-intent',
    'task.after-append',
    'task.after-record',
    'task.after-anchor',
    'durable.before-sync',
    'durable.before-rename',
    'durable.after-rename',
    'lock.acquired',
  ];
  for (const point of points)
    it(`approve interrumpido en ${point}: la recuperación converge y es idempotente`, async () => {
      const r = await repo();
      const id = await r.awaiting();
      const run = await child(r.root, ['approve', r.root, id], point);
      expect(run.signal).toBe('SIGKILL');
      const { first, second } = await recoverTwice(r.root, r.store);
      expect(first.human_required).toEqual([]);
      expect(second.tasks.find((t) => t.task_id === id)?.journal).toBe('none');
      expect(existsSync(join(r.root, '.foker/tasks', `${id}.txn.json`))).toBe(false);
      expect(await r.store.verifyLedger(id)).toBe(true);
      const task = await r.store.inspect(id);
      expect(['AWAITING_APPROVAL', 'COMPLETED']).toContain(task.state);
      const events = await r.store.ledger(id);
      expect(events.at(-1)?.to).toBe(task.state);
      expect(events.filter((e) => e.to === 'COMPLETED').length).toBe(task.state === 'COMPLETED' ? 1 : 0);
      // Tras recuperar, la operación funciona (o ya se aplicó), sin duplicados.
      if (task.state === 'AWAITING_APPROVAL') await r.store.approve(id, 'cli:test');
      expect((await r.store.ledger(id)).filter((e) => e.to === 'COMPLETED').length).toBe(1);
    });

  it('línea final incompleta del evento de la intención: se trunca y se hace rollback', async () => {
    const r = await repo();
    const id = await r.awaiting();
    await child(r.root, ['approve', r.root, id], 'task.after-intent');
    const txn = JSON.parse(readFileSync(join(r.root, '.foker/tasks', `${id}.txn.json`), 'utf8')) as { event: unknown };
    appendFileSync(join(r.root, '.foker/tasks', `${id}.events.jsonl`), JSON.stringify(txn.event).slice(0, 40));
    const out = await r.store.recover(id);
    expect(out).toEqual({ action: 'rolled_back', torn_tail_removed: true });
    expect(await r.store.verifyLedger(id)).toBe(true);
    expect((await r.store.inspect(id)).state).toBe('AWAITING_APPROVAL');
  });

  it('registro incompleto sin intención: falla cerrado y pide intervención humana', async () => {
    const r = await repo();
    const id = await r.awaiting();
    appendFileSync(join(r.root, '.foker/tasks', `${id}.events.jsonl`), '{"ts":"2026');
    await expect(r.store.approve(id, 'cli:test')).rejects.toThrow(/intervención humana/);
    const report = await recoverRepository(r.root, r.store);
    expect(report.human_required.join('\n')).toMatch(/registro incompleto/);
    expect((await r.store.inspect(id)).state).toBe('AWAITING_APPROVAL');
  });
});

describe('FTIE-5 · Lock Manager', () => {
  const lockPath = (root: string) => join(root, 'x.lock');
  const owner = (extra: Record<string, unknown>) =>
    JSON.stringify({
      schema: 'foker.lock/1',
      token: 't',
      host: hostname(),
      boot_id: null,
      start_time: null,
      acquired_at: '2026-01-01T00:00:00Z',
      ...extra,
    });
  const deadPid = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']));

  it('huérfano de un proceso terminado: se recupera', async () => {
    const d = temp('ftie5-lock-');
    writeFileSync(lockPath(d), owner({ pid: deadPid() }));
    const lock = await acquireLock(lockPath(d), { waitMs: 0 });
    expect(lock.recovered).toBe(true);
    await lock.release();
  });

  it('PID reutilizado (mismo pid vivo, otra hora de inicio): huérfano', async () => {
    if (!processStartTime(process.pid)) return;
    const d = temp('ftie5-lock-');
    writeFileSync(lockPath(d), owner({ pid: process.pid, start_time: '1' }));
    const lock = await acquireLock(lockPath(d), { waitMs: 0 });
    expect(lock.recovered).toBe(true);
    await lock.release();
  });

  it('reinicio del sistema (boot_id distinto): huérfano aunque el pid exista', async () => {
    if (!existsSync('/proc/sys/kernel/random/boot_id')) return;
    const d = temp('ftie5-lock-');
    writeFileSync(lockPath(d), owner({ pid: process.pid, boot_id: 'otro-arranque' }));
    const lock = await acquireLock(lockPath(d), { waitMs: 0 });
    expect(lock.recovered).toBe(true);
    await lock.release();
  });

  it('un lock antiguo pero vivo no se rompe por antigüedad', async () => {
    const d = temp('ftie5-lock-');
    writeFileSync(
      lockPath(d),
      owner({ pid: process.pid, start_time: processStartTime(process.pid), acquired_at: '2000-01-01T00:00:00Z' }),
    );
    await expect(acquireLock(lockPath(d), { waitMs: 50 })).rejects.toThrow(/activo/);
  });

  it('otro host o propietario desconocido: falla cerrado, nunca se rompe', async () => {
    const d = temp('ftie5-lock-');
    writeFileSync(lockPath(d), owner({ pid: deadPid(), host: 'otro-host.invalid' }));
    await expect(acquireLock(lockPath(d), { waitMs: 20 })).rejects.toThrow(/otro host/);
    writeFileSync(lockPath(d), '');
    await expect(acquireLock(lockPath(d), { waitMs: 20 })).rejects.toThrow(/desconocido/);
    expect(readFileSync(lockPath(d), 'utf8')).toBe('');
  });

  it('formato FTIE-2 de validate.lock: pid muerto se recupera, pid vivo no', async () => {
    const d = temp('ftie5-lock-');
    writeFileSync(lockPath(d), JSON.stringify({ pid: deadPid(), host: hostname(), started_at: 'x' }));
    const lock = await acquireLock(lockPath(d), { waitMs: 0 });
    expect(lock.recovered).toBe(true);
    await lock.release();
    writeFileSync(lockPath(d), JSON.stringify({ pid: process.pid, host: hostname(), started_at: 'x' }));
    await expect(acquireLock(lockPath(d), { waitMs: 20 })).rejects.toThrow(/FKR-VAL-003|activo/);
  });

  it.skipIf(!KILLABLE)('un proceso que muere con el lock del ledger tomado no bloquea la tarea', async () => {
    const r = await repo();
    const id = await r.awaiting();
    const run = await child(r.root, ['approve', r.root, id], 'lock.acquired');
    expect(run.signal).toBe('SIGKILL');
    expect(existsSync(join(r.root, '.foker/tasks', `${id}.lock`))).toBe(true);
    await r.store.approve(id, 'cli:test');
    expect((await r.store.inspect(id)).state).toBe('COMPLETED');
  });
});

describe('FTIE-5 · concurrencia', () => {
  it('dos procesos aprueban a la vez: una transición, ledger íntegro', async () => {
    const r = await repo();
    const id = await r.awaiting();
    const runs = await Promise.all([child(r.root, ['approve', r.root, id]), child(r.root, ['approve', r.root, id])]);
    expect(runs.filter((x) => x.out === 'ok').length).toBe(1);
    expect((await r.store.ledger(id)).filter((e) => e.to === 'COMPLETED').length).toBe(1);
    expect(await r.store.verifyLedger(id)).toBe(true);
  });

  it('dos procesos commitean a la vez: un único commit sobre el padre esperado', async () => {
    const r = await repo();
    const id = await r.validated();
    const parent = git(r.root, 'rev-parse', 'HEAD');
    const runs = await Promise.all([child(r.root, ['commit', r.root, id]), child(r.root, ['commit', r.root, id])]);
    expect(runs.filter((x) => x.out === 'ok').length).toBe(1);
    expect(git(r.root, 'rev-list', '--count', `${parent}..HEAD`)).toBe('1');
    expect(git(r.root, 'rev-parse', 'HEAD^')).toBe(parent);
    expect((await r.store.inspect(id)).state).toBe('COMPLETED');
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
  });

  it('dos procesos consumen el mismo nonce: un solo consumo', async () => {
    const r = await repo();
    const common = git(r.root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const challenge = { schema: 'synthetic', operation: 'trust.grant', nonce: String(Math.random()) };
    // biome-ignore lint/suspicious/noExplicitAny: desafío sintético mínimo para la prueba de replay.
    await recordPending(common, challenge as any);
    const runs = await Promise.all(
      [0, 1, 2, 3].map(() => child(r.root, ['consume', common, common, JSON.stringify(challenge)])),
    );
    // Se comparan las salidas completas: así un fallo muestra qué devolvió cada proceso.
    expect(runs.map((x) => x.out).sort()).toEqual(['error:replay', 'error:replay', 'error:replay', 'ok']);
  });
});

describe('FTIE-5 · commits interrumpidos', () => {
  it.skipIf(!KILLABLE)(
    'muerte tras commit-tree o tras la nota: la rama no avanza, la tarea sigue VALIDATED y el commit posterior es único',
    async () => {
      for (const point of ['commit.after-commit-tree', 'commit.after-note']) {
        const r = await repo();
        const id = await r.validated();
        const parent = git(r.root, 'rev-parse', 'HEAD');
        expect((await child(r.root, ['commit', r.root, id], point)).signal).toBe('SIGKILL');
        const report = await recoverRepository(r.root, r.store);
        expect(git(r.root, 'rev-parse', 'HEAD')).toBe(parent);
        expect((await r.store.inspect(id)).state).toBe('VALIDATED');
        if (point === 'commit.after-note') expect(report.orphan_attestations.map((o) => o.task_id)).toContain(id);
        await r.store.commit(id, { message: 'ftie5' });
        expect(git(r.root, 'rev-list', '--count', `${parent}..HEAD`)).toBe('1');
        expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
      }
    },
  );

  it.skipIf(!KILLABLE)(
    'muerte tras update-ref: recover completa sin crear otro commit y el ledger registra el commit',
    async () => {
      const r = await repo();
      const id = await r.validated();
      const parent = git(r.root, 'rev-parse', 'HEAD');
      expect((await child(r.root, ['commit', r.root, id], 'commit.after-update-ref')).signal).toBe('SIGKILL');
      const published = git(r.root, 'rev-parse', 'HEAD');
      expect(published).not.toBe(parent);
      expect((await r.store.inspect(id)).state).toBe('VALIDATED');
      const { first, second } = await recoverTwice(r.root, r.store);
      expect(first.tasks.find((t) => t.task_id === id)?.commit).toBe('completed');
      expect(second.tasks.find((t) => t.task_id === id)?.commit).toBe('none');
      expect(git(r.root, 'rev-parse', 'HEAD')).toBe(published);
      const last = (await r.store.ledger(id)).at(-1);
      expect(last?.to).toBe('COMPLETED');
      expect(last?.reason).toBe('committed_recovered');
      expect(last?.commit?.sha).toBe(published);
      expect(await r.store.verifyLedger(id)).toBe(true);
    },
  );

  it('la rama avanzó después del commit interrumpido: se localiza el commit atestado', async () => {
    const r = await repo();
    const id = await r.validated();
    await child(r.root, ['commit', r.root, id], 'commit.after-update-ref');
    const published = git(r.root, 'rev-parse', 'HEAD');
    r.write('README.md', 'otro trabajo\n');
    git(r.root, 'commit', '-qam', 'trabajo posterior');
    expect((await r.store.recoverCommit(id)).commit).toBe(published);
    expect((await r.store.inspect(id)).state).toBe('COMPLETED');
  });

  it('commit de la tarea en la rama sin attestation: falla cerrado, sin completar ni invalidar', async () => {
    const r = await repo();
    const id = await r.validated();
    await child(r.root, ['commit', r.root, id], 'commit.after-update-ref');
    git(r.root, 'notes', `--ref=${NOTES_REF}`, 'remove', 'HEAD');
    await expect(r.store.recoverCommit(id)).rejects.toThrow(/intervención humana/);
    await expect(r.store.commit(id, { message: 'x' })).rejects.toThrow(/intervención humana/);
    expect((await r.store.inspect(id)).state).toBe('VALIDATED');
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).not.toBe('verified');
  });

  it('commit normal: el evento del ledger conserva el bloque commit (defecto FTIE-4)', async () => {
    const r = await repo();
    const id = await r.validated();
    const out = await r.store.commit(id, { message: 'ftie5' });
    expect((await r.store.ledger(id)).at(-1)?.commit?.sha).toBe(out.commit.commit);
  });
});

describe('FTIE-5 · consumo de autorizaciones interrumpido', () => {
  it.skipIf(!KILLABLE)(
    'marcador consuming sin transición en el ledger: aborted, y el desafío no puede reutilizarse',
    async () => {
      const r = await repo();
      const id = await r.awaiting();
      const task = await r.store.inspect(id);
      const common =
        git(r.root, 'rev-parse', 'HEAD') && git(r.root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      const challenge = {
        schema: 'synthetic',
        operation: 'task.approve',
        nonce: 'n1',
        subject: { kind: 'task', task_id: id, attempt: task.attempt },
      };
      // biome-ignore lint/suspicious/noExplicitAny: desafío sintético mínimo.
      await recordPending(common, challenge as any);
      const run = await child(r.root, ['consume', common, common, JSON.stringify(challenge)], 'authz.after-marker');
      expect(run.signal).toBe('SIGKILL');
      // biome-ignore lint/suspicious/noExplicitAny: idem.
      const digest = challengeDigest(challenge as any);
      expect((await readMarker(common, digest))?.status).toBe('consuming');
      const report = await recoverRepository(r.root, r.store);
      expect(report.authorizations).toEqual([
        { challenge_digest: digest, operation: 'task.approve', task_id: id, result: 'aborted' },
      ]);
      expect((await readMarker(common, digest))?.status).toBe('aborted');
      expect(existsSync(join(authzDir(common), 'consumed', `${digest.slice(7)}.json`))).toBe(true);
      const again = await child(r.root, ['consume', common, common, JSON.stringify(challenge)]);
      expect(again.out).toBe('error:replay');
      expect((await r.store.inspect(id)).state).toBe('AWAITING_APPROVAL');
    },
  );

  it('consumo interrumpido sin tarea verificable: queda gastado e indeterminado (intervención humana)', async () => {
    const r = await repo();
    const common = git(r.root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const challenge = { schema: 'synthetic', operation: 'trust.grant', nonce: 'n2' };
    // biome-ignore lint/suspicious/noExplicitAny: desafío sintético mínimo.
    await recordPending(common, challenge as any);
    await child(r.root, ['consume', common, common, JSON.stringify(challenge)], 'authz.after-apply');
    const report = await recoverRepository(r.root, r.store);
    expect(report.authorizations[0]?.result).toBe('indeterminate');
    expect(report.human_required.join('\n')).toMatch(/sigue gastada/);
  });
});
