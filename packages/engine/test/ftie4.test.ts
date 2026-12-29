/**
 * FTIE-4 · pruebas adversariales de Baseline Integrity Gate y Approval Integrity Gate (modo legacy).
 * Los casos con firmas (enforced) viven en authz.test.ts.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SealedEvidence, TaskEvidence } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthorizationError } from '../src/authz/model.js';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { checkCandidateIntegrity } from '../src/integrity/approval.js';
import { createVerifiedCommit, NOTES_REF } from '../src/integrity/commit.js';
import { loadSealed } from '../src/integrity/evidence.js';
import { verifyCommit } from '../src/integrity/verify-commit.js';
import { resolveTask } from '../src/resolve/index.js';
import { TaskStore } from '../src/tasks/index.js';
import { rememberRefusal, standsRefused, submittedState } from '../src/tasks/repeat.js';
import { submitTask } from '../src/tasks/transaction.js';

/** Git en Windows no guarda symlinks (core.symlinks=false) ni el bit ejecutable (core.filemode=false). */
const POSIX = process.platform !== 'win32';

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

async function repo() {
  const root = temp('ftie4-');
  const trustBaseDir = temp('ftie4-trust-');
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
  for (let i = 0; i < 45; i++) write(`src/f${i}.ts`, `export const v${i} = ${i};\n`);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ftie@example.invalid');
  git(root, 'config', 'user.name', 'ftie');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  const store = new TaskStore(root);
  const begin = async (paths: [string, ...string[]] = ['src/**', 'docs/**'], commit_required = false) =>
    (await store.begin({ description: 'ftie4', scope: { paths } }, undefined, { commit_required })).task_id;
  const submit = (id: string) => submitTask(root, id, { trustBaseDir });
  return { root, write, store, begin, submit, trustBaseDir };
}

const sealedOf = async (root: string, evidencePath: string): Promise<SealedEvidence> => {
  const v1 = JSON.parse(readFileSync(join(root, evidencePath), 'utf8')) as TaskEvidence;
  return (await loadSealed(join(root, v1.sealed?.ref as string, '..'))).evidence;
};
const reason = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof AuthorizationError ? e.reason : String((e as Error).message)),
  );

type Repo = Awaited<ReturnType<typeof repo>>;

describe('FTIE-4 · Baseline Integrity Gate', () => {
  it('regresión FTIE-3: 45 cambios previos a begin entran en el delta y en la evidencia', async () => {
    const r = await repo();
    for (let i = 0; i < 45; i++) r.write(`src/f${i}.ts`, `export const v${i} = ${i + 1};\n`);
    const id = await r.begin();
    const out = await r.submit(id);
    expect(out.state).toBe('COMPLETED');
    const v1 = JSON.parse(readFileSync(join(r.root, out.evidence as string), 'utf8')) as TaskEvidence;
    expect(v1.changes).toHaveLength(45);
    const sealed = await sealedOf(r.root, out.evidence as string);
    expect(sealed.preexisting?.changes).toHaveLength(45);
    expect(sealed.preexisting?.trusted_base).toBe(git(r.root, 'rev-parse', 'HEAD'));
  });

  it('a file that was already changed and stays the same is named, not refused, and is not of the task', async () => {
    const r = await repo();
    r.write('README.md', 'changed before begin\n');
    r.write('notes.json', '{}\n');
    const id = await r.begin(['src/**']);
    r.write('src/f0.ts', 'export const v0 = 100;\n');
    const out = await r.submit(id);
    expect(out.state).toBe('COMPLETED');
    const v1 = JSON.parse(readFileSync(join(r.root, out.evidence as string), 'utf8')) as TaskEvidence;
    expect(v1.changes.map((c) => c.path)).toEqual(['src/f0.ts']);
    const scope = v1.gates.find((g) => g.gate === 'scope');
    expect(scope?.findings.map((f) => [f.file, f.rule, f.severity])).toEqual([
      ['README.md', 'scope/preexisting-untouched', 'warning'],
      ['notes.json', 'scope/preexisting-untouched', 'warning'],
    ]);
    const sealed = await sealedOf(r.root, out.evidence as string);
    expect(sealed.preexisting?.changes.map((c) => c.path)).toEqual(['README.md', 'notes.json']);
  });

  it.each([
    ['edited again', 'REJECTED', (r: Repo) => r.write('README.md', 'and again\n')],
    ['deleted', 'AWAITING_APPROVAL', (r: Repo) => rmSync(join(r.root, 'README.md'))],
    ['another file, new', 'REJECTED', (r: Repo) => r.write('other.txt', 'x\n')],
  ])('what changes outside the scope after begin does not pass: %s', async (_name, state, change) => {
    const r = await repo();
    r.write('README.md', 'changed before begin\n');
    const id = await r.begin(['src/**']);
    change(r);
    expect((await r.submit(id)).state).toBe(state);
  });

  it('a secret in a file that was already changed still blocks', async () => {
    const r = await repo();
    r.write('README.md', `token = "ghp_${'a1B2'.repeat(9)}"\n`);
    const id = await r.begin(['src/**']);
    expect((await r.submit(id)).state).toBe('BLOCKED');
  });

  it('a refusal that nothing changed is answered without spending an attempt, until something changes', async () => {
    const r = await repo();
    const id = await r.begin(['src/**']);
    r.write('README.md', 'outside\n');
    expect((await r.submit(id)).state).toBe('REJECTED');
    const { attempt } = await r.store.get(id);
    for (let i = 0; i < 4; i++)
      await expect(r.submit(id)).rejects.toThrow(/nothing changed since its scope was refused/);
    expect(await r.store.get(id)).toMatchObject({ attempt, state: 'RUNNING' });
    r.write('README.md', 'hola\n');
    r.write('src/f0.ts', 'export const v0 = 100;\n');
    expect((await r.submit(id)).state).toBe('COMPLETED');
  });

  it('another failed gate does not make the same refusal spend attempts, and a new process remembers it', async () => {
    const r = await repo();
    const id = await r.begin(['src/**']);
    r.write('README.md', 'outside\n');
    // Without trust the checks are blocked too.
    const untrusted = () => submitTask(r.root, id, { trustBaseDir: temp('ftie4-untrusted-') });
    expect((await untrusted()).state).toBe('REJECTED');
    await expect(untrusted()).rejects.toThrow(/nothing changed since its scope was refused/);
    expect(await standsRefused(r.root, await new TaskStore(r.root).get(id))).toBe(true);
    // A commit of somebody else, or an unreadable record, lets it run again.
    writeFileSync(join(r.root, '.foker/state', `refused-${id}.json`), '{');
    expect((await r.submit(id)).state).toBe('REJECTED');
  });

  it('a correction made after the gates looked and before the refusal is written can be sent again', async () => {
    const r = await repo();
    const id = await r.begin(['src/**']);
    r.write('README.md', 'outside\n');
    const task = await r.store.get(id);
    const looked = await submittedState(r.root, task);
    r.write('README.md', 'hola\n');
    const scope = { gate: 'scope', status: 'fail', findings: [{ rule: 'scope/out-of-scope', file: 'README.md' }] };
    await rememberRefusal(r.root, task, true, [scope] as never, looked);
    expect(await standsRefused(r.root, task)).toBe(false);
    r.write('README.md', 'outside\n');
    expect(await standsRefused(r.root, task)).toBe(true);
    // Somebody wrote another file for the time of the gates only: the refusal is not about what was submitted.
    r.write('README.md', 'hola\n');
    await rememberRefusal(r.root, task, true, [scope] as never, await submittedState(r.root, task));
    expect(await standsRefused(r.root, task)).toBe(false);
  });

  it('un cambio previo en ruta protegida bloquea', async () => {
    const r = await repo();
    r.write('foker/rules.md', 'reglas nuevas\n');
    const id = await r.begin(['src/**', 'foker/**']);
    const out = await r.submit(id);
    expect(out.state).toBe('BLOCKED');
  });

  it('un cambio previo de aprobación obligatoria exige aprobación', async () => {
    const r = await repo();
    r.write('docs/a.md', 'previo\n');
    const id = await r.begin();
    expect((await r.submit(id)).state).toBe('AWAITING_APPROVAL');
  });

  it('un archivo sucio en begin que vuelve al contenido confiable no cuenta', async () => {
    const r = await repo();
    r.write('README.md', 'temporal\n');
    const id = await r.begin(['src/**']);
    r.write('README.md', 'hola\n');
    r.write('src/f0.ts', 'export const v0 = 100;\n');
    const out = await r.submit(id);
    expect(out.state).toBe('COMPLETED');
    const sealed = await sealedOf(r.root, out.evidence as string);
    expect(sealed.preexisting?.changes ?? []).toHaveLength(0);
  });
});

describe('FTIE-4 · Approval Integrity Gate (R1)', () => {
  it('modificar el árbol después de submit invalida la aprobación y exige revalidar', async () => {
    const r = await repo();
    const id = await r.begin();
    r.write('docs/a.md', 'validado\n');
    expect((await r.submit(id)).state).toBe('AWAITING_APPROVAL');
    r.write('src/f1.ts', 'export const v1 = "no validado";\n');
    expect(await reason(r.store.approve(id, 'cli:humano'))).toBe('content_changed');
    const task = await r.store.get(id);
    expect(task.state).toBe('RUNNING');
    expect(task.approvals).toHaveLength(0);
    // Revalidación del contenido nuevo; ahora sí se puede aprobar.
    expect((await r.submit(id)).state).toBe('AWAITING_APPROVAL');
    await r.store.approve(id, 'cli:humano');
    expect((await r.store.get(id)).state).toBe('COMPLETED');
  });

  it('revertir el cambio no basta para reutilizar una aprobación invalidada', async () => {
    const r = await repo();
    const id = await r.begin();
    r.write('docs/a.md', 'validado\n');
    await r.submit(id);
    r.write('docs/a.md', 'otro\n');
    expect(await reason(r.store.approve(id, 'cli:humano'))).toBe('content_changed');
    r.write('docs/a.md', 'validado\n');
    expect(await reason(r.store.approve(id, 'cli:humano'))).toMatch(/no permitida/);
  });

  it('HEAD cambiado después de la validación invalida la aprobación', async () => {
    const r = await repo();
    const id = await r.begin();
    r.write('docs/a.md', 'validado\n');
    await r.submit(id);
    git(r.root, 'commit', '-q', '--allow-empty', '-m', 'concurrente');
    expect(await reason(r.store.approve(id, 'cli:humano'))).toBe('head_changed');
    expect((await r.store.get(id)).state).toBe('RUNNING');
  });

  it('evidence.json edited after submit (it no longer matches its ledger hash) invalidates the approval', async () => {
    const r = await repo();
    const id = await r.begin();
    r.write('docs/a.md', 'validado\n');
    const out = await r.submit(id);
    expect(out.state).toBe('AWAITING_APPROVAL');
    const path = join(r.root, out.evidence as string);
    const record = JSON.parse(readFileSync(path, 'utf8')) as { gates: { status: string }[] };
    (record.gates[0] as { status: string }).status = 'fail';
    writeFileSync(path, JSON.stringify(record));
    expect(await reason(r.store.approve(id, 'cli:humano'))).toBe('evidence_invalid');
    const task = await r.store.get(id);
    expect(task.state).toBe('RUNNING');
    expect(task.approvals).toHaveLength(0);
    // A new validation writes a new, matching record; the approval is possible again.
    expect((await r.submit(id)).state).toBe('AWAITING_APPROVAL');
    await r.store.approve(id, 'cli:humano');
    expect((await r.store.get(id)).state).toBe('COMPLETED');
  });

  it('resolve applies the same invalidation to edited evidence before anyone is asked: nothing is approved', async () => {
    const r = await repo();
    const id = await r.begin();
    r.write('docs/a.md', 'validado\n');
    const out = await r.submit(id);
    expect(out.state).toBe('AWAITING_APPROVAL');
    const path = join(r.root, out.evidence as string);
    const record = JSON.parse(readFileSync(path, 'utf8')) as { gates: { status: string }[] };
    (record.gates[0] as { status: string }).status = 'fail';
    writeFileSync(path, JSON.stringify(record));
    const opts = { grantsBaseDir: r.trustBaseDir, authzBaseDir: r.trustBaseDir };
    const resolved = await resolveTask(r.root, id, opts);
    expect(resolved.record).toMatchObject({ outcome: 'invalidated', state_after: 'RUNNING', grants: [] });
    expect(resolved.record.reason).toContain('evidence_invalid');
    const task = await r.store.get(id);
    expect(task.state).toBe('RUNNING');
    expect(task.approvals).toHaveLength(0);
    // Untouched evidence is left alone: the task waits for its person.
    expect((await r.submit(id)).state).toBe('AWAITING_APPROVAL');
    expect((await resolveTask(r.root, id, opts)).task.state).toBe('AWAITING_APPROVAL');
    await r.store.approve(id, 'cli:humano');
    expect((await r.store.get(id)).state).toBe('COMPLETED');
  });

  it('evidencia sellada alterada impide aprobar', async () => {
    const r = await repo();
    const id = await r.begin();
    r.write('docs/a.md', 'validado\n');
    const out = await r.submit(id);
    const v1 = JSON.parse(readFileSync(join(r.root, out.evidence as string), 'utf8')) as TaskEvidence;
    const file = join(r.root, v1.sealed?.ref as string);
    const sealed = JSON.parse(readFileSync(file, 'utf8')) as SealedEvidence;
    writeFileSync(file, JSON.stringify({ ...sealed, scope_digest: `sha256:${'0'.repeat(64)}` }));
    expect(await reason(r.store.approve(id, 'cli:humano'))).toBe('evidence_invalid');
    expect((await r.store.get(id)).state).toBe('RUNNING');
  });
});

describe('FTIE-4 · Commit Integrity Engine (R5) y verificador', () => {
  const validated = async () => {
    const r = await repo();
    const id = await r.begin(['src/**', 'docs/**'], true);
    r.write('src/f0.ts', 'export const v0 = "nuevo";\n');
    expect((await r.submit(id)).state).toBe('VALIDATED');
    return { r, id, parent: git(r.root, 'rev-parse', 'HEAD') };
  };

  it('VALIDATED → commit del árbol validado con CAS, attestation y verificación independiente', async () => {
    const { r, id, parent } = await validated();
    const out = await r.store.commit(id, { message: 'feat: cambio validado' });
    expect(out.task.state).toBe('COMPLETED');
    const head = git(r.root, 'rev-parse', 'HEAD');
    expect(head).toBe(out.commit.commit);
    expect(git(r.root, 'rev-parse', 'HEAD^')).toBe(parent);
    expect(git(r.root, 'rev-parse', 'HEAD^{tree}')).toBe(out.commit.tree);
    expect(git(r.root, 'log', '-1', '--format=%B')).toMatch(new RegExp(`Foker-Task: ${id}`));
    // Índice coherente con el nuevo HEAD: nada preparado.
    expect(git(r.root, 'diff', '--cached', '--name-only', 'HEAD')).toBe('');
    const v = await verifyCommit(r.root, 'HEAD', { require: true });
    expect(v.status).toBe('verified');
    expect(v.level).toBe('none');
    expect(v.checks.find((c) => c.name === 'evidence')?.status).toBe('pass');
  });

  it('APPROVED → commit con el nivel de la aprobación en la attestation', async () => {
    const r = await repo();
    const id = await r.begin(['src/**', 'docs/**'], true);
    r.write('docs/a.md', 'requiere aprobación\n');
    expect((await r.submit(id)).state).toBe('AWAITING_APPROVAL');
    await r.store.approve(id, 'cli:humano');
    expect((await r.store.get(id)).state).toBe('APPROVED');
    const out = await r.store.commit(id, { message: 'docs: aprobado' });
    expect(out.commit.attestation.level).toBe('L0');
    expect(out.commit.attestation.authorization?.actor).toBe('cli:humano');
    // FTIE-6 (P1-10): docs/** exige aprobación según la policy confiable y L0 es declarativa: no demostrable.
    const v = await verifyCommit(r.root, 'HEAD', { require: true });
    expect(v.status).toBe('indeterminate');
    expect(v.authorization?.required).toBe('required');
    expect(v.checks.find((c) => c.name === 'authorization')?.status).toBe('unavailable');
    expect(v.checks.find((c) => c.name === 'evidence')?.status).toBe('pass');
  });

  it('commit sin validación o desde un estado no permitido se rechaza', async () => {
    const r = await repo();
    const id = await r.begin(['src/**'], true);
    expect(await reason(r.store.commit(id, { message: 'x' }))).toMatch(/Commit no permitido en RUNNING/);
  });

  it('contenido modificado después de validar: el commit invalida y no crea nada', async () => {
    const { r, id, parent } = await validated();
    r.write('src/f1.ts', 'export const v1 = "colado";\n');
    expect(await reason(r.store.commit(id, { message: 'x' }))).toBe('content_changed');
    expect((await r.store.get(id)).state).toBe('RUNNING');
    expect(git(r.root, 'rev-parse', 'HEAD')).toBe(parent);
  });

  it('HEAD o rama movidos de forma concurrente: el commit invalida', async () => {
    const { r, id } = await validated();
    git(r.root, 'commit', '-q', '--allow-empty', '-m', 'concurrente');
    expect(await reason(r.store.commit(id, { message: 'x' }))).toBe('head_changed');
    expect((await r.store.get(id)).state).toBe('RUNNING');
  });

  it('staging parcial del usuario: se rechaza sin tocar el índice', async () => {
    const { r, id } = await validated();
    r.write('src/f0.ts', 'export const v0 = "preparado";\n');
    git(r.root, 'add', 'src/f0.ts');
    r.write('src/f0.ts', 'export const v0 = "nuevo";\n');
    const before = git(r.root, 'diff', '--cached', '--name-only');
    expect(await reason(r.store.commit(id, { message: 'x' }))).toBe('partial_staging');
    expect(git(r.root, 'diff', '--cached', '--name-only')).toBe(before);
    expect((await r.store.get(id)).state).toBe('VALIDATED');
  });

  it('índice igual al árbol aprobado: se admite', async () => {
    const { r, id } = await validated();
    git(r.root, 'add', 'src/f0.ts');
    expect((await r.store.commit(id, { message: 'feat: x' })).task.state).toBe('COMPLETED');
  });

  it('hooks de commit presentes: rechazo salvo reconocimiento explícito registrado', async () => {
    const { r, id } = await validated();
    const hook = join(r.root, '.git/hooks/pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    expect(await reason(r.store.commit(id, { message: 'x' }))).toBe('hooks_present');
    const out = await r.store.commit(id, { message: 'feat: x', hooks: 'acknowledge' });
    expect(out.commit.attestation.hooks).toEqual({ present: ['pre-commit'], executed: false, acknowledged: true });
  });

  it('operaciones Git no soportadas: merge en curso y HEAD desacoplado', async () => {
    const { r, id, parent } = await validated();
    writeFileSync(join(r.root, '.git/MERGE_HEAD'), `${parent}\n`);
    expect(await reason(r.store.commit(id, { message: 'x' }))).toBe('git_unsupported');
    rmSync(join(r.root, '.git/MERGE_HEAD'));
    git(r.root, 'checkout', '-q', '--detach');
    expect(await reason(r.store.commit(id, { message: 'x' }))).toBe('git_unsupported');
    expect((await r.store.get(id)).state).toBe('VALIDATED');
  });

  it('interrupción tras publicar la rama: el siguiente commit recupera sin duplicar', async () => {
    const { r, id } = await validated();
    const task = await r.store.get(id);
    const events = readFileSync(join(r.root, '.foker/tasks', `${id}.events.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const integrity = await checkCandidateIntegrity(r.root, task, events);
    // Simula el proceso que murió justo después de update-ref (sin ledger).
    const first = await createVerifiedCommit(r.root, task, events, integrity, { message: 'feat: x' });
    const out = await r.store.commit(id, { message: 'feat: x' });
    expect(out.commit.recovered).toBe(true);
    expect(out.commit.commit).toBe(first.commit);
    expect(git(r.root, 'rev-list', '--count', 'HEAD')).toBe('2');
  });

  it('verificador: attestation ausente, alterada, trasplantada y commit hecho fuera de Foker', async () => {
    const { r, id } = await validated();
    await r.store.commit(id, { message: 'feat: x' });
    const good = git(r.root, 'rev-parse', 'HEAD');
    // Alterada: otro árbol en la nota.
    const note = JSON.parse(git(r.root, 'notes', `--ref=${NOTES_REF}`, 'show', good));
    const tampered = JSON.stringify({ ...note, level: 'L2' });
    execFileSync('git', ['notes', `--ref=${NOTES_REF}`, 'add', '-f', '-F', '-', good], {
      cwd: r.root,
      input: tampered,
    });
    const v = await verifyCommit(r.root, good, { require: true });
    expect(v.status).toBe('failed');
    expect(v.checks.find((c) => c.name === 'attestation_digest')?.status).toBe('fail');
    execFileSync('git', ['notes', `--ref=${NOTES_REF}`, 'add', '-f', '-F', '-', good], {
      cwd: r.root,
      input: JSON.stringify(note),
    });
    expect((await verifyCommit(r.root, good, { require: true })).status).toBe('verified');
    // Commit fuera de Foker: sin attestation; con require falla.
    r.write('src/f2.ts', 'export const v2 = "fuera";\n');
    git(r.root, 'commit', '-q', '-am', 'fuera de foker');
    expect((await verifyCommit(r.root, 'HEAD')).status).toBe('unattested');
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('failed');
    // Trasplante: la nota buena copiada al commit ajeno.
    execFileSync('git', ['notes', `--ref=${NOTES_REF}`, 'add', '-f', '-F', '-', 'HEAD'], {
      cwd: r.root,
      input: JSON.stringify(note),
    });
    const t = await verifyCommit(r.root, 'HEAD', { require: true });
    expect(t.status).toBe('failed');
    expect(t.checks.filter((c) => c.status === 'fail').map((c) => c.name)).toEqual(
      expect.arrayContaining(['commit', 'tree', 'parent', 'trailers']),
    );
  });

  it('evidencia sellada alterada tras el commit: el verificador lo detecta', async () => {
    const { r, id } = await validated();
    const out = await r.store.commit(id, { message: 'feat: x' });
    const v1 = JSON.parse(readFileSync(join(r.root, out.commit.attestation.evidence_ref), 'utf8')) as TaskEvidence;
    const file = join(r.root, v1.sealed?.ref as string);
    const sealed = JSON.parse(readFileSync(file, 'utf8')) as SealedEvidence;
    writeFileSync(file, JSON.stringify({ ...sealed, attempt: 2 }));
    const v = await verifyCommit(r.root, 'HEAD', { require: true });
    expect(v.checks.find((c) => c.name === 'evidence')?.status).toBe('fail');
  });

  it.skipIf(!POSIX)('symlinks, binarios y permisos entran exactamente con el árbol validado', async () => {
    const r = await repo();
    const id = await r.begin(['src/**'], true);
    writeFileSync(join(r.root, 'src/bin.dat'), Buffer.from([0, 255, 1, 254, 0, 0, 7]));
    execFileSync('ln', ['-s', 'f0.ts', join(r.root, 'src/link.ts')]);
    chmodSync(join(r.root, 'src/f3.ts'), 0o755);
    expect((await r.submit(id)).state).toBe('VALIDATED');
    const out = await r.store.commit(id, { message: 'feat: tipos de archivo' });
    expect(git(r.root, 'rev-parse', 'HEAD^{tree}')).toBe(out.commit.tree);
    expect(git(r.root, 'ls-tree', 'HEAD', 'src/link.ts')).toMatch(/^120000 /);
    expect(git(r.root, 'ls-tree', 'HEAD', 'src/f3.ts')).toMatch(/^100755 /);
    expect(git(r.root, 'status', '--porcelain', '--', 'src')).toBe('');
  });

  it('submódulo con cambios sin commitear: el commit se rechaza', async () => {
    const sub = temp('ftie4-sub-');
    git(sub, 'init', '-q', '-b', 'main');
    writeFileSync(join(sub, 'x.txt'), 'x\n');
    git(sub, 'add', '-A');
    git(sub, '-c', 'user.email=s@example.invalid', '-c', 'user.name=s', 'commit', '-qm', 's');
    const r = await repo();
    git(r.root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'src/sub');
    git(r.root, 'commit', '-qm', 'submódulo');
    const id = await r.begin(['src/**'], true);
    writeFileSync(join(r.root, 'src/sub/x.txt'), 'sucio\n');
    r.write('src/f0.ts', 'export const v0 = 9;\n');
    const state = (await r.submit(id)).state;
    if (state === 'VALIDATED') expect(await reason(r.store.commit(id, { message: 'x' }))).toBe('git_unsupported');
    else expect(['REJECTED', 'BLOCKED']).toContain(state);
  });
});
