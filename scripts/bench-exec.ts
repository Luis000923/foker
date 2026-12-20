#!/usr/bin/env node
/**
 * Benchmark determinista de `foker exec` (FSDE incremento 3) sobre el corpus congelado
 * bench/exec-corpus/ (salidas reales; ver scripts/exec-corpus.ts). No ejecuta herramientas ni modelos.
 *
 * Compara, por fixture, lo que recibiría un agente:
 *   raw      salida completa (Bash sin optimizar)
 *   tail50   últimas 50 líneas (output_tail actual de runCheck / task verify)
 *   shrink   shrinkPayload(raw, log) (lo que hoy devuelve el MCP en output_tail)
 *   compact  foker exec, modo compacto (defecto)
 *   standard foker exec, modo estándar
 * Tokens: ESTIMADOS con bytes-lf/3.2@1 (no hay tokenizador local del modelo en el repo).
 *
 * Criterios (congelados antes de medir, v1):
 *   - Un diagnóstico del gold está «en resumen» si su clave (archivo:línea o nombre del test)
 *     aparece en el texto; «referenciado» si el resumidor lo reconoció (mismo código, dentro del
 *     recuento) y el texto declara diagnósticos omitidos con la referencia LOG; si no, «perdido».
 *   - Falso positivo: diagnóstico de tipo error/fallo/crítico reconocido por encima del gold de su código.
 *   - Integridad del exit code: la cabecera lleva el exit o la señal reales y nunca «pass» si exit≠0.
 *
 * Uso: node scripts/bench-exec.ts [--rss archivo]  (con --rss mide la RSS máxima en streaming)
 */
import { spawnSync } from 'node:child_process';
import { createReadStream, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadBuilt } from './lib/built.mjs';

// FSDE-P2-08: tipos del código fuente del candidato; en ejecución, `dist/` comprobado.
const { estimateTokens } = await loadBuilt<typeof import('../packages/core/src/index.js')>('core');
const engine = await loadBuilt<typeof import('../packages/engine/src/index.js')>('engine');
const { OutputDigest, renderDigest, classifyOperation, EXEC_BUDGETS, shrinkPayload } = engine;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const corpus = join(repo, 'bench/exec-corpus');

type Status = 'pass' | 'fail' | 'killed';
interface Gold {
  code: string;
  key: string;
}
interface Fixture {
  name: string;
  tool: string;
  check: string;
  case: string;
  exit_code: number | null;
  signal: string | null;
  gold: Gold[];
}

/** Modo RSS: procesa un archivo en streaming en un proceso limpio e imprime la RSS máxima (KiB). */
if (process.argv[2] === '--rss') {
  const file = process.argv[3];
  if (file && file !== '-') {
    const digest = new OutputDigest();
    const reader = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of reader) digest.push('stdout', line);
    renderDigest({
      ref: 'LOG-0001',
      check: 'big',
      status: 'pass',
      exitCode: 0,
      signal: null,
      budgetTokens: 250,
      mode: 'compact',
      digest: digest.snapshot(),
    });
  }
  console.log(process.resourceUsage().maxRSS);
  process.exit(0);
}

function statusOf(f: Fixture): Status {
  if (f.signal) return 'killed';
  return f.exit_code === 0 ? 'pass' : 'fail';
}
function digestText(text: string) {
  const d = new OutputDigest();
  for (const line of text.split('\n')) d.push('stdout', line);
  return d.snapshot();
}
function render(f: Fixture, snapshot: ReturnType<typeof digestText>, mode: 'compact' | 'standard') {
  const status = statusOf(f);
  const op = classifyOperation(f.check, [f.tool]);
  const base = status === 'pass' ? EXEC_BUDGETS[op].pass : EXEC_BUDGETS[op].fail;
  return renderDigest({
    ref: 'LOG-0001',
    check: f.check,
    status,
    exitCode: f.exit_code,
    signal: f.signal,
    budgetTokens: mode === 'standard' ? base * 3 : base,
    mode,
    digest: snapshot,
  });
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const pct = (before: number, after: number) => (before ? Math.round((1000 * (before - after)) / before) / 10 : 0);

/** Evalúa la conservación de diagnósticos de un texto frente al gold. */
function preservation(
  f: Fixture,
  text: string,
  snapshot: ReturnType<typeof digestText> | null,
  omittedDeclared: boolean,
) {
  const recognized = new Map<string, number>();
  if (snapshot)
    for (const g of snapshot.groups) {
      if (g.code === 'vitest/fail' || g.code === 'cargo-test/fail') continue;
      recognized.set(g.code, (recognized.get(g.code) ?? 0) + g.count);
    }
  let inSummary = 0;
  let referenced = 0;
  let lost = 0;
  const lostKeys: string[] = [];
  for (const g of f.gold) {
    if (text.includes(g.key)) {
      inSummary++;
      recognized.set(g.code, (recognized.get(g.code) ?? 0) - 1);
      continue;
    }
    const byName =
      snapshot?.groups.some(
        (x) => (x.code === 'vitest/fail' || x.code === 'cargo-test/fail') && x.message.includes(g.key),
      ) ?? false;
    const quota = recognized.get(g.code) ?? 0;
    if (omittedDeclared && (byName || quota > 0)) {
      referenced++;
      if (!byName) recognized.set(g.code, quota - 1);
    } else {
      lost++;
      if (lostKeys.length < 5) lostKeys.push(`${g.code} ${g.key}`);
    }
  }
  let falsePositives = 0;
  if (snapshot) {
    const goldByCode = new Map<string, number>();
    for (const g of f.gold) goldByCode.set(g.code, (goldByCode.get(g.code) ?? 0) + 1);
    const goldNames = f.gold.map((g) => g.key);
    for (const g of snapshot.groups) {
      if (g.kind === 'warning') continue;
      if (g.code === 'vitest/fail' || g.code === 'cargo-test/fail') {
        if (!goldNames.some((k) => g.message.includes(k))) falsePositives += g.count;
        continue;
      }
      const extra = g.count - (goldByCode.get(g.code) ?? 0);
      if (extra > 0) falsePositives += extra;
      goldByCode.set(g.code, Math.max(0, (goldByCode.get(g.code) ?? 0) - g.count));
    }
  }
  return {
    gold: f.gold.length,
    in_summary: inSummary,
    referenced,
    lost,
    lost_keys: lostKeys,
    false_positives: falsePositives,
  };
}

const fixtures: Fixture[] = readdirSync(corpus)
  .filter((n) => n.endsWith('.json'))
  .sort()
  .map((n) => JSON.parse(readFileSync(join(corpus, n), 'utf8')) as Fixture);

const rows = fixtures.map((f) => {
  const raw = readFileSync(join(corpus, `${f.name}.log`), 'utf8');
  const runs: number[] = [];
  let cpu = 0;
  let snapshot = digestText(raw);
  let compact = render(f, snapshot, 'compact');
  for (let i = 0; i < 7; i++) {
    const c0 = process.cpuUsage();
    const t0 = performance.now();
    snapshot = digestText(raw);
    compact = render(f, snapshot, 'compact');
    runs.push(performance.now() - t0);
    const c = process.cpuUsage(c0);
    cpu += c.user + c.system;
  }
  const standard = render(f, snapshot, 'standard');
  const tail = raw.split('\n').slice(-51).join('\n');
  const shrunk = shrinkPayload(raw, { format: 'log' }).text;
  const status = statusOf(f);
  const header = compact.text.split('\n')[1] ?? '';
  const exitOk =
    (f.signal ? header.startsWith(`signal=${f.signal}`) : header.startsWith(`exit=${f.exit_code} `)) &&
    (status === 'pass' ? header.includes(' pass ') : !header.includes(' pass '));
  const tokens = {
    raw: estimateTokens(raw),
    tail50: estimateTokens(tail),
    shrink: estimateTokens(shrunk),
    compact: compact.tokens,
    standard: standard.tokens,
  };
  return {
    name: f.name,
    tool: f.tool,
    case: f.case,
    status,
    bytes: {
      raw: Buffer.byteLength(raw),
      compact: Buffer.byteLength(compact.text),
      standard: Buffer.byteLength(standard.text),
    },
    tokens,
    reduction_pct: { compact: pct(tokens.raw, tokens.compact), standard: pct(tokens.raw, tokens.standard) },
    budget: render(f, snapshot, 'compact').over_budget ? 'excedido' : 'ok',
    latency_ms_median: Math.round(median(runs) * 100) / 100,
    cpu_us_mean: Math.round(cpu / 7),
    exit_code_integrity: exitOk,
    diagnostics: {
      compact: preservation(f, compact.text, snapshot, compact.omitted.diagnostics + compact.omitted.locations > 0),
      standard: preservation(f, standard.text, snapshot, standard.omitted.diagnostics + standard.omitted.locations > 0),
      tail50: preservation(f, tail, null, false),
      shrink: preservation(f, shrunk, null, false),
      raw: preservation(f, raw, null, false),
    },
  };
});

// RAM: RSS máxima en un proceso limpio, sin trabajo y con un log sintético grande en streaming.
const node = process.execPath;
const script = fileURLToPath(import.meta.url);
const rss = (file: string) => Number(spawnSync(node, [script, '--rss', file], { encoding: 'utf8' }).stdout.trim());
// Private directory (0o700 via mkdtemp) so the synthetic log cannot be pre-created or read by other users.
const bigDir = mkdtempSync(join(tmpdir(), 'foker-bench-exec-'));
const bigFile = join(bigDir, 'big.log');
{
  // 50 MiB sintéticos: 600 000 líneas de progreso y diagnósticos repetidos (no se versiona).
  const chunk: string[] = [];
  for (let i = 0; i < 600_000; i++)
    chunk.push(
      i % 1000 === 0 ? `src/f${i % 7}.ts(${i},1): error TS2322: Type mismatch ${i}` : ` ✓ paso ${i} ${'x'.repeat(70)}`,
    );
  writeFileSync(bigFile, `${chunk.join('\n')}\n`, { mode: 0o600 });
}
const bigBytes = readFileSync(bigFile).length;
const t0 = performance.now();
const rssBase = rss('-');
const rssBig = rss(bigFile);
const bigMs = performance.now() - t0;
rmSync(bigDir, { recursive: true, force: true });
const largest = [...rows].sort((a, b) => b.bytes.raw - a.bytes.raw)[0];
const rssLargest = largest ? rss(join(corpus, `${largest.name}.log`)) : 0;

const sum = (pick: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + pick(r), 0);
const summary = {
  fixtures: rows.length,
  estimator: 'bytes-lf/3.2@1 (estimado)',
  tokens_total: {
    raw: sum((r) => r.tokens.raw),
    tail50: sum((r) => r.tokens.tail50),
    shrink: sum((r) => r.tokens.shrink),
    compact: sum((r) => r.tokens.compact),
    standard: sum((r) => r.tokens.standard),
  },
  gold_total: sum((r) => r.diagnostics.compact.gold),
  lost: {
    compact: sum((r) => r.diagnostics.compact.lost),
    standard: sum((r) => r.diagnostics.standard.lost),
    tail50: sum((r) => r.diagnostics.tail50.lost),
    shrink: sum((r) => r.diagnostics.shrink.lost),
  },
  false_positives_compact: sum((r) => r.diagnostics.compact.false_positives),
  exit_code_integrity: `${rows.filter((r) => r.exit_code_integrity).length}/${rows.length}`,
  over_budget: rows.filter((r) => r.budget === 'excedido').map((r) => r.name),
  latency_ms_median_max: Math.max(...rows.map((r) => r.latency_ms_median)),
  ram: {
    rss_base_kib: rssBase,
    rss_largest_fixture_kib: rssLargest,
    largest_fixture: largest?.name,
    synthetic_bytes: bigBytes,
    rss_synthetic_kib: rssBig,
    synthetic_wall_ms_incl_spawn: Math.round(bigMs),
  },
  machine: `${cpus()[0]?.model ?? 'cpu'} ×${cpus().length}, node ${process.version}`,
};
writeFileSync(join(repo, 'docs/benchmarks/exec.json'), `${JSON.stringify({ summary, rows }, null, 2)}\n`);
// Formato del repo para el JSON generado (sin excepciones en biome.json).
spawnSync(join(repo, 'node_modules/.bin/biome'), ['format', '--write', join(repo, 'docs/benchmarks/exec.json')]);

const md = [
  '# Benchmark de `foker exec` (determinista)',
  '',
  'Generado por `pnpm bench:exec` sobre `bench/exec-corpus/` (salidas reales congeladas; `pnpm bench:exec:corpus` las regenera).',
  'Tokens **estimados** con `bytes-lf/3.2@1`; no hay tokenizador local del modelo. Latencia y CPU dependen de la máquina',
  `(${summary.machine}). Criterios v1 en la cabecera de \`scripts/bench-exec.ts\`.`,
  '',
  '| Fixture | Caso | Estado | Tokens raw | tail50 | shrink | compact | standard | Red. compact | Gold | En resumen | Ref. | Perdidos | FP | Exit ok | ms |',
  '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:-:|---:|',
  ...rows.map(
    (r) =>
      `| ${r.name} | ${r.case} | ${r.status} | ${r.tokens.raw} | ${r.tokens.tail50} | ${r.tokens.shrink} | ${r.tokens.compact}${r.budget === 'excedido' ? '*' : ''} | ${r.tokens.standard} | ${r.reduction_pct.compact} % | ${r.diagnostics.compact.gold} | ${r.diagnostics.compact.in_summary} | ${r.diagnostics.compact.referenced} | ${r.diagnostics.compact.lost} | ${r.diagnostics.compact.false_positives} | ${r.exit_code_integrity ? '✔' : '✘'} | ${r.latency_ms_median} |`,
  ),
  '',
  `\\* excede el presupuesto objetivo (la cabecera, los críticos y la evidencia mínima de un fallo nunca se recortan).`,
  '',
  '## Totales',
  '',
  `- Tokens estimados: raw ${summary.tokens_total.raw}, tail50 ${summary.tokens_total.tail50}, shrink ${summary.tokens_total.shrink}, compact ${summary.tokens_total.compact}, standard ${summary.tokens_total.standard}.`,
  `- Diagnósticos del gold: ${summary.gold_total}. Perdidos: compact ${summary.lost.compact}, standard ${summary.lost.standard}, tail50 ${summary.lost.tail50}, shrink ${summary.lost.shrink}.`,
  `- Falsos positivos (compact): ${summary.false_positives_compact}. Integridad del exit code: ${summary.exit_code_integrity}.`,
  `- Latencia añadida máxima (mediana por fixture): ${summary.latency_ms_median_max} ms.`,
  `- RAM (RSS máxima, proceso limpio): base ${summary.ram.rss_base_kib} KiB; fixture mayor (${summary.ram.largest_fixture}) ${summary.ram.rss_largest_fixture_kib} KiB; log sintético de ${Math.round(summary.ram.synthetic_bytes / 1048576)} MiB en streaming ${summary.ram.rss_synthetic_kib} KiB.`,
  '',
  ...rows
    .filter((r) => r.diagnostics.compact.lost > 0)
    .map((r) => `- Perdidos en ${r.name}: ${r.diagnostics.compact.lost_keys.join('; ')}`),
  '',
].join('\n');
writeFileSync(join(repo, 'docs/benchmarks/exec.md'), `${md.trimEnd()}\n`);
console.log(md.split('\n').slice(-14).join('\n'));
