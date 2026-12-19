/**
 * Issue #24 · Benchmark de intervenciones humanas, latencia y tamaño de salida del motor de resolución.
 *
 * Repositorios temporales propios, sin modelos ni red, configuración y trust en un XDG temporal.
 * Escenario: N tareas consecutivas que cambian una ruta de `approval_required` (`docs/**`), como ocurre al
 * mantener documentación en un ciclo de Autofoker.
 * - antes: cada tarea queda en AWAITING_APPROVAL y exige `foker task approve` (comportamiento de main);
 * - después: una preautorización humana (`approvals grant`) y `task resolve` determinista en cada tarea.
 * Se cuentan intervenciones humanas, reintentos de submit, latencia de diagnose/resolve y bytes del
 * diagnóstico frente a los artefactos que un agente leería para deducir el bloqueo (tarea + evidencia).
 * Las decisiones del motor no llaman a ningún proveedor: tokens de modelo = 0 por construcción; los bytes
 * se convierten a tokens estimados (bytes/4) solo como referencia de contexto evitado.
 * Uso: node scripts/bench-issue24.ts [--n 10] [--json salida.json]
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const repo = resolve(import.meta.dirname, '..');
// biome-ignore lint/suspicious/noExplicitAny: script de medición sobre el build
const e: any = await import(join(repo, 'packages/engine/dist/index.js'));
// biome-ignore lint/suspicious/noExplicitAny: script de medición sobre el build
const p: any = await import(join(repo, 'packages/policy/dist/index.js'));
const { values } = parseArgs({ options: { json: { type: 'string' }, n: { type: 'string', default: '10' } } });
const N = Number(values.n);

const work = mkdtempSync(join(tmpdir(), 'issue24-bench-'));
const cfg = join(work, 'cfg');
process.env['XDG_CONFIG_HOME'] = cfg;

async function fixture() {
  const root = mkdtempSync(join(work, 'r-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'b@example.invalid');
  git('config', 'user.name', 'b');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(
    join(root, 'foker.config.yaml'),
    'version: 1\nvalidation:\n  profiles:\n    default: { checks: [s] }\n  checks:\n    s: { builtin: secret-scan }\npolicy:\n  approval_required:\n    paths: ["docs/**"]\n',
  );
  writeFileSync(join(root, '.gitignore'), '.foker/\n');
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs/guide.md'), '# Guía\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const loaded = await e.loadConfig(root);
  await new p.TrustStore(cfg).approve(root, loaded.commandsHash, 'bench');
  return { root, git };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.floor((s.length - 1) / 2)] as number) : 0;
};

async function run(mode: 'before' | 'after') {
  const { root, git } = await fixture();
  const store = new e.TaskStore(root, { actor: 'cli:bench' });
  let human = 0;
  let submits = 0;
  const diagnoseMs: number[] = [];
  const resolveMs: number[] = [];
  let diagnosisBytes = 0;
  let artifactBytes = 0;
  if (mode === 'after') {
    const loaded = await e.loadConfig(root);
    await new e.GrantStore(cfg).create({
      root,
      categories: ['approval_path'],
      paths: ['docs/**'],
      reason: 'bench: documentación',
      ttlMs: 24 * 3600_000,
      createdBy: 'cli:bench',
      policy: loaded.policy,
      origin: 'cli',
    });
    human++; // la preautorización es una intervención humana
  }
  for (let i = 0; i < N; i++) {
    const task = await store.begin({ description: `doc ${i}`, scope: { paths: ['docs/**'] } });
    writeFileSync(join(root, 'docs/guide.md'), `# Guía\n\nrevisión ${i}\n`);
    const submitted = await e.submitTask(root, task.task_id, { trustBaseDir: cfg });
    submits++;
    if (submitted.state !== 'AWAITING_APPROVAL') throw new Error(`estado inesperado ${submitted.state}`);
    let t = performance.now();
    const d = await e.diagnoseTask(root, task.task_id, { grantsBaseDir: cfg, authzBaseDir: cfg });
    diagnoseMs.push(performance.now() - t);
    diagnosisBytes += JSON.stringify(d).length;
    const record = readFileSync(join(root, '.foker/tasks', `${task.task_id}.json`), 'utf8');
    const evidence = readFileSync(join(root, submitted.evidence), 'utf8');
    artifactBytes += record.length + evidence.length;
    if (mode === 'before') {
      await store.approve(task.task_id, 'cli:bench', undefined, { assurance: 'L1' });
      human++;
    } else {
      t = performance.now();
      const r = await e.resolveTask(root, task.task_id, { grantsBaseDir: cfg, authzBaseDir: cfg });
      resolveMs.push(performance.now() - t);
      if (r.record.outcome !== 'auto_approved') throw new Error(`no resuelta: ${JSON.stringify(r.diagnosis)}`);
    }
    const final = await store.get(task.task_id);
    if (final.state !== 'COMPLETED') throw new Error(`no completada: ${final.state}`);
    if (!(await store.verifyLedger(task.task_id))) throw new Error('ledger inválido');
    git('add', '-A');
    git('commit', '-q', '-m', `doc ${i}`);
  }
  return {
    mode,
    tasks: N,
    human_interventions: human,
    submits,
    diagnose_ms_median: Number(median(diagnoseMs).toFixed(2)),
    resolve_ms_median: Number(median(resolveMs).toFixed(2)),
    diagnosis_bytes_per_task: Math.round(diagnosisBytes / N),
    artifact_bytes_per_task: Math.round(artifactBytes / N),
    model_tokens_for_decisions: 0,
  };
}

try {
  const before = await run('before');
  const after = await run('after');
  const result = {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    before,
    after,
    reduction_human_interventions: `${before.human_interventions} → ${after.human_interventions}`,
  };
  console.log(JSON.stringify(result, null, 2));
  if (values.json) writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
