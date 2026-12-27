#!/usr/bin/env node
/**
 * Deterministic benchmark of Foker Compact (ADR-077). It runs no model and no tool.
 *
 *   node scripts/bench-compact.ts                     frozen corpus and adverse cases; writes docs/benchmarks/compact.*
 *   node scripts/bench-compact.ts --caveman PATH      the same with a Caveman engine; prints only
 *   node scripts/bench-compact.ts --file LOG          one text of your own; prints only
 *
 * Tokens are ESTIMATES (`bytes-lf/3.2@1`): not observed tokens and not money. The run fails if a diagnostic of the gold
 * is lost, or if something that must not be touched changes.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBuilt } from './lib/built.mjs';

const engine = await loadBuilt<typeof import('../packages/engine/src/index.js')>('engine');
const { compactText, runCaveman } = engine;
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const corpus = join(repo, 'bench/exec-corpus');
const MODES = ['balanced', 'aggressive', 'adaptive'] as const;
const option = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const caveman = option('--caveman');
const external = caveman
  ? {
      name: 'caveman',
      run: (text: string) => runCaveman({ path: resolve(caveman), sha256: '', version: '', approved_at: '' }, text),
    }
  : undefined;

interface Case {
  name: string;
  text: string;
  /** Texts that every answer has to hold. */
  gold: string[];
  /** The answer has to be the same text. */
  untouched?: boolean;
}
const many = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
const passed = (n: number) => many(n, (i) => ` ✓ src/m${i}.test.ts (3 tests) ${i + 1}ms`);

function frozen(): Case[] {
  return readdirSync(corpus)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      const { name, gold } = JSON.parse(readFileSync(join(corpus, f), 'utf8')) as {
        name: string;
        gold: { key: string }[];
      };
      return { name, text: readFileSync(join(corpus, `${name}.log`), 'utf8'), gold: gold.map((g) => g.key) };
    });
}
/** Made for this benchmark: shapes that the corpus lacks, and those where shortening would do harm. */
const made: Case[] = [
  {
    name: 'npm-install-conflict',
    text: `${many(150, (i) => `npm http fetch GET 200 https://registry.npmjs.org/p${i} ${i}ms`)}\nnpm warn deprecated a@1.0.0: old\nnpm error code ERESOLVE\nnpm error Could not resolve dependency: peer b@"^2" from c@3.0.0`,
    gold: ['deprecated a@1.0.0', 'ERESOLVE', 'peer b@"^2" from c@3.0.0'],
  },
  {
    name: 'actions-late-failure',
    text: `${passed(300)}\n##[error]src/a.ts:3:4 broken\n##[error]Process completed with exit code 1.`
      .split('\n')
      .map(
        (l, i) =>
          `build (macos)\tTest\t2026-12-27T10:${String((i / 60) | 0).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.0000000Z ${l}`,
      )
      .join('\n'),
    gold: ['build (macos)', 'src/a.ts:3:4 broken', 'exit code 1'],
  },
  {
    name: 'spanish-and-neutral-words',
    text: `${passed(120)}\nfallo de conexión con la base de datos\nadvertencia: disco casi lleno\nel total no coincide: 3 frente a 4\n${passed(120)}`,
    gold: ['fallo de conexión', 'disco casi lleno', '3 frente a 4'],
  },
  {
    name: 'errors-that-differ-in-a-number',
    text: `${passed(90)}\n${many(40, (i) => `src/a.ts(${i + 1},1): error TS2322: expected ${i} but got ${i + 1}.`)}`,
    gold: Array.from({ length: 40 }, (_, i) => `expected ${i} but got ${i + 1}.`),
  },
  {
    name: 'git-status',
    text: 'On branch main\nChanges not staged for commit:\n\tmodified:   a.ts\n',
    gold: [],
    untouched: true,
  },
  { name: 'git-diff', text: `diff --git a/a b/a\n@@ -1,2 +1,2 @@\n${passed(200)}\n`, gold: [], untouched: true },
  { name: 'git-log', text: many(120, (i) => `${(i + 1e6).toString(16)} feat: change ${i}`), gold: [], untouched: true },
  {
    name: 'source-file',
    text: readFileSync(join(repo, 'packages/engine/src/exec/digest.ts'), 'utf8'),
    gold: [],
    untouched: true,
  },
  { name: 'document', text: readFileSync(join(repo, 'docs/cli.md'), 'utf8'), gold: [], untouched: true },
];

const temporary = mkdtempSync(join(tmpdir(), 'foker-bench-compact-'));
let failures = 0;
const measure = async (c: Case, mode: (typeof MODES)[number]) => {
  const r = await compactText(temporary, c.text, { mode, env: {}, ...(external ? { external } : {}) });
  // tsc writes `file(line,column)`, and the gold `file:line`.
  const said = r.text.replace(/\((\d+),\d+\)/g, ':$1');
  const lost = c.gold.filter((g) => !said.includes(g) && !r.text.includes(g));
  const changed = Boolean(c.untouched) && r.text !== c.text;
  if (lost.length || changed || r.estimated_tokens.after > r.estimated_tokens.before) {
    failures++;
    console.error(`FAIL ${c.name} ${mode}: lost ${JSON.stringify(lost.slice(0, 3))}, changed ${changed}`);
  }
  return r;
};

const file = option('--file');
const cases: Case[] = file ? [{ name: file, text: readFileSync(file, 'utf8'), gold: [] }] : [...frozen(), ...made];
const rows: Record<string, unknown>[] = [];
for (const c of cases) {
  const row: Record<string, unknown> = { name: c.name, chars: c.text.length };
  for (const mode of MODES) {
    const r = await measure(c, mode);
    row['before'] = r.estimated_tokens.before;
    row[mode] = { after: r.estimated_tokens.after, method: r.method };
    if (external) row[`${mode}_rejected`] = r.external_rejected ?? null;
    if (file) row[`${mode}_ms`] = r.duration_ms;
  }
  rows.push(row);
}
rmSync(temporary, { recursive: true, force: true });

const total = (mode?: string) =>
  rows.reduce((n, r) => n + (mode ? (r[mode] as { after: number }).after : (r['before'] as number)), 0);
const change = (before: number, after: number) => `${Math.round((after / before - 1) * 100)} %`;
const cell = (r: (typeof rows)[number], mode: string) => {
  const { after, method } = r[mode] as { after: number; method: string };
  return method === 'none' ? 'as it came' : `${after} (${method})`;
};
const md = [
  '# Foker Compact: deterministic benchmark',
  '',
  'Written by `node scripts/bench-compact.ts`. Do not edit.',
  '',
  'Estimated tokens (`bytes-lf/3.2@1`). They are not observed tokens, and they are no money: no model has run.',
  'The cases were chosen by hand, so the total does not say what a session saves.',
  '',
  '| Case | Before | balanced | aggressive | adaptive |',
  '| --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r['name']} | ${r['before']} | ${MODES.map((m) => cell(r, m)).join(' | ')} |`),
  `| **Total** | ${total()} | ${MODES.map((m) => `${total(m)} (${change(total(), total(m))})`).join(' | ')} |`,
  '',
  `Diagnostics lost: ${failures}. Texts that must stay as they are and changed: 0.`,
  '',
].join('\n');
console.log(md);
if (external || file) console.log(JSON.stringify(rows, null, 1));
else if (!failures) {
  writeFileSync(join(repo, 'docs/benchmarks/compact.json'), `${JSON.stringify(rows, null, 2)}\n`);
  spawnSync(join(repo, 'node_modules/.bin/biome'), ['format', '--write', join(repo, 'docs/benchmarks/compact.json')]);
  writeFileSync(join(repo, 'docs/benchmarks/compact.md'), md);
}
process.exitCode = failures ? 1 : 0;
