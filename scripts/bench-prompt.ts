// Prompt engine evaluation (issue #21): skill precision and recall, task kind, questions and tokens over a
// labelled es/en corpus. Deterministic and local: no model is called, so product quality is not measured.
// Usage: node scripts/bench-prompt.ts [--split dev|holdout] [--blind] [--details]   (after `pnpm build`)
// --blind reruns the three independent sets (bench/prompt/blind-{1,2,3}.json). They are published, so no
// longer blind: the engine must not be tuned on them.

import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Case {
  id: string;
  split: 'dev' | 'holdout';
  lang: 'es' | 'en';
  text: string;
  kind: string;
  skills: string[];
  question: boolean;
  forbidden: string[];
  /** Expected number of tasks, when labelled. */
  tasks?: number;
}

interface Brief {
  language: string;
  ready: boolean;
  tasks: { kind: string; skills: { name: string }[] }[];
  quality: { dimension: string }[];
  questions: unknown[];
  tokens: { original: number; brief: number };
}

export interface Report {
  cases: number;
  skill_precision: number;
  skill_recall: number;
  kind_accuracy: number;
  language_accuracy: number;
  question_rate: number;
  question_accuracy: number;
  forbidden_expansions: number;
  task_count_accuracy: number;
  product_accuracy: number;
  tokens_original_avg: number;
  tokens_brief_avg: number;
}

export const corpus = (): Case[] =>
  JSON.parse(readFileSync(new URL('../bench/prompt/corpus.json', import.meta.url), 'utf8')) as Case[];

const round = (n: number) => Math.round(n * 1000) / 1000;

export function score(cases: Case[], run: (c: Case) => Brief, details?: (line: string) => void): Report {
  let hit = 0;
  let chosen = 0;
  let expected = 0;
  let kind = 0;
  let language = 0;
  let asked = 0;
  let askedRight = 0;
  let forbidden = 0;
  let original = 0;
  let brief = 0;
  let split = 0;
  let splitRight = 0;
  let products = 0;
  let productsRight = 0;
  for (const c of cases) {
    const out = run(c);
    const skills = [...new Set(out.tasks.flatMap((t) => t.skills.map((s) => s.name)))];
    const good = skills.filter((s) => c.skills.includes(s)).length;
    const banned = out.quality.filter((q) => c.forbidden.includes(q.dimension)).map((q) => q.dimension);
    // A question with a safe default is allowed where none was expected only if it blocks nothing.
    const question = out.questions.length > 0 && (!out.ready || c.question);
    hit += good;
    chosen += skills.length;
    expected += c.skills.length;
    kind += Number(out.tasks[0]?.kind === c.kind);
    language += Number(out.language === c.lang);
    asked += Number(question);
    askedRight += Number(question === c.question);
    forbidden += banned.length;
    if (c.tasks !== undefined) {
      split++;
      splitRight += Number(out.tasks.length === c.tasks);
    }
    if (c.kind === 'product') {
      products++;
      productsRight += Number(
        out.tasks[0]?.kind === 'product' && out.questions.length > 0 && out.questions.length <= 3,
      );
    }
    original += out.tokens.original;
    brief += out.tokens.brief;
    details?.(
      `${c.id} ${c.text} | kind ${out.tasks[0]?.kind}/${c.kind} q ${question}/${c.question} | got ${skills.join(',')} | want ${c.skills.join(',')}${banned.length ? ` | BANNED ${banned}` : ''}`,
    );
  }
  const n = cases.length;
  return {
    cases: n,
    skill_precision: round(chosen ? hit / chosen : 1),
    skill_recall: round(expected ? hit / expected : 1),
    kind_accuracy: round(kind / n),
    language_accuracy: round(language / n),
    question_rate: round(asked / n),
    question_accuracy: round(askedRight / n),
    forbidden_expansions: forbidden,
    task_count_accuracy: round(split ? splitRight / split : 1),
    product_accuracy: round(products ? productsRight / products : 1),
    tokens_original_avg: round(original / n),
    tokens_brief_avg: round(brief / n),
  };
}

export interface IndependentCase {
  t: string;
  product?: boolean;
  /** Expected number of tasks, or an accepted range. */
  tasks?: number | [number, number];
  need?: string[];
  allow?: string[];
  q?: boolean;
}

export const independent = (set: 1 | 2 | 3): IndependentCase[] =>
  JSON.parse(readFileSync(new URL(`../bench/prompt/blind-${set}.json`, import.meta.url), 'utf8')) as IndependentCase[];

/** The metrics of the independent check: skills allowed or needed count as right; products must ask. */
export function scoreIndependent(cases: IndependentCase[], run: (text: string) => Brief) {
  let selected = 0;
  let right = 0;
  let needed = 0;
  let found = 0;
  let asked = 0;
  let split = 0;
  let others = 0;
  let products = 0;
  let productsRight = 0;
  for (const c of cases) {
    const out = run(c.t);
    if (c.product) {
      products++;
      productsRight += Number(out.tasks.some((t) => t.kind === 'product') && out.questions.length > 0);
      continue;
    }
    const skills = [...new Set(out.tasks.flatMap((t) => t.skills.map((s) => s.name)))];
    const accepted = [...(c.need ?? []), ...(c.allow ?? [])];
    selected += skills.length;
    right += skills.filter((s) => accepted.includes(s)).length;
    needed += c.need?.length ?? 0;
    found += (c.need ?? []).filter((s) => skills.includes(s)).length;
    others++;
    asked += Number(out.questions.length > 0 === c.q);
    const n = out.tasks.length;
    split += Number(Array.isArray(c.tasks) ? n >= c.tasks[0] && n <= c.tasks[1] : n === c.tasks);
  }
  return {
    skill_precision: round(selected ? right / selected : 1),
    skill_recall: round(needed ? found / needed : 1),
    questions: `${asked}/${others}`,
    tasks: `${split}/${others}`,
    products: `${productsRight}/${products}`,
  };
}

async function main() {
  // The built package, like the other benchmarks; tests pass their own runner to `score`.
  const { optimizePrompt, loadSkillInfos } = await import(
    new URL('../packages/autofoker/dist/index.js', import.meta.url).href
  );
  const empty = await mkdtemp(join(tmpdir(), 'foker-bench-prompt-'));
  try {
    const skills = await loadSkillInfos(empty);
    const run = (c: Case) => optimizePrompt({ text: c.text, language: c.lang, recognition: null, skills });
    const only = process.argv.includes('--split') ? process.argv[process.argv.indexOf('--split') + 1] : undefined;
    const details = process.argv.includes('--details') ? (line: string) => console.error(line) : undefined;
    if (process.argv.includes('--blind')) {
      const each = ([1, 2, 3] as const).map((set) => [
        `blind-${set}`,
        scoreIndependent(independent(set), (text) =>
          optimizePrompt({ text, language: 'en', recognition: null, skills }),
        ),
      ]);
      console.log(JSON.stringify(Object.fromEntries(each), null, 2));
      return;
    }
    const report = Object.fromEntries(
      (['dev', 'holdout'] as const)
        .filter((split) => !only || split === only)
        .map((split) => [
          split,
          score(
            corpus().filter((c) => c.split === split),
            run,
            details,
          ),
        ]),
    );
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
