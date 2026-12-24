/**
 * Benchmark de FTIE-2: coste de la transacción de validación por modo.
 *
 *   A · in_place          checks en el working tree; dependencias y artefactos ignorados preexistentes.
 *   B · snapshot (disco)  árbol candidato materializado en ext4/disco; `prepare` instala (copy) y construye.
 *   C · snapshot (RAM)    igual que B con el snapshot en tmpfs (`os.tmpdir()`): misma verificación previa y
 *                         posterior, sin cachés nuevas.
 *   D · no adoptada       igual que B pero importando paquetes con hardlinks al store de pnpm. Solo se mide
 *                         para cuantificar: un check podría escribir en el store compartido.
 *
 * Cada modo usa un clon desechable de HEAD fuera del repositorio. «Frío» es la primera ejecución en el clon
 * recién creado (sin artefactos de compilación propios del clon; la caché de páginas del SO no se vacía);
 * «caliente», las siguientes. Cada medida es un proceso hijo y la CPU y la RSS máxima se leen con
 * getrusage(RUSAGE_CHILDREN) desde un envoltorio Python. Tokens ≈ caracteres de la salida JSON / 4.
 * No ejecuta modelos.
 *
 * Uso: node scripts/bench-ftie2.ts [--runs 3] [--modes A,B,C,D] [--json ruta] [--md ruta]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const repo = resolve(import.meta.dirname, '..');
const { values: args } = parseArgs({
  options: {
    runs: { type: 'string', default: '3' },
    modes: { type: 'string', default: 'A,B,C,D' },
    json: { type: 'string' },
    md: { type: 'string' },
    worker: { type: 'string' },
  },
});

type Mode = 'A' | 'B' | 'C' | 'D';
interface WorkerInput {
  mode: Mode;
  root: string;
  trustBaseDir: string;
  snapshotBase: string | null;
  run: number;
}
interface WorkerOutput {
  state: string;
  submit_ms: number;
  verify_ms: number;
  durations: Record<string, number>;
  verify_matches: boolean;
  temp_bytes: number;
  submit_tokens: number;
  verify_tokens: number;
  problems: string[];
}

const engine = async () =>
  (await import(join(repo, 'packages/engine/dist/index.js'))) as {
    TaskStore: new (root: string) => { begin(i: object): Promise<{ task_id: string }> };
    submitTask(
      root: string,
      id: string,
      o: object,
    ): Promise<{
      state: string;
      evidence: string;
      gates: { gate: string; status: string; findings: { code?: string; message: string; file?: string }[] }[];
    }>;
    verifyTask(root: string, id: string, o: object): Promise<{ matches: boolean }>;
    loadSealed(dir: string): Promise<{ telemetry: { durations_ms: Record<string, number> } | null }>;
  };

async function worker(input: WorkerInput): Promise<WorkerOutput> {
  const { TaskStore, submitTask, verifyTask, loadSealed } = await engine();
  const { task_id } = await new TaskStore(input.root).begin({
    description: `bench ftie-2 ${input.mode} ${input.run}`,
    scope: { paths: ['**'] },
    profile: 'bench',
  });
  // The root is a temporary directory of this script.
  // nosemgrep: ts-path-traversal
  writeFileSync(join(input.root, 'bench-note.md'), `ejecución ${input.run}\n`);
  let tempBytes = 0;
  const options = {
    trustBaseDir: input.trustBaseDir,
    mode: input.mode === 'A' ? 'in_place' : 'snapshot',
    ...(input.snapshotBase ? { snapshotBase: input.snapshotBase } : {}),
    hooks: {
      afterChecks: ({ root, evalRoot }: { root: string; evalRoot: string }) => {
        if (evalRoot !== root)
          tempBytes = Number(execFileSync('du', ['-sb', evalRoot], { encoding: 'utf8' }).split('\t')[0]);
      },
    },
  };
  let t = performance.now();
  const submitted = await submitTask(input.root, task_id, options);
  const submitMs = performance.now() - t;
  // nosemgrep: ts-path-traversal
  const v1 = JSON.parse(readFileSync(join(input.root, submitted.evidence), 'utf8')) as { sealed: { ref: string } };
  const sealed = await loadSealed(join(input.root, v1.sealed.ref, '..'));
  t = performance.now();
  const { hooks: _, ...verifyOptions } = options;
  const verified = await verifyTask(input.root, task_id, verifyOptions);
  const verifyMs = performance.now() - t;
  return {
    state: submitted.state,
    submit_ms: Math.round(submitMs),
    verify_ms: Math.round(verifyMs),
    durations: sealed.telemetry?.durations_ms ?? {},
    verify_matches: verified.matches,
    temp_bytes: tempBytes,
    submit_tokens: Math.ceil(JSON.stringify(submitted).length / 4),
    verify_tokens: Math.ceil(JSON.stringify(verified).length / 4),
    problems: submitted.gates
      .filter((g) => g.status !== 'pass' && g.status !== 'skipped')
      .flatMap((g) => g.findings.map((f) => `${g.gate}: ${f.code ?? ''} ${f.message} ${f.file ?? ''}`.slice(0, 300))),
  };
}

if (args.worker) {
  process.stdout.write(JSON.stringify(await worker(JSON.parse(args.worker) as WorkerInput)));
  process.exit(0);
}

// ------------------------------------------------------------------ driver
const PY = `import json, resource, subprocess, sys
p = subprocess.run(sys.argv[1:], capture_output=True, text=True)
r = resource.getrusage(resource.RUSAGE_CHILDREN)
print(json.dumps({"rc": p.returncode, "out": p.stdout, "err": p.stderr[-2000:], "cpu_s": r.ru_utime + r.ru_stime, "maxrss_kib": r.ru_maxrss}))`;

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const scratch = mkdtempSync(join(tmpdir(), 'foker-bench-ftie2-'));
const diskBase = join(homedir(), '.cache/foker-wt/bench-ftie2');
mkdirSync(diskBase, { recursive: true });
const diskScratch = mkdtempSync(join(diskBase, 'snap-'));

function config(mode: Mode): string {
  const importMethod = mode === 'D' ? 'hardlink' : 'copy';
  return [
    'version: 1',
    'validation:',
    ...(mode === 'A' ? [] : ['  isolation:', '    mode: snapshot', '    prepare: [install, build]']),
    '  profiles:',
    '    bench: { checks: [typecheck, lint, secrets] }',
    '  checks:',
    `    install: { run: ["pnpm", "install", "--offline", "--frozen-lockfile", "--package-import-method=${importMethod}"], timeout_s: 600 }`,
    '    build: { run: ["pnpm", "-s", "build"], timeout_s: 600 }',
    '    typecheck: { run: ["pnpm", "-s", "typecheck"], timeout_s: 300 }',
    '    lint: { run: ["pnpm", "-s", "lint"], timeout_s: 120 }',
    '    secrets: { builtin: secret-scan }',
    '',
  ].join('\n');
}

async function setup(mode: Mode) {
  const root = join(scratch, `clone-${mode}`);
  git(repo, 'clone', '-q', '--no-hardlinks', repo, root);
  git(root, 'config', 'user.email', 'bench@example.invalid');
  git(root, 'config', 'user.name', 'bench');
  git(root, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'foker.config.yaml'), config(mode));
  git(root, 'commit', '-qam', 'bench: configuración del benchmark');
  const trustBaseDir = join(scratch, `trust-${mode}`);
  const { TrustStore } = (await import(join(repo, 'packages/policy/dist/index.js'))) as {
    TrustStore: new (dir: string) => { approve(root: string, hash: string, by: string): Promise<void> };
  };
  const { loadConfig } = (await import(join(repo, 'packages/engine/dist/index.js'))) as {
    loadConfig(root: string): Promise<{ commandsHash: string }>;
  };
  await new TrustStore(trustBaseDir).approve(root, (await loadConfig(root)).commandsHash, 'bench-ftie2');
  let externalPrepMs = 0;
  if (mode === 'A') {
    // En sitio las dependencias y los artefactos ignorados vienen de fuera de la transacción.
    const t = performance.now();
    execFileSync('pnpm', ['install', '--offline', '--frozen-lockfile', '--package-import-method=copy'], {
      cwd: root,
      stdio: 'ignore',
    });
    execFileSync('pnpm', ['-s', 'build'], { cwd: root, stdio: 'ignore' });
    externalPrepMs = Math.round(performance.now() - t);
  }
  return { root, trustBaseDir, externalPrepMs };
}

const modes = (args.modes as string).split(',') as Mode[];
const runs = Number(args.runs);
const rows: Record<string, unknown>[] = [];
for (const mode of modes) {
  const { root, trustBaseDir, externalPrepMs } = await setup(mode);
  const snapshotBase = mode === 'B' || mode === 'D' ? diskScratch : null;
  for (let run = 1; run <= runs; run++) {
    const input: WorkerInput = { mode, root, trustBaseDir, snapshotBase, run };
    const r = spawnSync(
      'python3',
      ['-c', PY, process.execPath, join(repo, 'scripts/bench-ftie2.ts'), '--worker', JSON.stringify(input)],
      { encoding: 'utf8', maxBuffer: 64 << 20 },
    );
    const wrapped = JSON.parse(r.stdout) as { rc: number; out: string; err: string; cpu_s: number; maxrss_kib: number };
    if (wrapped.rc !== 0) throw new Error(`worker ${mode}/${run}: ${wrapped.err}`);
    const out = JSON.parse(wrapped.out) as WorkerOutput;
    rows.push({
      mode,
      run,
      phase: run === 1 ? 'frío' : 'caliente',
      external_prepare_ms: mode === 'A' && run === 1 ? externalPrepMs : 0,
      ...out,
      cpu_s: Math.round(wrapped.cpu_s * 100) / 100,
      maxrss_mib: Math.round(wrapped.maxrss_kib / 1024),
    });
    process.stderr.write(
      `${mode} ${run}: ${out.state} submit=${out.submit_ms}ms verify=${out.verify_ms}ms ${out.problems.slice(0, 5).join(' | ')}\n`,
    );
  }
}
rmSync(scratch, { recursive: true, force: true });
rmSync(diskScratch, { recursive: true, force: true });

const meta = {
  generated_at: new Date().toISOString(),
  head: git(repo, 'rev-parse', 'HEAD'),
  node: process.version,
  pnpm: execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim(),
  platform: `${process.platform}-${process.arch}`,
  tmpdir_fs: execFileSync('stat', ['-f', '-c', '%T', tmpdir()], { encoding: 'utf8' }).trim(),
  disk_fs: execFileSync('stat', ['-f', '-c', '%T', diskBase], { encoding: 'utf8' }).trim(),
  runs,
};
if (args.json) writeFileSync(args.json, `${JSON.stringify({ meta, rows }, null, 2)}\n`);
const d = (r: Record<string, unknown>, k: string) => (r['durations'] as Record<string, number>)[k] ?? 0;
const table = [
  '| Modo | Fase | Estado | Prep. externa | Captura pre | Materializar | Prepare | Gates | Verif. snapshot | Captura post | Total submit | Verify | CPU s | RSS máx MiB | Temp MiB | Tokens submit/verify | matches |',
  '|---|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|---|',
  ...rows.map(
    (r) =>
      `| ${r['mode']} | ${r['phase']} | ${r['state']} | ${r['external_prepare_ms']} | ${d(r, 'capture_pre')} | ${d(r, 'materialize')} | ${d(r, 'prepare')} | ${d(r, 'gates')} | ${d(r, 'verify_snapshot')} | ${d(r, 'capture_post')} | ${r['submit_ms']} | ${r['verify_ms']} | ${r['cpu_s']} | ${r['maxrss_mib']} | ${Math.round(Number(r['temp_bytes']) / 2 ** 20)} | ${r['submit_tokens']}/${r['verify_tokens']} | ${r['verify_matches']} |`,
  ),
].join('\n');
if (args.md) writeFileSync(args.md, `${table}\n`);
process.stdout.write(`${JSON.stringify(meta)}\n${table}\n`);
