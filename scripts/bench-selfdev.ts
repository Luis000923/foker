#!/usr/bin/env node
/**
 * Línea base FSDE: ¿cuánto contexto necesita un agente para desarrollar Foker con Foker? (ADR-047)
 *
 *   pnpm bench:selfdev -- [--commits 40] [--max-files 6] [--out docs/benchmarks/selfdev.md] [--json …]
 *
 * Dos partes, ambas deterministas y sin LLM:
 *
 * 1. Inventario estático del árbol HEAD: tokens por categoría y contenido duplicado (mismo blob git).
 * 2. Oráculo derivado del historial: cada commit no-merge reciente que toca ≤ `--max-files` archivos de
 *    código es una tarea. Consulta = asunto del commit; oro = archivos de código que cambió. Sobre el
 *    árbol del commit padre se construye el mapa y un Context Pack con el presupuesto por defecto, y se
 *    mide recall (oro presente en el pack), tokens del pack y tokens de leer completos esos archivos.
 *
 * Opciones que no cambian lo medido (consulta, oro, presupuesto ni árboles):
 *
 * - `--jobs N`: árboles en paralelo; el orden de las tareas en la salida no cambia.
 * - `--hash-parity even|odd`: solo las tareas cuyo hash empieza por un dígito hexadecimal par o impar
 *   (partición desarrollo/reservado). El filtro actúa antes de leer el commit.
 * - `--cache DIR`: conserva los árboles padre entre ejecuciones; `--reuse-map` además no los reindexa
 *   (válido solo si no cambió `foker-map`).
 *
 * - `--repo DIR`: mide otro repositorio en lugar de este; `--code 'php|py|html'` dice qué extensiones son oro.
 *
 * Las métricas adicionales del JSON (recall L1+, precisión, F1, latencia) no entran en la tabla
 * Markdown. La latencia es la del proceso CLI completo y con `--jobs` > 1 incluye contención.
 *
 * Tokens: estimador `bytes-lf/3.2@1` de Foker (ceil(bytes UTF-8 tras CRLF→LF × 5/16)). Son
 * estimaciones, no tokens medidos por el tokenizador de ningún anfitrión.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { extractCommit } from './lib/extract-commit.mjs';

const self = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== '--'),
  options: {
    bin: { type: 'string', default: join(self, 'packages/cli/dist/bin.js') },
    ref: { type: 'string', default: 'HEAD' },
    commits: { type: 'string', default: '40' },
    'max-files': { type: 'string', default: '6' },
    out: { type: 'string' },
    json: { type: 'string' },
    keep: { type: 'boolean', default: false },
    jobs: { type: 'string', default: '1' },
    'hash-parity': { type: 'string' },
    cache: { type: 'string' },
    'reuse-map': { type: 'boolean', default: false },
    repo: { type: 'string' },
    code: { type: 'string', default: 'ts|tsx|mts|cts|js|mjs|cjs|rs' },
  },
});
const repo = args.repo ? resolve(args.repo) : self;
const parity = args['hash-parity'];
if (parity !== undefined && parity !== 'even' && parity !== 'odd') throw new Error('--hash-parity: even | odd');

const CODE = new RegExp(`\\.(${args.code})$`);
/** Binario (NUL en los primeros 8 KiB, criterio de git): no cuenta tokens. */
const binary = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0);
const est = (buf: Buffer): number =>
  binary(buf) ? 0 : Math.ceil((Buffer.byteLength(buf.toString('utf8').replace(/\r\n/g, '\n')) * 5) / 16);
const git = (a: string[], cwd = repo): string => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
const gitBuf = (a: string[]): Buffer => execFileSync('git', a, { cwd: repo, maxBuffer: 1 << 28 });
const lang = (p: string): 'rust' | 'ts' => (p.endsWith('.rs') ? 'rust' : 'ts');

function category(p: string): string {
  if (p.startsWith('docs/adr/')) return 'adr (docs)';
  if (p.startsWith('spec/adr/')) return 'adr (spec)';
  if (p.startsWith('spec/')) return 'spec';
  if (p.startsWith('docs/') || /^[A-Z]+\.md$/.test(p)) return 'docs';
  if (/(^|\/)(tests?|__tests__)\//.test(p) || /\.test\.[mc]?ts$/.test(p)) return 'tests';
  if (p.startsWith('crates/') && p.endsWith('.rs')) return 'rust src';
  if (p.startsWith('packages/') && /\/src\//.test(p) && CODE.test(p)) return 'ts src';
  if (p.startsWith('skills/') || p.startsWith('roles/')) return 'skills/roles';
  if (p.startsWith('templates/') || p.startsWith('examples/')) return 'templates/examples';
  if (p.endsWith('.lock') || p.endsWith('-lock.yaml')) return 'lockfiles';
  if (/\/generated\/|binding\.c?js$|binding\.d\.cts$/.test(p)) return 'generado';
  if (p.endsWith('.schema.json') || p.startsWith('packages/schemas/schemas/')) return 'esquemas JSON';
  if (/\.(png|jpe?g|gif|ico|webp|pdf)$/.test(p)) return 'binarios';
  return 'otros';
}

// 1. Inventario estático ----------------------------------------------------------------------
const rev = git(['rev-parse', '--short', args.ref]).trim();
const entries = git(['ls-tree', '-r', '--long', args.ref])
  .trim()
  .split('\n')
  .map((l) => {
    const [meta, path] = l.split('\t') as [string, string];
    const [, , blob] = meta.split(/\s+/) as [string, string, string];
    return { path, blob };
  });
const blobTokens = new Map<string, number>();
for (const e of entries) if (!blobTokens.has(e.blob)) blobTokens.set(e.blob, est(gitBuf(['cat-file', 'blob', e.blob])));
const byCat = new Map<string, { files: number; tokens: number }>();
for (const e of entries) {
  const c = byCat.get(category(e.path)) ?? { files: 0, tokens: 0 };
  c.files++;
  c.tokens += blobTokens.get(e.blob) ?? 0;
  byCat.set(category(e.path), c);
}
const seen = new Map<string, string>();
const duplicates: { path: string; same_as: string; tokens: number }[] = [];
for (const e of entries) {
  const first = seen.get(e.blob);
  if (first === undefined) seen.set(e.blob, e.path);
  else if ((blobTokens.get(e.blob) ?? 0) > 0)
    duplicates.push({ path: e.path, same_as: first, tokens: blobTokens.get(e.blob) ?? 0 });
}
const paths = new Set(entries.map((e) => e.path));
const instructions = ['AGENTS.md', 'CLAUDE.md', '.mcp.json', 'foker.config.yaml', '.codex/config.toml'].map((p) => ({
  path: p,
  present: paths.has(p),
}));

// 2. Oráculo del historial --------------------------------------------------------------------
const work = mkdtempSync(join(tmpdir(), 'foker-selfdev-'));
// El CLI medido no debe leer la configuración del usuario que ejecuta el benchmark.
const env = {
  ...process.env,
  HOME: join(work, 'home'),
  XDG_CONFIG_HOME: join(work, 'xdg'),
  XDG_DATA_HOME: join(work, 'data'),
  XDG_STATE_HOME: join(work, 'state'),
  XDG_CACHE_HOME: join(work, 'cache'),
  CI: '1',
  NO_COLOR: '1',
};
mkdirSync(env.HOME);
const maxFiles = Number(args['max-files']);
const log = git(['log', '--no-merges', `-${Number(args.commits)}`, '--format=%h%x09%s', args.ref])
  .trim()
  .split('\n')
  .filter((l) => parity === undefined || Number.parseInt(l.charAt(0), 16) % 2 === (parity === 'even' ? 0 : 1));

type Case = {
  commit: string;
  query: string;
  gold: string[];
  gold_rust: number;
  gold_ts: number;
  gold_new: number;
  hit: string[];
  recall: number | null;
  recall_ts: number | null;
  recall_rust: number | null;
  pack_tokens: number;
  pack_files: number;
  gold_full_tokens: number;
  pack_files_full_tokens: number;
  recall_l1: number | null;
  precision: number | null;
  f1: number | null;
  latency_ms: number | null;
  error?: string;
};
const cli = (a: string[], cwd: string): Promise<{ status: number; stdout: string }> =>
  new Promise((done) => {
    execFile(process.execPath, [args.bin, ...a], { cwd, env, encoding: 'utf8', maxBuffer: 1 << 26 }, (e, stdout) =>
      done({ status: e === null ? 0 : typeof e.code === 'number' ? e.code : 1, stdout }),
    );
  });
const run = async (line: string): Promise<Case | null> => {
  const [commit, query] = line.split('\t') as [string, string];
  const changed = git(['diff-tree', '--no-commit-id', '--name-only', '-r', commit])
    .trim()
    .split('\n')
    .filter((p) => CODE.test(p));
  if (changed.length === 0 || changed.length > maxFiles) return null;
  const parent = `${commit}^`;
  const tree = args.cache ? join(resolve(args.cache), commit) : join(work, commit);
  const cached = args.cache !== undefined && existsSync(tree);
  if (!cached) {
    // Con caché, el árbol solo aparece con su nombre final cuando está completo.
    const staging = args.cache ? `${tree}.tmp` : tree;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    extractCommit(repo, parent, staging);
    git(['init', '-q'], staging);
    git(['add', '-A'], staging);
    git(['-c', 'user.email=bench@foker.invalid', '-c', 'user.name=bench', 'commit', '-qm', 'parent'], staging);
    if (staging !== tree) renameSync(staging, tree);
  }
  const existing = changed.filter(
    (p) => spawnSync('git', ['cat-file', '-e', `${parent}:${p}`], { cwd: repo }).status === 0,
  );
  const full = (ps: string[]) => ps.reduce((s, p) => s + est(gitBuf(['show', `${parent}:${p}`])), 0);
  const c: Case = {
    commit,
    query,
    gold: changed,
    gold_rust: existing.filter((p) => lang(p) === 'rust').length,
    gold_ts: existing.filter((p) => lang(p) === 'ts').length,
    gold_new: changed.length - existing.length,
    hit: [],
    recall: null,
    recall_ts: null,
    recall_rust: null,
    pack_tokens: 0,
    pack_files: 0,
    gold_full_tokens: full(existing),
    pack_files_full_tokens: 0,
    recall_l1: null,
    precision: null,
    f1: null,
    latency_ms: null,
  };
  const reuse = cached && args['reuse-map'] && existsSync(join(tree, '.foker/project-map.json'));
  if (args.cache && !reuse) rmSync(join(tree, '.foker'), { recursive: true, force: true });
  const map = reuse ? { status: 0 } : await cli(['map', '--json'], tree);
  const start = performance.now();
  const ctx = await cli(['context', query, '--json'], tree);
  const elapsed = performance.now() - start;
  if (map.status !== 0 || ctx.status !== 0) {
    c.error = `map=${map.status} context=${ctx.status}`;
  } else {
    const pack = JSON.parse(ctx.stdout).data as { budget: { used: number }; files: { id: string; level: string }[] };
    const ids = new Set(pack.files.map((f) => f.id));
    c.hit = existing.filter((p) => ids.has(p));
    const r = (ps: string[]) => (ps.length ? ps.filter((p) => ids.has(p)).length / ps.length : null);
    c.recall = r(existing);
    c.recall_ts = r(existing.filter((p) => lang(p) === 'ts'));
    c.recall_rust = r(existing.filter((p) => lang(p) === 'rust'));
    // L1+: el archivo aporta al menos firmas; una referencia L0 no cuenta.
    const deep = new Set(pack.files.filter((f) => f.level !== 'L0').map((f) => f.id));
    c.recall_l1 = existing.length ? existing.filter((p) => deep.has(p)).length / existing.length : null;
    if (existing.length) {
      c.precision = ids.size ? c.hit.length / ids.size : 0;
      c.f1 = c.hit.length ? (2 * c.precision * (c.recall ?? 0)) / (c.precision + (c.recall ?? 0)) : 0;
    }
    c.latency_ms = Math.round(elapsed);
    c.pack_tokens = pack.budget.used;
    c.pack_files = ids.size;
    c.pack_files_full_tokens = full(
      [...ids].filter((p) => spawnSync('git', ['cat-file', '-e', `${parent}:${p}`], { cwd: repo }).status === 0),
    );
  }
  if (!args.keep && !args.cache) rmSync(tree, { recursive: true, force: true });
  return c;
};
const results: (Case | null)[] = new Array(log.length).fill(null);
let next = 0;
await Promise.all(
  Array.from({ length: Math.max(1, Number(args.jobs)) }, async () => {
    for (let i = next++; i < log.length; i = next++) results[i] = await run(log[i] as string);
  }),
);
const cases = results.filter((c): c is Case => c !== null);
if (!args.keep) rmSync(work, { recursive: true, force: true });

// Agregados -----------------------------------------------------------------------------------
const mean = (xs: (number | null)[]): number | null => {
  const v = xs.filter((x): x is number => x !== null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const ok = cases.filter((c) => !c.error);
const summary = {
  cases: cases.length,
  errors: cases.length - ok.length,
  recall_mean: mean(ok.map((c) => c.recall)),
  recall_ts_mean: mean(ok.map((c) => c.recall_ts)),
  recall_rust_mean: mean(ok.map((c) => c.recall_rust)),
  cases_with_rust_gold: ok.filter((c) => c.gold_rust > 0).length,
  pack_tokens_mean: mean(ok.map((c) => c.pack_tokens)),
  gold_full_tokens_mean: mean(ok.map((c) => c.gold_full_tokens)),
  pack_files_full_tokens_mean: mean(ok.map((c) => c.pack_files_full_tokens)),
  recall_l1_mean: mean(ok.map((c) => c.recall_l1)),
  precision_mean: mean(ok.map((c) => c.precision)),
  f1_mean: mean(ok.map((c) => c.f1)),
  pack_files_mean: mean(ok.map((c) => c.pack_files)),
  latency_ms_p50: ok.map((c) => c.latency_ms ?? 0).sort((a, b) => a - b)[Math.floor(ok.length / 2)] ?? null,
};
const result = {
  schema: 'foker.bench.selfdev/v1',
  rev,
  estimator: 'bytes-lf/3.2@1',
  params: { commits: Number(args.commits), max_files: maxFiles, ...(parity ? { hash_parity: parity } : {}) },
  inventory: {
    files: entries.length,
    tokens: [...blobTokens.values()].reduce((a, b) => a + b, 0),
    by_category: Object.fromEntries([...byCat].sort((a, b) => b[1].tokens - a[1].tokens)),
    duplicate_files: duplicates.length,
    duplicate_tokens: duplicates.reduce((s, d) => s + d.tokens, 0),
    duplicates,
    instructions,
  },
  summary,
  cases,
};

const f2 = (x: number | null) => (x === null ? '—' : x.toFixed(2));
const n0 = (x: number | null) => (x === null ? '—' : Math.round(x).toLocaleString('es-ES'));
const md = [
  `# Línea base FSDE sobre \`${rev}\``,
  '',
  'Generado por `scripts/bench-selfdev.ts`; no editar a mano. Tokens estimados con `bytes-lf/3.2@1`,',
  'no medidos por el tokenizador de un anfitrión. Lectura e hipótesis: [ADR-047](../adr/ADR-047-foker-self-development-engine.md).',
  '',
  '## Inventario del árbol',
  '',
  `${entries.length} archivos, ${n0(result.inventory.tokens)} tokens estimados. Duplicados exactos: ${duplicates.length} archivos, ${n0(result.inventory.duplicate_tokens)} tokens.`,
  '',
  '| Categoría | Archivos | Tokens |',
  '|---|---:|---:|',
  ...Object.entries(result.inventory.by_category).map(([k, v]) => `| ${k} | ${v.files} | ${n0(v.tokens)} |`),
  '',
  'Instrucciones de agente versionadas: ' +
    instructions.map((i) => `\`${i.path}\` ${i.present ? 'sí' : 'no'}`).join(', ') +
    '.',
  '',
  `## Oráculo del historial (${ok.length} tareas, ≤ ${maxFiles} archivos de código por commit)`,
  '',
  '| Métrica | Valor |',
  '|---|---:|',
  `| recall medio del pack | ${f2(summary.recall_mean)} |`,
  `| recall medio, oro TypeScript/JS | ${f2(summary.recall_ts_mean)} |`,
  `| recall medio, oro Rust (${summary.cases_with_rust_gold} tareas) | ${f2(summary.recall_rust_mean)} |`,
  `| tokens medios del pack | ${n0(summary.pack_tokens_mean)} |`,
  `| tokens medios de leer completos los archivos del oro | ${n0(summary.gold_full_tokens_mean)} |`,
  `| tokens medios de leer completos los archivos del pack | ${n0(summary.pack_files_full_tokens_mean)} |`,
  ...(summary.errors ? [`| tareas con error | ${summary.errors} |`] : []),
  '',
  '| Commit | Consulta | Oro (ts/rs/nuevo) | Recall | Pack | Oro completo |',
  '|---|---|---|---:|---:|---:|',
  ...cases.map(
    (c) =>
      `| \`${c.commit}\` | ${c.query.replaceAll('\\', '\\\\').replaceAll('|', '\\|')} | ${c.gold_ts}/${c.gold_rust}/${c.gold_new} | ${c.error ?? f2(c.recall)} | ${n0(c.pack_tokens)} | ${n0(c.gold_full_tokens)} |`,
  ),
  '',
].join('\n');

if (args.json) writeFileSync(resolve(args.json), `${JSON.stringify(result, null, 2)}\n`);
if (args.out) writeFileSync(resolve(args.out), md);
if (!args.out && !args.json) process.stdout.write(md);
else process.stdout.write(`${JSON.stringify(summary)}\n`);
