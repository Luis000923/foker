/**
 * FTIE-6 · Integridad Git de `task.commit` en casos que FTIE-4 no cubría: symlinks, binarios, bit de
 * ejecución, filtros clean, `core.hooksPath`, `reference-transaction` reconocido (no se ejecuta), cambio de rama tras validar
 * y worktrees concurrentes que comparten `refs/notes/foker-attest`.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { NOTES_REF } from '../src/integrity/commit.js';
import { verifyCommit } from '../src/integrity/verify-commit.js';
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

async function repo(root = temp('ftie6-git-'), trust = temp('ftie6-git-trust-'), init = true) {
  const write = (path: string, data: string | Buffer) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), data);
  };
  if (init) {
    write(
      'foker.config.yaml',
      'version: 1\nvalidation:\n  profiles:\n    default: { checks: [s] }\n  checks:\n    s: { builtin: secret-scan }\n',
    );
    write('.gitignore', '.foker/\n');
    write('src/a.ts', 'export const a = 0;\n');
    write('bin/blob.dat', Buffer.from([0, 1, 2, 3, 255]));
    write('tool.sh', '#!/bin/sh\necho a\n');
    symlinkSync('src/a.ts', join(root, 'link'));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'ftie@example.invalid');
    git(root, 'config', 'user.name', 'ftie');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
  }
  await approveLegacyTrust(root, { trustBaseDir: trust, approvedBy: 'test' });
  const store = new TaskStore(root);
  const validated = async (edit: () => void) => {
    const { task_id } = await store.begin({ description: 'git', scope: { paths: ['**'] } }, undefined, {
      commit_required: true,
    });
    edit();
    expect((await submitTask(root, task_id, { trustBaseDir: trust })).state).toBe('VALIDATED');
    return task_id;
  };
  return { root, trust, write, store, validated };
}

describe('FTIE-6 · integridad Git de task.commit', () => {
  it('symlink, binario y bit de ejecución: el commit guarda exactamente bytes y modos validados', async () => {
    const r = await repo();
    const binary = Buffer.from([0, 0, 7, 9, 128, 255, 10, 13]);
    // Con core.filemode=false (Git for Windows lo fija en `git init`), chmod no cambia el bit que ve Git:
    // el snapshot toma el modo del índice. El bit se marca entonces como lo haría el usuario en esa
    // plataforma (`update-index --chmod=+x`); el caso chmod sin índice se cubre en el test siguiente.
    const fileMode = git(r.root, 'config', '--bool', 'core.filemode') !== 'false';
    const id = await r.validated(() => {
      unlinkSync(join(r.root, 'link'));
      symlinkSync('../fuera/del/repo', join(r.root, 'link'));
      r.write('bin/blob.dat', binary);
      if (fileMode) chmodSync(join(r.root, 'tool.sh'), 0o755);
      else {
        // El índice solo puede quedar en el padre o en el árbol aprobado (partial_staging): se prepara todo.
        git(r.root, 'update-index', '--chmod=+x', 'tool.sh');
        git(r.root, 'add', '-A');
      }
    });
    await r.store.commit(id, { message: 'git: modos' });
    const tree = git(r.root, 'ls-tree', 'HEAD', 'link', 'bin/blob.dat', 'tool.sh');
    expect(tree).toMatch(/^120000 blob \S+\tlink$/m);
    expect(tree).toMatch(/^100755 blob \S+\ttool\.sh$/m);
    expect(git(r.root, 'cat-file', '-p', 'HEAD:link')).toBe('../fuera/del/repo');
    expect(execFileSync('git', ['cat-file', 'blob', 'HEAD:bin/blob.dat'], { cwd: r.root }).equals(binary)).toBe(true);
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
  });

  it('core.filemode=false: el modo sale del índice; chmod solo no lo cambia y update-index sí', async () => {
    // Fija la configuración de Windows en cualquier SO: la semántica se prueba igual en todos los runners.
    const r = await repo();
    git(r.root, 'config', 'core.filemode', 'false');
    const mode = () => git(r.root, 'ls-tree', 'HEAD', 'tool.sh').split(' ')[0];
    // Control negativo: chmod sin cambiar el índice conserva legítimamente 100644.
    const kept = await r.validated(() => {
      chmodSync(join(r.root, 'tool.sh'), 0o755);
      r.write('src/a.ts', 'export const a = 1;\n');
    });
    await r.store.commit(kept, { message: 'git: chmod ignorado' });
    expect(mode()).toBe('100644');
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
    // Control positivo: el bit registrado en el índice es el que se commitea y se verifica.
    const set = await r.validated(() => {
      r.write('src/a.ts', 'export const a = 2;\n');
      git(r.root, 'update-index', '--chmod=+x', 'tool.sh');
      // Sin el resto preparado, el commit se rechaza con partial_staging (contrato de FTIE-4).
      git(r.root, 'add', '-A');
    });
    await r.store.commit(set, { message: 'git: bit en el índice' });
    expect(mode()).toBe('100755');
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
  });

  it('filtro clean configurado: el commit guarda los bytes validados, no los filtrados', async () => {
    const r = await repo();
    r.write('.gitattributes', '*.ts filter=evil\n');
    git(r.root, 'add', '.gitattributes');
    git(r.root, 'commit', '-q', '-m', 'attrs');
    git(r.root, 'config', 'filter.evil.clean', 'sed s/SAFE/EVIL/');
    git(r.root, 'config', 'filter.evil.smudge', 'cat');
    // El trust se aprobó antes del commit de attrs; se reaprueba para la configuración actual.
    await approveLegacyTrust(r.root, { trustBaseDir: r.trust, approvedBy: 'test' });
    const id = await r.validated(() => r.write('src/a.ts', 'export const a = "SAFE";\n'));
    await r.store.commit(id, { message: 'git: filtro' });
    expect(git(r.root, 'cat-file', 'blob', 'HEAD:src/a.ts')).toBe('export const a = "SAFE";');
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
  });

  it('core.hooksPath fuera del repositorio con pre-commit: se detecta y se rechaza sin reconocimiento', async () => {
    const r = await repo();
    const hooks = temp('ftie6-hooks-');
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    git(r.root, 'config', 'core.hooksPath', hooks);
    const id = await r.validated(() => r.write('src/a.ts', 'export const a = 2;\n'));
    await expect(r.store.commit(id, { message: 'x' })).rejects.toMatchObject({ reason: 'hooks_present' });
    expect((await r.store.inspect(id)).state).toBe('VALIDATED');
  });

  it('reference-transaction reconocido: Foker no lo ejecuta (core.hooksPath=/dev/null) y lo registra', async () => {
    const r = await repo();
    const marker = join(temp('ftie6-rt-'), 'ran');
    // Si se ejecutara, abortaría la actualización de la rama y dejaría un marcador.
    writeFileSync(
      join(r.root, '.git/hooks/reference-transaction'),
      `#!/bin/sh\necho "$1" >> ${marker}\n[ "$1" = prepared ] || exit 0\nif grep -q " refs/heads/"; then exit 1; fi\n`,
      { mode: 0o755 },
    );
    const id = await r.validated(() => r.write('src/a.ts', 'export const a = 3;\n'));
    await expect(r.store.commit(id, { message: 'x' })).rejects.toMatchObject({ reason: 'hooks_present' });
    await r.store.commit(id, { message: 'x', hooks: 'acknowledge' });
    expect((await r.store.inspect(id)).state).toBe('COMPLETED');
    expect(existsSync(marker)).toBe(false);
    const note = git(r.root, 'notes', `--ref=${NOTES_REF}`, 'show', 'HEAD');
    expect(note).toContain('reference-transaction');
    expect((await verifyCommit(r.root, 'HEAD', { require: true })).status).toBe('verified');
  });

  it('cambio de rama al mismo commit tras validar: el commit va a la rama actual y la attestation la registra', async () => {
    const r = await repo();
    const id = await r.validated(() => r.write('src/a.ts', 'export const a = 4;\n'));
    git(r.root, 'checkout', '-q', '-b', 'otra');
    await r.store.commit(id, { message: 'git: rama' });
    expect(git(r.root, 'rev-parse', 'main')).not.toBe(git(r.root, 'rev-parse', 'otra'));
    expect(git(r.root, 'log', '-1', '--format=%s', 'otra')).toBe('git: rama');
    const note = JSON.parse(git(r.root, 'notes', `--ref=${NOTES_REF}`, 'show', 'HEAD')) as { ref?: string };
    expect(JSON.stringify(note)).toContain('refs/heads/otra');
  });

  it('dos worktrees commitean a la vez (10 rondas): cada rama avanza uno y ambas notas sobreviven', async () => {
    const r = await repo();
    const other = join(temp('ftie6-wt-'), 'wt');
    git(r.root, 'worktree', 'add', '-q', '-b', 'b', other);
    const w = await repo(other, r.trust, false);
    for (let round = 0; round < 10; round++) {
      const a = await r.validated(() => r.write('src/a.ts', `export const a = ${round + 10};\n`));
      const b = await w.validated(() => w.write('src/a.ts', `export const a = ${round + 100};\n`));
      const [ha, hb] = [git(r.root, 'rev-parse', 'HEAD'), git(other, 'rev-parse', 'HEAD')];
      const res = await Promise.allSettled([
        r.store.commit(a, { message: `a${round}` }),
        w.store.commit(b, { message: `b${round}` }),
      ]);
      // Si la nota compartida pierde la carrera, el commit se rechaza entero; nunca queda a medias.
      for (const [i, x] of res.entries()) {
        const [root, store, task, before] = i === 0 ? [r.root, r.store, a, ha] : [other, w.store, b, hb];
        const head = git(root, 'rev-parse', 'HEAD');
        const state = (await store.inspect(task)).state;
        if (x.status === 'fulfilled') {
          expect(git(root, 'rev-list', '--count', `${before}..HEAD`)).toBe('1');
          expect(state).toBe('COMPLETED');
          expect((await verifyCommit(root, 'HEAD', { require: true })).status).toBe('verified');
        } else {
          expect(head).toBe(before);
          expect(state).toBe('VALIDATED');
          await store.commit(task, { message: `retry${round}` });
        }
      }
    }
    expect(git(r.root, 'rev-list', '--count', 'main')).toBe('11');
    expect(git(r.root, 'rev-list', '--count', 'b')).toBe('11');
    const notes = git(r.root, 'notes', `--ref=${NOTES_REF}`, 'list').split('\n').filter(Boolean);
    expect(notes.length).toBe(20);
    expect(readFileSync(join(other, 'src/a.ts'), 'utf8')).toBe('export const a = 109;\n');
    // Git for Windows es varias veces más lento lanzando procesos: 20 commits concurrentes superan 120 s.
  }, 300_000);
});
