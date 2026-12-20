/**
 * Issue #24 (ADR-051) · Benchmark de resolución de bloqueos.
 *
 * Repositorios temporales propios, sin modelos ni red, configuración y trust en un XDG temporal. Mezcla
 * representativa de tareas, en ciclo:
 *   - docs:    cambio en una ruta de aprobación (`docs/**`) cubierta por una preautorización;
 *   - config:  cambio en una ruta de aprobación (`config/**`) SIN preautorización (persona siempre);
 *   - src:     cambio ordinario dentro del alcance (sin aprobación);
 *   - secret:  credencial sintética añadida (BLOCKED: persona siempre).
 *
 * Modos:
 *   - baseline: motor indicado con --engine-root (p. ej. main compilado aparte); toda aprobación es humana.
 *   - after:    este árbol; una preautorización humana y `resolveTask` antes de pedir intervención.
 *
 * Las decisiones del motor no llaman a ningún proveedor: tokens de modelo = 0 por construcción. El contexto
 * que necesita el agente para entender un bloqueo se mide en bytes: registro + evidencia (baseline) frente
 * al diagnóstico (after).
 *
 * Uso: node scripts/bench-issue24.ts [--n 100] [--engine-root RUTA] [--json salida.json]
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const here = resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: {
    json: { type: 'string' },
    n: { type: 'string', default: '100' },
    'engine-root': { type: 'string' },
  },
});
const N = Number(values.n);
const baselineRoot = resolve(values['engine-root'] ?? here);

// biome-ignore lint/suspicious/noExplicitAny: el script carga dist/ compilado sin tipos.
type Mod = any;
const load = async (root: string) => ({
  e: (await import(join(root, 'packages/engine/dist/index.js'))) as Mod,
  p: (await import(join(root, 'packages/policy/dist/index.js'))) as Mod,
});

const work = mkdtempSync(join(tmpdir(), 'issue24-bench-'));
const cfg = join(work, 'cfg');
process.env['XDG_CONFIG_HOME'] = cfg;

type Kind = 'docs' | 'config' | 'src' | 'secret';
const KINDS: Kind[] = ['docs', 'config', 'src', 'secret'];
// Credencial sintética con forma de clave de proveedor: la detecta el escáner, no es real.
const SYNTHETIC = ['AKIA', 'BENCHSYNTHETIC00'].join('');

async function fixture(m: { e: Mod; p: Mod }) {
  const root = mkdtempSync(join(work, 'r-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'b@example.invalid');
  git('config', 'user.name', 'b');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(
    join(root, 'foker.config.yaml'),
    'version: 1\nvalidation:\n  profiles:\n    default: { checks: [s] }\n  checks:\n    s: { builtin: secret-scan }\npolicy:\n  approval_required:\n    paths: ["docs/**", "config/**"]\n',
  );
  writeFileSync(join(root, '.gitignore'), '.foker/\n');
  for (const d of ['docs', 'config', 'src']) mkdirSync(join(root, d));
  writeFileSync(join(root, 'docs/guide.md'), '# Guía\n');
  writeFileSync(join(root, 'config/app.json'), '{}\n');
  writeFileSync(join(root, 'src/app.ts'), 'export const v = 0;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const loaded = await m.e.loadConfig(root);
  await new m.p.TrustStore(cfg).approve(root, loaded.commandsHash, 'bench');
  return { root, git };
}

const pct = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] as number) : 0;
};
const round = (x: number) => Number(x.toFixed(2));

async function run(mode: 'baseline' | 'after') {
  const m = await load(mode === 'baseline' ? baselineRoot : here);
  const { root, git } = await fixture(m);
  const store = new m.e.TaskStore(root, { actor: 'cli:bench' });
  const human: Record<string, number> = { grant: 0, approve: 0, blocked: 0 };
  let errors = 0;
  let retries = 0;
  let submits = 0;
  const taskMs: number[] = [];
  const resolveMs: number[] = [];
  let contextBytes = 0;
  let blockedTasks = 0;
  const outcomes: Record<string, number> = {};
  if (mode === 'after') {
    const loaded = await m.e.loadConfig(root);
    await new m.e.GrantStore(cfg).create({
      root,
      categories: ['approval_path'],
      paths: ['docs/**'],
      reason: 'bench: documentación',
      ttlMs: 24 * 3600_000,
      createdBy: 'cli:bench',
      policy: loaded.policy,
      origin: 'cli',
    });
    human['grant'] = 1;
  }
  for (let i = 0; i < N; i++) {
    const kind = KINDS[i % KINDS.length] as Kind;
    const started = performance.now();
    try {
      const scope = { docs: 'docs/**', config: 'config/**', src: 'src/**', secret: 'src/**' }[kind];
      const task = await store.begin({ description: `${kind} ${i}`, scope: { paths: [scope] } });
      if (kind === 'docs') writeFileSync(join(root, 'docs/guide.md'), `# Guía\n\nrevisión ${i}\n`);
      if (kind === 'config') writeFileSync(join(root, 'config/app.json'), `{ "rev": ${i} }\n`);
      if (kind === 'src') writeFileSync(join(root, 'src/app.ts'), `export const v = ${i};\n`);
      if (kind === 'secret') writeFileSync(join(root, `src/k${i}.ts`), `export const k = "${SYNTHETIC}";\n`);
      const submitted = await m.e.submitTask(root, task.task_id, { trustBaseDir: cfg });
      submits++;
      const blocked = submitted.state === 'AWAITING_APPROVAL' || submitted.state === 'BLOCKED';
      if (blocked) {
        blockedTasks++;
        if (mode === 'baseline') {
          // Sin diagnóstico: el agente lee registro y evidencia para entender el bloqueo.
          const record = readFileSync(join(root, '.foker/tasks', `${task.task_id}.json`), 'utf8');
          const evidence = submitted.evidence ? readFileSync(join(root, submitted.evidence), 'utf8') : '';
          contextBytes += record.length + evidence.length;
        } else {
          const t = performance.now();
          const r = await m.e.resolveTask(root, task.task_id, { grantsBaseDir: cfg, authzBaseDir: cfg });
          resolveMs.push(performance.now() - t);
          contextBytes += JSON.stringify(r.diagnosis).length;
          outcomes[r.record.outcome] = (outcomes[r.record.outcome] ?? 0) + 1;
          if (kind === 'docs' && r.record.outcome !== 'auto_approved') retries++;
        }
        const now = await store.get(task.task_id);
        if (now.state === 'AWAITING_APPROVAL') {
          await store.approve(task.task_id, 'cli:bench', undefined, { assurance: 'L1' });
          human['approve'] = (human['approve'] ?? 0) + 1;
        } else if (now.state === 'BLOCKED') {
          // La persona revisa y descarta: la credencial sintética se elimina y la tarea se cancela.
          human['blocked'] = (human['blocked'] ?? 0) + 1;
          rmSync(join(root, `src/k${i}.ts`), { force: true });
          await store.cancel(task.task_id, 'bench: credencial descartada');
        }
      }
      const final = await store.get(task.task_id);
      if (!['COMPLETED', 'CANCELLED'].includes(final.state)) throw new Error(`estado final ${final.state}`);
      if (!(await store.verifyLedger(task.task_id))) throw new Error('ledger inválido');
      git('add', '-A');
      if (execFileSync('git', ['status', '--porcelain'], { cwd: root }).length)
        git('commit', '-q', '-m', `${kind} ${i}`);
    } catch (error) {
      errors++;
      if (errors <= 3) console.error(`[${mode}] tarea ${i} (${kind}): ${(error as Error).message}`);
      git('reset', '-q', '--hard');
      git('clean', '-qfd', '--', 'docs', 'config', 'src');
    }
    taskMs.push(performance.now() - started);
  }
  const interventions = Object.values(human).reduce((a, b) => a + b, 0);
  return {
    mode,
    engine: mode === 'baseline' ? baselineRoot : here,
    tasks: N,
    blocked_tasks: blockedTasks,
    human_interventions: interventions,
    human_breakdown: human,
    submits,
    retries,
    errors,
    task_ms_median: round(pct(taskMs, 0.5)),
    task_ms_p95: round(pct(taskMs, 0.95)),
    resolve_ms_median: round(pct(resolveMs, 0.5)),
    resolve_ms_p95: round(pct(resolveMs, 0.95)),
    context_bytes_per_blocked_task: blockedTasks ? Math.round(contextBytes / blockedTasks) : 0,
    model_tokens_for_decisions: 0,
    ...(mode === 'after' ? { outcomes } : {}),
  };
}

try {
  const baseline = await run('baseline');
  const after = await run('after');
  const result = {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    baseline,
    after,
    human_interventions: `${baseline.human_interventions} → ${after.human_interventions}`,
  };
  console.log(JSON.stringify(result, null, 2));
  if (values.json) writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`);
  if (baseline.errors || after.errors) process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
