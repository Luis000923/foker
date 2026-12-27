#!/usr/bin/env node
/**
 * Deterministic benchmark of Foker Compact (ADR-077). It runs no model and no tool.
 *
 *   node scripts/bench-compact.ts                     frozen corpus and adverse cases; writes docs/benchmarks/compact.*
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
const { cleanLine, compactText } = engine;
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const corpus = join(repo, 'bench/exec-corpus');
const MODES = ['balanced', 'aggressive', 'adaptive'] as const;
const option = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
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
  // Long outputs of the usual work (CAV-021). The shapes are those of the tools; the names are made up.
  {
    name: 'long-npm-install',
    text: `${many(1500, (i) => `npm http fetch GET 200 https://registry.npmjs.org/pkg-${i} ${i % 90}ms (cache miss)`)}\nnpm warn deprecated glob@7.2.3: old\nadded 1498 packages in 41s\nnpm error code EINTEGRITY\nnpm error sha512-abc integrity checksum failed`,
    gold: ['deprecated glob@7.2.3', 'EINTEGRITY', 'integrity checksum failed', 'added 1498 packages'],
  },
  {
    name: 'long-cargo-build',
    text: `${many(600, (i) => `   Compiling crate-${i} v1.${i}.0`)}\n${many(12, (i) => `error[E0308]: mismatched types\n  --> src/m${i}.rs:${i + 3}:9\n   |\n${i + 3} |         value\n   |         ^^^^^ expected \`u${i}\`, found \`String\`\n`)}\nerror: could not compile \`app\` (lib) due to 12 previous errors`,
    gold: Array.from({ length: 12 }, (_, i) => `src/m${i}.rs:${i + 3}`).concat('expected `u7`', 'could not compile'),
  },
  {
    name: 'long-tsc-errors',
    text: many(900, (i) => `src/f${i % 60}.ts(${i + 1},5): error TS2339: Property 'old' does not exist on type 'T'.`),
    gold: Array.from({ length: 900 }, (_, i) => `src/f${i % 60}.ts:${i + 1}`),
  },
  {
    name: 'long-vitest-suite',
    text: `${passed(2500)}\n FAIL  src/pay.test.ts > charges once\nAssertionError: expected 2 to be 1\n ❯ src/pay.test.ts:41:9\n Test Files  1 failed | 2500 passed (2501)`,
    gold: ['src/pay.test.ts:41', 'expected 2 to be 1', 'charges once', '1 failed'],
  },
  {
    name: 'dependency-audit',
    text: `# npm audit report\n\n${many(60, (i) => `lib-${i}  <${i + 1}.0.0\nSeverity: ${i % 9 ? 'moderate' : 'critical'}\nProblem ${i} in lib-${i} - https://github.com/advisories/GHSA-${i}\nfix available via \`npm audit fix\`\nnode_modules/lib-${i}\n`)}\n60 vulnerabilities (53 moderate, 7 critical)`,
    gold: Array.from({ length: 60 }, (_, i) => `GHSA-${i}`).concat('60 vulnerabilities (53 moderate, 7 critical)'),
  },
  {
    name: 'migration-with-errors',
    text: `${many(200, (i) => `2026_01_${i} create_table_${i} .......... ${i}ms DONE`)}\n${many(9, (i) => `2026_02_${i} alter_table_${i} .......... FAIL\n  SQLSTATE[42S22]: Column not found: 1054 Unknown column 'c${i}'`)}`,
    gold: Array.from({ length: 9 }, (_, i) => `Unknown column 'c${i}'`),
  },
  {
    name: 'unknown-format-failures',
    text: `${many(3000, (i) => `[worker ${i % 8}] step ${i} finished`)}\n[worker 3] step 3000 gave up after 5 tries\nla copia quedó a medias`,
    gold: ['gave up after 5 tries', 'la copia quedó a medias'],
    untouched: true,
  },
  {
    name: 'mixed-log-odd-failure',
    text: `${passed(1500)}\nthe queue went away and nobody answered\nla copia quedó a medias\n${passed(1500)}`,
    gold: ['the queue went away and nobody answered', 'la copia quedó a medias'],
  },
  {
    name: 'short-failure',
    text: `${passed(3)}\nError: broken`,
    gold: ['Error: broken'],
    untouched: true,
  },
  { name: 'document', text: readFileSync(join(repo, 'docs/cli.md'), 'utf8'), gold: [], untouched: true },
];

const temporary = mkdtempSync(join(tmpdir(), 'foker-bench-compact-'));
let failures = 0;
const measure = async (c: Case, mode: (typeof MODES)[number]) => {
  const r = await compactText(temporary, c.text, { mode, env: {} });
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

/**
 * What somebody needs to find and correct a failure, looked for here with other expressions than those of the filter: the
 * distinct lines that tell of an error or a warning, the places in files and how a command ended.
 */
function facts(text: string): Record<string, Set<string>> {
  const found = {
    errors: new Set<string>(),
    warnings: new Set<string>(),
    places: new Set<string>(),
    ends: new Set<string>(),
  };
  for (const raw of text.split('\n')) {
    const line = cleanLine(raw)
      .replace(/^(?:[^\t]*\t[^\t]*\t)?\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '')
      .trim();
    if (/exit(?:ed)?(?: with)?(?: code| status)?:? [1-9]\d*|\b[1-9]\d* (?:failed|errors?)\b/i.test(line))
      found.ends.add(line);
    if (/\b(?:error|fail(?:ed|ure)?|panicked|fatal|exception)\b|✖|not ok /i.test(line)) found.errors.add(line);
    else if (/\bwarn(?:ing)?\b|deprecated/i.test(line)) found.warnings.add(line);
    for (const m of line.matchAll(/[\w@./-]+\.(?:tsx?|m?js|rs|py|php|go):\d+(?::\d+)?/g)) found.places.add(m[0]);
  }
  return found;
}
const kept = (all: Set<string>, text: string) => {
  const lost = [...all].filter((f) => !text.includes(f));
  return { kept: all.size - lost.length, of: all.size, lost: lost.slice(0, 5).map((l) => l.slice(0, 160)) };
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
    if (file) {
      const all = facts((await compactText(temporary, c.text, { mode: 'off', env: {} })).text);
      const said = r.text.replaceAll('&lt;', '<');
      row[`${mode}_ms`] = r.duration_ms;
      row[`${mode}_facts`] = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, kept(v, said)]));
    }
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
if (file) rows.push({ max_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024) });
if (file) console.log(JSON.stringify(rows, null, 1));
else if (!failures) {
  writeFileSync(join(repo, 'docs/benchmarks/compact.json'), `${JSON.stringify(rows, null, 2)}\n`);
  spawnSync(join(repo, 'node_modules/.bin/biome'), ['format', '--write', join(repo, 'docs/benchmarks/compact.json')]);
  writeFileSync(join(repo, 'docs/benchmarks/compact.md'), md);
}
process.exitCode = failures ? 1 : 0;
