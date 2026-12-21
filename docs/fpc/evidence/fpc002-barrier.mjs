#!/usr/bin/env node
/**
 * FPC-002 · Reproducción a nivel Foker de la nota de attestation perdida.
 *
 * Dos worktrees del mismo repositorio validan una tarea cada uno y llaman a `TaskStore.commit` a la vez.
 * Un shim de `git` antepuesto al PATH detiene cada `git notes add` en una barrera hasta que llegan los
 * dos procesos y después ejecuta el git real. No cambia código de producto: solo fuerza el solapamiento
 * que en CI ocurre por azar.
 *
 * Modos (argumento 1):
 * - `barrier`: barrera activa (caso a demostrar).
 * - `sequential`: sin barrera y commits uno detrás de otro (control negativo).
 * Argumento 2: rondas (por defecto 20).
 *
 * Requisitos: POSIX (el shim es `sh`), `pnpm build` hecho (usa `packages/*\/dist`).
 * Uso: node docs/fpc/evidence/fpc002-barrier.mjs barrier 20
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const { approveLegacyTrust } = await import(join(repoRoot, 'packages/engine/dist/authz/trust.js'));
const { TaskStore } = await import(join(repoRoot, 'packages/engine/dist/tasks/index.js'));
const { submitTask } = await import(join(repoRoot, 'packages/engine/dist/tasks/transaction.js'));
const { verifyCommit } = await import(join(repoRoot, 'packages/engine/dist/integrity/verify-commit.js'));

const mode = process.argv[2] ?? 'barrier';
const rounds = Number(process.argv[3] ?? 20);
const work = mkdtempSync(join(tmpdir(), 'fpc002-'));
const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const git = (cwd, ...args) => execFileSync(realGit, args, { cwd, encoding: 'utf8' }).trim();

// Shim: solo `notes ... add` espera a que haya dos llegadas en la ronda actual ($FPC002_BARRIER).
const bin = join(work, 'bin');
mkdirSync(bin);
writeFileSync(
  join(bin, 'git'),
  `#!/bin/sh
case " $* " in
  *" notes "*" add "*)
    if [ -n "$FPC002_BARRIER" ]; then
      d="$FPC002_BARRIER/$(cat "$FPC002_BARRIER/round")"; mkdir -p "$d"; : > "$d/$$"
      n=0; while [ "$(ls "$d" | wc -l)" -lt 2 ] && [ $n -lt 5000 ]; do sleep 0.001; n=$((n+1)); done
    fi;;
esac
[ -n "$FPC002_LOG" ] && echo "$$ $(date +%s.%N) $*" >> "$FPC002_LOG"
exec "${realGit}" "$@"
`,
);
chmodSync(join(bin, 'git'), 0o755);
const barrier = join(work, 'barrier');
mkdirSync(barrier);
process.env.PATH = `${bin}:${process.env.PATH}`;
if (mode === 'barrier') process.env.FPC002_BARRIER = barrier;

async function setup(root, trust, init) {
  const write = (p, d) => {
    mkdirSync(join(root, p, '..'), { recursive: true });
    writeFileSync(join(root, p), d);
  };
  if (init) {
    write(
      'foker.config.yaml',
      'version: 1\nvalidation:\n  profiles:\n    default: { checks: [s] }\n  checks:\n    s: { builtin: secret-scan }\n',
    );
    write('.gitignore', '.foker/\n');
    write('src/a.ts', 'export const a = 0;\n');
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'fpc@example.invalid');
    git(root, 'config', 'user.name', 'fpc');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
  }
  await approveLegacyTrust(root, { trustBaseDir: trust, approvedBy: 'fpc002' });
  const store = new TaskStore(root);
  const validated = async (content) => {
    const { task_id } = await store.begin({ description: 'fpc002', scope: { paths: ['**'] } }, undefined, {
      commit_required: true,
    });
    write('src/a.ts', content);
    const state = (await submitTask(root, task_id, { trustBaseDir: trust })).state;
    if (state !== 'VALIDATED') throw new Error(`submit: ${state}`);
    return task_id;
  };
  return { root, store, validated };
}

const trust = join(work, 'trust');
const a = await setup(join(work, 'main'), trust, true);
const otherRoot = join(work, 'wt');
git(a.root, 'worktree', 'add', '-q', '-b', 'b', otherRoot);
const b = await setup(otherRoot, trust, false);

const tally = { rounds, both_fulfilled: 0, rejected: 0, fulfilled_without_note: 0, verify_failed: 0 };
for (let round = 0; round < rounds; round++) {
  writeFileSync(join(barrier, 'round'), String(round));
  const ta = await a.validated(`export const a = ${round + 10};\n`);
  const tb = await b.validated(`export const a = ${round + 100};\n`);
  const jobs = [
    [a, ta],
    [b, tb],
  ];
  const results =
    mode === 'sequential'
      ? [
          await Promise.allSettled([a.store.commit(ta, { message: `a${round}` })]).then((r) => r[0]),
          await Promise.allSettled([b.store.commit(tb, { message: `b${round}` })]).then((r) => r[0]),
        ]
      : await Promise.allSettled(jobs.map(([s, t], i) => s.store.commit(t, { message: `${'ab'[i]}${round}` })));
  if (results.every((x) => x.status === 'fulfilled')) tally.both_fulfilled++;
  for (const [i, x] of results.entries()) {
    const [s, t] = jobs[i];
    if (x.status !== 'fulfilled') {
      tally.rejected++;
      // Mantiene el estado del bucle: reintenta de forma secuencial (como el test de CI).
      await s.store.commit(t, { message: `retry${round}` });
      continue;
    }
    const v = await verifyCommit(s.root, 'HEAD', { require: true });
    if (v.status !== 'verified') {
      tally.verify_failed++;
      if (v.checks.some((c) => c.name === 'attestation' && c.status === 'fail')) tally.fulfilled_without_note++;
      if (!tally.example)
        tally.example = {
          round,
          worktree: i === 0 ? 'main' : 'wt',
          task_state: (await s.store.inspect(t)).state,
          verify: { status: v.status, checks: v.checks },
        };
    }
  }
}
console.log(JSON.stringify({ mode, git: git(work, '--version'), node: process.version, ...tally }, null, 2));
rmSync(work, { recursive: true, force: true });
