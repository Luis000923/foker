/**
 * FTIE-6.1 · Publicación concurrente de attestations (FPC-002).
 *
 * Las carreras se fuerzan con barreras deterministas: `beforeCas` retiene a cada publicador después de
 * construir su árbol de notas y antes del compare-and-swap, hasta que todos han leído la misma ref. Sin la
 * corrección, el segundo `update-ref` borraba la nota del primero. Las interrupciones usan procesos hijo con
 * FOKER_FAULT_INJECT (SIGKILL, solo POSIX). Repositorios, trust y tareas son sintéticos y temporales.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { builtPath } from '../../../scripts/lib/built.mjs';
import { AuthorizationError } from '../src/authz/model.js';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { canonicalDigest, canonicalJson } from '../src/integrity/canonical.js';
import { heldLockMessage, NOTES_REF, publishedNote, publishNote } from '../src/integrity/notes.js';
import { verifyCommit } from '../src/integrity/verify-commit.js';
import { recoverRepository, TaskStore } from '../src/tasks/index.js';
import { submitTask } from '../src/tasks/transaction.js';

const KILLABLE = process.platform !== 'win32';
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
const tempRefs = (root: string) => git(root, 'for-each-ref', '--format=%(refname)', 'refs/notes/foker-tmp/');

/** Barrera: las `n` primeras llegadas esperan a que lleguen todas; las siguientes (reintentos) pasan. */
function barrier(n: number) {
  let count = 0;
  let release!: () => void;
  const all = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    count++;
    if (count === n) release();
    if (count <= n) await all;
  };
}

/** Repositorio Git con `n` commits vacíos (sin Foker). */
function plainRepo(n: number) {
  const root = temp('ftie61-git-');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ftie@example.invalid');
  git(root, 'config', 'user.name', 'ftie');
  git(root, 'config', 'commit.gpgsign', 'false');
  const commits: string[] = [];
  for (let i = 0; i < n; i++) {
    git(root, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
    commits.push(git(root, 'rev-parse', 'HEAD'));
  }
  return { root, commits };
}
const note = (i: number) => `${canonicalJson({ n: i })}\n`;

describe('FTIE-6.1 · publishNote con CAS', () => {
  it('secuencial: crea la ref, conserva notas previas y no deja refs temporales', async () => {
    const { root, commits } = plainRepo(3);
    for (const [i, c] of commits.entries()) {
      const r = await publishNote(root, c, note(i));
      expect(r).toMatchObject({ outcome: 'published', attempts: 1, conflicts: 0 });
    }
    for (const [i, c] of commits.entries()) expect(await publishedNote(root, c)).toBe(note(i));
    expect(tempRefs(root)).toBe('');
  });

  it('primera creación concurrente de la ref: ambas notas sobreviven', async () => {
    const { root, commits } = plainRepo(2);
    const gate = barrier(2);
    const runs = await Promise.all(commits.map((c, i) => publishNote(root, c, note(i), { beforeCas: gate })));
    expect(runs.map((r) => r.outcome)).toEqual(['published', 'published']);
    expect(runs.reduce((s, r) => s + r.conflicts, 0)).toBe(1);
    for (const [i, c] of commits.entries()) expect(await publishedNote(root, c)).toBe(note(i));
    expect(tempRefs(root)).toBe('');
  });

  it('publicaciones simultáneas sobre notas existentes: conflicto CAS, reconstrucción y cero pérdidas', async () => {
    const { root, commits } = plainRepo(6);
    const [first, ...rest] = commits;
    await publishNote(root, first as string, note(0));
    const gate = barrier(rest.length);
    const runs = await Promise.all(rest.map((c, i) => publishNote(root, c, note(i + 1), { beforeCas: gate })));
    // Todos leyeron la misma ref: solo uno gana el primer CAS; el resto reconstruye sobre la ref nueva.
    expect(runs.filter((r) => r.attempts === 1)).toHaveLength(1);
    expect(runs.reduce((s, r) => s + r.conflicts, 0)).toBeGreaterThanOrEqual(rest.length - 1);
    for (const [i, c] of commits.entries()) expect(await publishedNote(root, c)).toBe(note(i));
    expect(tempRefs(root)).toBe('');
  });

  it('publicaciones desde worktrees distintos comparten la ref y no se pisan', async () => {
    const { root, commits } = plainRepo(2);
    const wt = join(temp('ftie61-wt-'), 'wt');
    git(root, 'worktree', 'add', '-q', '-b', 'otra', wt);
    const gate = barrier(2);
    await Promise.all([
      publishNote(root, commits[0] as string, note(0), { beforeCas: gate }),
      publishNote(wt, commits[1] as string, note(1), { beforeCas: gate }),
    ]);
    for (const dir of [root, wt]) {
      expect(await publishedNote(dir, commits[0] as string)).toBe(note(0));
      expect(await publishedNote(dir, commits[1] as string)).toBe(note(1));
    }
    expect(tempRefs(root)).toBe('');
  });

  it('nota idéntica: idempotente, sin mover la ref', async () => {
    const { root, commits } = plainRepo(1);
    const c = commits[0] as string;
    await publishNote(root, c, note(0));
    const before = git(root, 'rev-parse', NOTES_REF);
    const again = await publishNote(root, c, note(0));
    expect(again).toMatchObject({ outcome: 'already_present', notes_oid: before });
    expect(git(root, 'rev-parse', NOTES_REF)).toBe(before);
  });

  it('nota distinta para el mismo commit: error tipado, nunca se sobrescribe', async () => {
    const { root, commits } = plainRepo(1);
    const c = commits[0] as string;
    await publishNote(root, c, note(0));
    const before = git(root, 'rev-parse', NOTES_REF);
    const error = await publishNote(root, c, note(1)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthorizationError);
    expect((error as AuthorizationError).reason).toBe('attestation_conflict');
    expect((error as AuthorizationError).details[0]).toBe(note(0));
    expect(await publishedNote(root, c)).toBe(note(0));
    expect(git(root, 'rev-parse', NOTES_REF)).toBe(before);
    expect(tempRefs(root)).toBe('');
  });

  it('dos publicadores con notas distintas para el mismo commit: uno publica y el otro detecta el conflicto', async () => {
    const { root, commits } = plainRepo(1);
    const c = commits[0] as string;
    const gate = barrier(2);
    const runs = await Promise.allSettled([0, 1].map((i) => publishNote(root, c, note(i), { beforeCas: gate })));
    const ok = runs.filter((r) => r.status === 'fulfilled');
    const ko = runs.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect((ko[0] as PromiseRejectedResult).reason).toMatchObject({ reason: 'attestation_conflict' });
    expect([note(0), note(1)]).toContain(await publishedNote(root, c));
  });

  it('reintentos agotados: error notes_contention, la ref sigue válida y sin la nota perdedora', async () => {
    const { root, commits } = plainRepo(2);
    const gate = barrier(2);
    const runs = await Promise.allSettled(
      commits.map((c, i) => publishNote(root, c, note(i), { beforeCas: gate, maxAttempts: 1 })),
    );
    const ko = runs.findIndex((r) => r.status === 'rejected');
    expect(runs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(((runs[ko] as PromiseRejectedResult).reason as AuthorizationError).reason).toBe('notes_contention');
    expect(await publishedNote(root, commits[ko] as string)).toBeNull();
    expect(await publishedNote(root, commits[1 - ko] as string)).toBe(note(1 - ko));
    git(root, 'fsck', '--no-progress', '--no-dangling');
    expect(tempRefs(root)).toBe('');
  });

  it('nota existente con UTF-8 inválido: nunca se confunde con el texto esperado', async () => {
    const { root, commits } = plainRepo(1);
    const commit = commits[0] ?? '';
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: Buffer.from([0xff, 0x0a]) })
      .toString()
      .trim();
    git(root, 'notes', `--ref=${NOTES_REF}`, 'add', '-C', blob, commit);
    await expect(publishNote(root, commit, '\ufffd\n')).rejects.toThrow(/attestation_conflict/);
    expect((await publishedNote(root, commit))?.startsWith('\u0000invalid-utf8:')).toBe(true);
  });

  it('errores que no son conflictos CAS no se reintentan', async () => {
    const { root } = plainRepo(1);
    await expect(publishNote(root, 'refs/heads/no-existe', note(0))).rejects.toThrow(/no es un commit/);
    const missing = '0'.repeat(git(root, 'rev-parse', 'HEAD').length);
    await expect(publishNote(root, missing, note(0))).rejects.toThrow(/no es un commit/);
    expect(git(root, 'for-each-ref', 'refs/notes/')).toBe('');
    expect(tempRefs(root)).toBe('');
  });

  it('a lock held during the CAS counts as contention even if released before it is checked', async () => {
    const win =
      "fatal: update_ref failed for ref 'refs/notes/foker-attest': cannot lock ref 'refs/notes/foker-attest': Unable to create 'C:/Users/runner/AppData/Local/Temp/x/.git/refs/notes/foker-attest.lock': File exists.";
    expect(heldLockMessage(win)).toBe(true);
    expect(heldLockMessage(win.replaceAll('/', '\\'))).toBe(true);
    expect(heldLockMessage("error: Unable to create '/repo/.git/packed-refs.lock': File exists.")).toBe(true);
    expect(heldLockMessage("error: Unable to create '/repo/.git/index.lock': File exists.")).toBe(false);
    expect(heldLockMessage('fatal: cannot lock ref: File exists')).toBe(false);
    expect(heldLockMessage("fatal: update_ref failed for ref 'refs/notes/foker-attest': but expected abc")).toBe(false);
  });

  it('a lock released before it is checked is still retried, then published', async () => {
    const { root, commits } = plainRepo(1);
    const lock = join(root, '.git', 'refs', 'notes', 'foker-attest.lock');
    let calls = 0;
    // The holder releases the lock right after Git refused it, without moving the ref (its own CAS failed).
    const run = await publishNote(root, commits[0] as string, note(0), {
      beforeCas: async () => {
        calls++;
        if (calls === 1) {
          mkdirSync(dirname(lock), { recursive: true });
          writeFileSync(lock, '');
        }
      },
      afterCasFailure: async () => rmSync(lock, { force: true }),
    });
    expect(run.conflicts).toBe(1);
    expect(await publishedNote(root, commits[0] as string)).toBe(note(0));
    expect(tempRefs(root)).toBe('');
  });

  it('commits legacy sin attestation se conservan sin nota', async () => {
    const { root, commits } = plainRepo(3);
    const legacy = commits[0] as string;
    const gate = barrier(2);
    await Promise.all(commits.slice(1).map((c, i) => publishNote(root, c, note(i), { beforeCas: gate })));
    expect(await publishedNote(root, legacy)).toBeNull();
    expect((await verifyCommit(root, legacy)).status).not.toBe('verified');
  });
});

// ---------------------------------------------------------------------------------------------------------
// Integración con TaskStore.commit, interrupciones y recuperación.

const engineUrl = pathToFileURL(builtPath('engine')).href;
const CHILD = `
const [engineUrl, root, id] = process.argv.slice(2);
const { TaskStore } = await import(engineUrl);
try {
  await new TaskStore(root).commit(id, { message: 'ftie61' });
  process.stdout.write('ok');
} catch (error) {
  process.stdout.write('error:' + (error.reason ?? error.code ?? error.message));
}
`;
let script: string | undefined;
// El script del hijo se comparte entre pruebas; se borra al final (limpieza de temporales, caso 17).
afterAll(() => {
  if (script) rmSync(dirname(script), { recursive: true, force: true });
});
function child(root: string, id: string, fault: string): Promise<NodeJS.Signals | null> {
  if (!script) {
    script = join(mkdtempSync(join(tmpdir(), 'ftie61-child-')), 'child.mjs');
    writeFileSync(script, CHILD);
  }
  const path = script;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path, engineUrl, root, id], {
      env: { ...process.env, FOKER_FAULT_INJECT: fault },
      stdio: 'ignore',
    });
    p.on('close', (_code, signal) => resolve(signal));
  });
}

async function taskRepo() {
  const root = temp('ftie61-');
  const trustBaseDir = temp('ftie61-trust-');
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
      '',
    ].join('\n'),
  );
  write('src/a.ts', 'export const a = 0;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ftie@example.invalid');
  git(root, 'config', 'user.name', 'ftie');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  const store = new TaskStore(root);
  const validated = async () => {
    const id = (
      await store.begin({ description: 'ftie61', scope: { paths: ['src/**'] } }, undefined, { commit_required: true })
    ).task_id;
    write('src/a.ts', `export const a = ${Date.now()};\n`);
    expect((await submitTask(root, id, { trustBaseDir })).state).toBe('VALIDATED');
    return id;
  };
  const copy = (id: string) => join(root, '.foker/runs', id, '1', 'commit', 'attestation.json');
  return { root, store, validated, copy };
}

/** Commit publicado en la rama y nota perdida (efecto de FPC-002): la tarea sigue VALIDATED. */
async function publishedWithoutNote() {
  const r = await taskRepo();
  const id = await r.validated();
  expect(await child(r.root, id, 'commit.after-update-ref')).toBe('SIGKILL');
  const sha = git(r.root, 'rev-parse', 'HEAD');
  const text = await publishedNote(r.root, sha);
  git(r.root, 'notes', `--ref=${NOTES_REF}`, 'remove', sha);
  return { ...r, id, sha, text: text as string };
}

describe('FTIE-6.1 · antes de COMPLETED', () => {
  it('commit normal: la nota publicada es exactamente la attestation y se reportan métricas', async () => {
    const r = await taskRepo();
    const id = await r.validated();
    const { commit } = await r.store.commit(id, { message: 'ftie61' });
    expect(commit.publication).toMatchObject({ outcome: 'published', attempts: 1, conflicts: 0 });
    expect(await publishedNote(r.root, commit.commit)).toBe(readFileSync(r.copy(id), 'utf8'));
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
    expect(tempRefs(r.root)).toBe('');
  });

  it.skipIf(!KILLABLE)(
    'interrupción antes de publicar (antes del CAS): sin nota, sin rama, reintento verificado',
    async () => {
      const r = await taskRepo();
      const id = await r.validated();
      const parent = git(r.root, 'rev-parse', 'HEAD');
      expect(await child(r.root, id, 'notes.before-cas')).toBe('SIGKILL');
      expect(git(r.root, 'rev-parse', 'HEAD')).toBe(parent);
      expect((await r.store.inspect(id)).state).toBe('VALIDATED');
      expect(git(r.root, 'notes', `--ref=${NOTES_REF}`, 'list')).toBe('');
      // La ref temporal del proceso muerto queda bajo foker-tmp y no altera la publicación posterior.
      expect(tempRefs(r.root)).not.toBe('');
      const { commit } = await r.store.commit(id, { message: 'ftie61' });
      expect((await verifyCommit(r.root, commit.commit, { require: true })).status).toBe('verified');
    },
  );
});

describe.skipIf(!KILLABLE)('FTIE-6.1 · interrupciones y recuperación', () => {
  it('interrupción después de publicar la nota y antes de la rama: nota huérfana, reintento único', async () => {
    const r = await taskRepo();
    const id = await r.validated();
    const parent = git(r.root, 'rev-parse', 'HEAD');
    expect(await child(r.root, id, 'notes.after-cas')).toBe('SIGKILL');
    expect(git(r.root, 'rev-parse', 'HEAD')).toBe(parent);
    const report = await recoverRepository(r.root, r.store);
    expect(report.orphan_attestations.map((o) => o.task_id)).toContain(id);
    await r.store.commit(id, { message: 'ftie61' });
    expect(git(r.root, 'rev-list', '--count', `${parent}..HEAD`)).toBe('1');
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
  });

  it('nota perdida tras publicar la rama: recover falla cerrado salvo republicación explícita', async () => {
    const r = await publishedWithoutNote();
    await expect(r.store.recoverCommit(r.id)).rejects.toThrow(/intervención humana/);
    await expect(r.store.commit(r.id, { message: 'x' })).rejects.toThrow(/intervención humana/);
    expect((await r.store.inspect(r.id)).state).toBe('VALIDATED');
    expect(await publishedNote(r.root, r.sha)).toBeNull();
  });

  it('republicación explícita: restablece la misma nota, completa una vez y es idempotente', async () => {
    const r = await publishedWithoutNote();
    const first = await r.store.recoverCommit(r.id, { republishAttestation: true });
    expect(first).toEqual({ action: 'completed', commit: r.sha });
    expect(await publishedNote(r.root, r.sha)).toBe(r.text);
    const notesOid = git(r.root, 'rev-parse', NOTES_REF);
    const events = (await r.store.ledger(r.id)).length;
    const second = await r.store.recoverCommit(r.id, { republishAttestation: true });
    expect(second).toEqual({ action: 'none' });
    expect(git(r.root, 'rev-parse', NOTES_REF)).toBe(notesOid);
    expect((await r.store.ledger(r.id)).length).toBe(events);
    expect((await r.store.ledger(r.id)).filter((e) => e.to === 'COMPLETED')).toHaveLength(1);
    expect(await r.store.verifyLedger(r.id)).toBe(true);
    expect((await verifyCommit(r.root, r.sha, { require: true })).status).toBe('verified');
    expect(git(r.root, 'rev-parse', 'HEAD')).toBe(r.sha);
  });

  it('copia local ausente: no se fabrica attestation', async () => {
    const r = await publishedWithoutNote();
    rmSync(r.copy(r.id));
    await expect(r.store.recoverCommit(r.id, { republishAttestation: true })).rejects.toThrow(
      /attestation_unrecoverable.*sin copia local/,
    );
    expect(await publishedNote(r.root, r.sha)).toBeNull();
    expect((await r.store.inspect(r.id)).state).toBe('VALIDATED');
  });

  it('copia local alterada (digest o vínculo con la transacción): falla cerrado', async () => {
    const r = await publishedWithoutNote();
    const original = JSON.parse(r.text) as Record<string, unknown>;
    // Digest roto.
    writeFileSync(r.copy(r.id), r.text.replace('"attempt":1', '"attempt":2'));
    await expect(r.store.recoverCommit(r.id, { republishAttestation: true })).rejects.toThrow(
      /attestation_unrecoverable/,
    );
    // Digest recalculado pero evidencia que no es la sellada en el ledger.
    const { attestation_digest: _d, ...body } = original;
    const forged = { ...body, evidence_digest: `sha256:${'0'.repeat(64)}` };
    writeFileSync(r.copy(r.id), `${canonicalJson({ ...forged, attestation_digest: canonicalDigest(forged) })}\n`);
    await expect(r.store.recoverCommit(r.id, { republishAttestation: true })).rejects.toThrow(
      /no corresponde a la transacción/,
    );
    // Texto no canónico.
    writeFileSync(r.copy(r.id), `${JSON.stringify(original, null, 2)}\n`);
    await expect(r.store.recoverCommit(r.id, { republishAttestation: true })).rejects.toThrow(/no canónica/);
    expect(await publishedNote(r.root, r.sha)).toBeNull();
    expect((await r.store.inspect(r.id)).state).toBe('VALIDATED');
  });

  it('copia local con campos extra o hooks distintos de los presentes: falla cerrado', async () => {
    const r = await publishedWithoutNote();
    const { attestation_digest: _d, ...body } = JSON.parse(r.text) as Record<string, unknown>;
    // Campo adicional con digest recalculado: verifyCommit la rechazaría, la recuperación también.
    const extra = { ...body, extra: true };
    writeFileSync(r.copy(r.id), `${canonicalJson({ ...extra, attestation_digest: canonicalDigest(extra) })}\n`);
    await expect(r.store.recoverCommit(r.id, { republishAttestation: true })).rejects.toThrow(/esquema o digest/);
    // Reconocimiento de un hook que no está presente.
    const hooks = { ...body, hooks: { present: ['pre-commit'], executed: false, acknowledged: true } };
    writeFileSync(r.copy(r.id), `${canonicalJson({ ...hooks, attestation_digest: canonicalDigest(hooks) })}\n`);
    await expect(r.store.recoverCommit(r.id, { republishAttestation: true })).rejects.toThrow(/hooks/);
    expect(await publishedNote(r.root, r.sha)).toBeNull();
    expect((await r.store.inspect(r.id)).state).toBe('VALIDATED');
  });

  it('nota contradictoria publicada: no se sobrescribe y queda evidencia del conflicto', async () => {
    const r = await publishedWithoutNote();
    const foreign = `${canonicalJson({ schema: 'otra', commit: r.sha })}\n`;
    git(r.root, 'notes', `--ref=${NOTES_REF}`, 'add', '-m', foreign.trimEnd(), r.sha);
    const before = await publishedNote(r.root, r.sha);
    await expect(r.store.recoverCommit(r.id, { republishAttestation: true })).rejects.toThrow(/attestation_conflict/);
    expect(await publishedNote(r.root, r.sha)).toBe(before);
    const dir = join(r.root, '.foker/runs', r.id, '1', 'commit');
    expect(readdirSync(dir).some((f) => f.startsWith('conflict-'))).toBe(true);
    expect((await r.store.inspect(r.id)).state).toBe('VALIDATED');
  });
});

describe.skipIf(!KILLABLE)('FTIE-6.1 · tareas en worktrees distintos con barrera sobre git notes', () => {
  it('reproducción FPC-002 (docs/fpc/evidence/fpc002-barrier.mjs): cero tareas COMPLETED sin nota', () => {
    const repro = join(__dirname, '../../../docs/fpc/evidence/fpc002-barrier.mjs');
    expect(existsSync(repro)).toBe(true);
    const out = execFileSync(process.execPath, [repro, 'barrier', '4'], { encoding: 'utf8', timeout: 240_000 });
    const tally = JSON.parse(out) as Record<string, number>;
    expect(tally['both_fulfilled']).toBe(4);
    expect(tally['fulfilled_without_note']).toBe(0);
    expect(tally['verify_failed']).toBe(0);
  }, 300_000);
});
