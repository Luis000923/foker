#!/usr/bin/env node
/**
 * FSDE 2.6 · 6A: causas de las omisiones del oráculo v1 de `bench:selfdev` (P1-07).
 *
 *   node scripts/bench-selfdev-causes.ts [--ref 6efda28] [--commits 200] [--json out.json] [--out out.md]
 *
 * Reproduce exactamente la selección de tareas de `scripts/bench-selfdev.ts` (no la modifica: v1
 * sigue siendo el histórico) y, sobre el árbol padre de cada tarea, pide el Context Pack con el
 * presupuesto por defecto y con 1k–16k. Cada archivo de oro existente que falta con el presupuesto
 * por defecto se clasifica, en este orden, de forma determinista:
 *
 * - `lenguaje_no_indexado`: Rust u otro lenguaje fuera del descubrimiento del mapa.
 * - `fuera_del_mapa`: lenguaje admitido pero el archivo no está en `project-map.json`.
 * - `presupuesto`: aparece en el pack con un presupuesto mayor (se guarda el mínimo).
 * - `corte_ranking`: con 16k sigue fuera, pero figura en `excluded` (BUDGET/RANK_CUTOFF…).
 * - `sin_señal`: ni con 16k aparece entre los excluidos listados.
 *
 * Señal de la consulta: hay intersección entre los términos del asunto (camelCase/snake_case
 * partidos, minúsculas, ≥ 3 letras, sin palabras vacías) y los de la ruta o los nombres de
 * símbolo del archivo. Sin intersección, ninguna estrategia léxica o estructural sin historial
 * puede llegar al archivo desde ese asunto: es una limitación del oráculo o de la consulta.
 *
 * `--hash-parity even|odd` limita las tareas a los hashes que empiezan por un dígito par o impar; el
 * filtro actúa antes de leer el commit.
 *
 * Tokens estimados (`bytes-lf/3.2@1`). Sin LLM.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { extractCommit } from './lib/extract-commit.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== '--'),
  options: {
    bin: { type: 'string', default: join(repo, 'packages/cli/dist/bin.js') },
    ref: { type: 'string', default: '6efda28' },
    commits: { type: 'string', default: '200' },
    'max-files': { type: 'string', default: '6' },
    out: { type: 'string' },
    json: { type: 'string' },
    'hash-parity': { type: 'string' },
  },
});
const parity = args['hash-parity'];
if (parity !== undefined && parity !== 'even' && parity !== 'odd') throw new Error('--hash-parity: even | odd');

const BUDGETS = [1000, 2000, 4000, 8000, 16000] as const;
// Mismo filtro que bench-selfdev.ts (v1). JSX queda fuera también aquí para comparar igual.
const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs|rs)$/;
const git = (a: string[], cwd = repo): string => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
const lang = (p: string): 'rust' | 'ts' => (p.endsWith('.rs') ? 'rust' : 'ts');
const STOP = new Set(
  'the and for with from into los las del con por para una uno que sin sus fix feat docs test tests chore refactor add use update más mas como cuando'.split(
    ' ',
  ),
);
function terms(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split(/[^A-Za-z0-9áéíóúñÁÉÍÓÚÑ]+/)) {
    for (const part of raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/\s+/)) {
      const t = part.toLowerCase();
      if (t.length >= 3 && !STOP.has(t)) out.add(t);
    }
  }
  return out;
}
const KIND = /^(release|chore|style|ci|build|merge|wip|revert)\b|^v?\d+\.\d+/i;

type Pack = {
  budget: { used: number };
  files: { id: string; level: string }[];
  excluded: { id: string; reason: string }[];
};
type Miss = {
  file: string;
  cause: 'lenguaje_no_indexado' | 'fuera_del_mapa' | 'presupuesto' | 'corte_ranking' | 'sin_señal';
  min_budget?: number;
  reason?: string;
  query_signal: boolean;
  /** Clase del archivo según el mapa (`test`, `generated`, `source`…) o `no_indexado`. */
  class: string;
  /** Solo tests: el pack por defecto ya contiene un archivo que este test importa o usa. */
  tested_in_pack?: boolean;
};
type Row = {
  commit: string;
  query: string;
  housekeeping: boolean;
  existing: string[];
  recall_default: number | null;
  recall_ts_default: number | null;
  by_budget: Record<
    number,
    { recall: number | null; recall_ts: number | null; recall_l1: number | null; precision: number; used: number }
  >;
  recall_l1_default: number | null;
  used_default: number | null;
  misses: Miss[];
  error?: string;
};

const work = mkdtempSync(join(tmpdir(), 'foker-causes-'));
// El CLI medido no debe leer la configuración del usuario que ejecuta el diagnóstico.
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
const rows: Row[] = [];
const log = git(['log', '--no-merges', `-${Number(args.commits)}`, '--format=%h%x09%s', args.ref])
  .trim()
  .split('\n')
  .filter((l) => parity === undefined || Number.parseInt(l.charAt(0), 16) % 2 === (parity === 'even' ? 0 : 1));
const context = (tree: string, query: string, budget?: number): Pack | null => {
  const extra = budget === undefined ? [] : ['--budget', String(budget)];
  const r = spawnSync(process.execPath, [args.bin, 'context', query, '--json', ...extra], {
    cwd: tree,
    env,
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  return r.status === 0 ? (JSON.parse(r.stdout).data as Pack) : null;
};
for (const line of log) {
  const [commit, query] = line.split('\t') as [string, string];
  const changed = git(['diff-tree', '--no-commit-id', '--name-only', '-r', commit])
    .trim()
    .split('\n')
    .filter((p) => CODE.test(p));
  if (changed.length === 0 || changed.length > Number(args['max-files'])) continue;
  const parent = `${commit}^`;
  const existing = changed.filter(
    (p) => spawnSync('git', ['cat-file', '-e', `${parent}:${p}`], { cwd: repo }).status === 0,
  );
  const row: Row = {
    commit,
    query,
    housekeeping: KIND.test(query),
    existing,
    recall_default: null,
    recall_ts_default: null,
    recall_l1_default: null,
    used_default: null,
    by_budget: {},
    misses: [],
  };
  rows.push(row);
  if (existing.length === 0) continue;
  const tree = join(work, commit);
  mkdirSync(tree);
  extractCommit(repo, parent, tree);
  git(['init', '-q'], tree);
  git(['add', '-A'], tree);
  git(['-c', 'user.email=bench@foker.invalid', '-c', 'user.name=bench', 'commit', '-qm', 'parent'], tree);
  const map = spawnSync(process.execPath, [args.bin, 'map', '--json'], { cwd: tree, env, encoding: 'utf8' });
  const base = map.status === 0 ? context(tree, query) : null;
  if (!base) {
    row.error = `map=${map.status}`;
    rmSync(tree, { recursive: true, force: true });
    continue;
  }
  const projectMap = JSON.parse(readFileSync(join(tree, '.foker/project-map.json'), 'utf8')) as {
    files: { id: string; kind: string }[];
    symbols: { id: string; name: string }[];
    edges: { from: string; to: string; kind: string }[];
  };
  const inMap = new Set(projectMap.files.map((f) => f.id));
  const kindOf = new Map(projectMap.files.map((f) => [f.id, f.kind]));
  const uses = new Map<string, Set<string>>();
  for (const e of projectMap.edges) {
    if (!['imports', 'imports_type', 'reexports', 'uses_symbol'].includes(e.kind)) continue;
    const from = e.from.split('#')[0] ?? e.from;
    uses.set(from, (uses.get(from) ?? new Set()).add(e.to.split('#')[0] ?? e.to));
  }
  const names = new Map<string, string[]>();
  for (const s of projectMap.symbols) {
    const file = s.id.slice(0, s.id.indexOf('#'));
    names.set(file, [...(names.get(file) ?? []), s.name]);
  }
  const recall = (ids: Set<string>, ps: string[]) =>
    ps.length ? ps.filter((p) => ids.has(p)).length / ps.length : null;
  const ts = existing.filter((p) => lang(p) === 'ts');
  const baseIds = new Set(base.files.map((f) => f.id));
  row.recall_default = recall(baseIds, existing);
  row.recall_ts_default = recall(baseIds, ts);
  // L1+: el archivo aporta al menos firmas; una referencia L0 (ruta y contorno) no cuenta.
  const deep = (p: Pack) => new Set(p.files.filter((f) => f.level !== 'L0').map((f) => f.id));
  row.recall_l1_default = recall(deep(base), existing);
  row.used_default = base.budget.used;
  const packs = new Map<number, Pack | null>();
  for (const b of BUDGETS) {
    const p = context(tree, query, b);
    packs.set(b, p);
    if (!p) continue;
    const ids = new Set(p.files.map((f) => f.id));
    row.by_budget[b] = {
      recall: recall(ids, existing),
      recall_ts: recall(ids, ts),
      recall_l1: recall(deep(p), existing),
      precision: ids.size ? existing.filter((g) => ids.has(g)).length / ids.size : 0,
      used: p.budget.used,
    };
  }
  const q = terms(query);
  for (const g of existing.filter((p) => !baseIds.has(p))) {
    const fileTerms = terms(`${g} ${(names.get(g) ?? []).join(' ')}`);
    const signal = [...q].some((t) => fileTerms.has(t));
    const cls = kindOf.get(g) ?? 'no_indexado';
    const extra = cls === 'test' ? { tested_in_pack: [...(uses.get(g) ?? [])].some((t) => baseIds.has(t)) } : {};
    let miss: Miss;
    if (!inMap.has(g)) {
      miss = {
        file: g,
        // Desde 6.1A el mapa indexa Rust: solo es «no indexado» si el mapa no tiene ningún .rs.
        cause:
          lang(g) === 'rust' && ![...inMap].some((id) => id.endsWith('.rs'))
            ? 'lenguaje_no_indexado'
            : 'fuera_del_mapa',
        query_signal: signal,
        class: cls,
      };
    } else {
      const min = BUDGETS.find((b) => packs.get(b)?.files.some((f) => f.id === g));
      const excluded = packs.get(16000)?.excluded.find((e) => e.id === g);
      miss =
        min !== undefined
          ? { file: g, cause: 'presupuesto', min_budget: min, query_signal: signal, class: cls, ...extra }
          : excluded
            ? { file: g, cause: 'corte_ranking', reason: excluded.reason, query_signal: signal, class: cls, ...extra }
            : { file: g, cause: 'sin_señal', query_signal: signal, class: cls, ...extra };
    }
    row.misses.push(miss);
  }
  rmSync(tree, { recursive: true, force: true });
}
rmSync(work, { recursive: true, force: true });

// Agregados -----------------------------------------------------------------------------------
const mean = (xs: (number | null | undefined)[]): number | null => {
  const v = xs.filter((x): x is number => typeof x === 'number');
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const ok = rows.filter((r) => !r.error && r.existing.length > 0);
const misses = ok.flatMap((r) => r.misses);
const count = <T extends string>(xs: T[]) => {
  const m: Record<string, number> = {};
  for (const x of xs) m[x] = (m[x] ?? 0) + 1;
  return m;
};
const goldExisting = ok.reduce((s, r) => s + r.existing.length, 0);
const summary = {
  ref: git(['rev-parse', '--short', args.ref]).trim(),
  tasks: rows.length,
  tasks_scored: ok.length,
  tasks_housekeeping: ok.filter((r) => r.housekeeping).length,
  gold_existing: goldExisting,
  gold_ts: ok.reduce((s, r) => s + r.existing.filter((p) => lang(p) === 'ts').length, 0),
  recall_default: mean(ok.map((r) => r.recall_default)),
  recall_ts_default: mean(ok.map((r) => r.recall_ts_default)),
  recall_l1_default: mean(ok.map((r) => r.recall_l1_default)),
  used_default: mean(ok.map((r) => r.used_default)),
  misses: misses.length,
  causes: count(misses.map((m) => m.cause)),
  causes_without_query_signal: count(misses.filter((m) => !m.query_signal).map((m) => m.cause)),
  classes: count(misses.map((m) => m.class)),
  tests_with_tested_file_in_pack: misses.filter((m) => m.tested_in_pack).length,
  curve: BUDGETS.map((b) => ({
    budget: b,
    recall: mean(ok.map((r) => r.by_budget[b]?.recall)),
    recall_ts: mean(ok.map((r) => r.by_budget[b]?.recall_ts)),
    recall_l1: mean(ok.map((r) => r.by_budget[b]?.recall_l1)),
    precision: mean(ok.map((r) => r.by_budget[b]?.precision)),
    used: mean(ok.map((r) => r.by_budget[b]?.used)),
  })),
};
if (args.json) writeFileSync(args.json, `${JSON.stringify({ summary, rows }, null, 2)}\n`);
const f = (x: number | null) => (x === null ? '—' : x.toFixed(3));
const md = [
  `# Causas de omisión en el oráculo v1 (${summary.ref}, ${summary.tasks_scored} tareas puntuables)`,
  '',
  'Generado por `scripts/bench-selfdev-causes.ts`; no editar a mano. Tokens estimados (`bytes-lf/3.2@1`).',
  '',
  `Recall con el presupuesto por defecto: global ${f(summary.recall_default)}, TS/JS ${f(summary.recall_ts_default)}, solo L1+ ${f(summary.recall_l1_default)}; tokens usados ${summary.used_default?.toFixed(0) ?? '—'}. Oro existente: ${summary.gold_existing} archivos (${summary.gold_ts} TS/JS); omitidos: ${summary.misses}.`,
  '',
  '| Causa | Omisiones | Sin señal en la consulta |',
  '|---|---:|---:|',
  ...Object.entries(summary.causes).map(([k, v]) => `| ${k} | ${v} | ${summary.causes_without_query_signal[k] ?? 0} |`),
  '',
  `Clase de los omitidos: ${Object.entries(summary.classes)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ')}. Tests omitidos cuyo archivo probado ya estaba en el pack: ${summary.tests_with_tested_file_in_pack}.`,
  '',
  '| Presupuesto | Recall | Recall TS/JS | Recall L1+ | Precisión de archivos (oro/pack) | Tokens usados |',
  '|---:|---:|---:|---:|---:|---:|',
  ...summary.curve.map(
    (c) =>
      `| ${c.budget} | ${f(c.recall)} | ${f(c.recall_ts)} | ${f(c.recall_l1)} | ${f(c.precision)} | ${c.used?.toFixed(0) ?? '—'} |`,
  ),
  '',
].join('\n');
if (args.out) writeFileSync(args.out, md);
process.stdout.write(md);
