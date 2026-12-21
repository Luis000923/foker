#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
/**
 * Token Budget benchmark (issue #26, ADR-055): Foker without vs with Token Budget.
 *
 *   pnpm --filter @foker/autofoker build && node scripts/bench-token-budget.ts [--tasks 120] [--seed 26] [--out FILE]
 *
 * SIMULATED, NOT A PROVIDER MEASUREMENT. No model is called and nothing is paid. Each task replays a
 * deterministic access trace (seeded PRNG) over REAL files of this repository; token sizes use
 * Foker's estimator `bytes-lf/3.2@1` (ceil(bytes × 5/16)). Both configurations replay the SAME
 * trace (same reads, edits, retries, agents, outputs): only what is transferred differs.
 *
 *  A. Without Token Budget: every read sends the file body; a resume or provider switch rebuilds the
 *     context from the whole history so far.
 *  B. With Token Budget: the real ContextLedger sends a short reference for content already delivered
 *     unchanged in the same session (edits invalidate it); a resume or provider switch starts a new
 *     session with the Autofoker handoff (≤ HANDOFF_BUDGETS.total) and re-reads only what it needs.
 *     Usage is recorded in a real BudgetLedger (every event replayed twice) to check accounting.
 *
 * Output tokens, retries and validations are identical in A and B by construction (quality is held
 * constant: no test is skipped). Monetary cost is NOT measured: no real provider data is used.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const lib = await import(join(repo, 'packages/autofoker/dist/index.js'));
const { BudgetLedger, ContextLedger, HANDOFF_BUDGETS, detectWaste, BUDGET_PATHS } = lib;

const { values } = parseArgs({
  options: {
    tasks: { type: 'string', default: '120' },
    seed: { type: 'string', default: '26' },
    out: { type: 'string' },
  },
});
const TASKS = Math.max(10, Number(values.tasks));
let seed = Number(values.seed) >>> 0;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)] as T;
const tokensOf = (bytes: number) => Math.ceil((bytes * 5) / 16);
const REF_TOKENS = 18; // "[unchanged since …: path@hash8 — reuse earlier copy]"
const SECRET = ['sk', 'live', 'SYNTHETIC', '0000000000000000'].join('-');

const files = execFileSync('git', ['ls-files', 'packages/*/src/**/*.ts'], { cwd: repo, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean)
  .sort()
  .map((path) => ({
    path,
    tokens: tokensOf(statSync(join(repo, path)).size),
    hash: createHash('sha256')
      .update(readFileSync(join(repo, path)))
      .digest('hex')
      .slice(0, 16),
  }));

type Scenario = {
  name: string;
  files: [number, number];
  steps: [number, number];
  reread: number;
  edit: number;
  retry: number;
  agents: number;
  resume: boolean;
  switch: boolean;
  output: number;
};
const SCENARIOS: Scenario[] = [
  {
    name: 'recognition',
    files: [8, 20],
    steps: [6, 10],
    reread: 0.5,
    edit: 0,
    retry: 0,
    agents: 1,
    resume: false,
    switch: false,
    output: 800,
  },
  {
    name: 'feature',
    files: [4, 10],
    steps: [8, 14],
    reread: 0.45,
    edit: 0.25,
    retry: 0.15,
    agents: 1,
    resume: false,
    switch: false,
    output: 4000,
  },
  {
    name: 'bugfix',
    files: [2, 6],
    steps: [6, 10],
    reread: 0.55,
    edit: 0.2,
    retry: 0.25,
    agents: 1,
    resume: false,
    switch: false,
    output: 1500,
  },
  {
    name: 'refactor',
    files: [5, 12],
    steps: [8, 12],
    reread: 0.4,
    edit: 0.35,
    retry: 0.1,
    agents: 1,
    resume: false,
    switch: false,
    output: 5000,
  },
  {
    name: 'review',
    files: [3, 9],
    steps: [4, 8],
    reread: 0.35,
    edit: 0,
    retry: 0,
    agents: 2,
    resume: false,
    switch: false,
    output: 1200,
  },
  {
    name: 'testing',
    files: [3, 8],
    steps: [6, 10],
    reread: 0.5,
    edit: 0.3,
    retry: 0.3,
    agents: 1,
    resume: false,
    switch: false,
    output: 3000,
  },
  {
    name: 'docs',
    files: [2, 6],
    steps: [3, 6],
    reread: 0.3,
    edit: 0.2,
    retry: 0,
    agents: 1,
    resume: false,
    switch: false,
    output: 2000,
  },
  {
    name: 'resume',
    files: [4, 10],
    steps: [8, 12],
    reread: 0.4,
    edit: 0.2,
    retry: 0.1,
    agents: 1,
    resume: true,
    switch: false,
    output: 3000,
  },
  {
    name: 'provider-switch',
    files: [4, 10],
    steps: [8, 12],
    reread: 0.4,
    edit: 0.2,
    retry: 0.1,
    agents: 1,
    resume: true,
    switch: true,
    output: 3000,
  },
  {
    name: 'multi-agent',
    files: [6, 14],
    steps: [8, 12],
    reread: 0.4,
    edit: 0.2,
    retry: 0.1,
    agents: 3,
    resume: false,
    switch: false,
    output: 4500,
  },
];
const between = ([a, b]: [number, number]) => a + Math.floor(rand() * (b - a + 1));

interface Totals {
  input: number;
  unnecessary: number;
  redundant_reads: number;
  output: number;
  retries: number;
  ms: number;
  tasks_completed: number;
}
const zero = (): Totals => ({
  input: 0,
  unnecessary: 0,
  redundant_reads: 0,
  output: 0,
  retries: 0,
  ms: 0,
  tasks_completed: 0,
});
const A = zero();
const B = zero();
const perScenario: Record<string, { a: Totals; b: Totals }> = {};

const root = mkdtempSync(join(tmpdir(), 'bench-budget-'));
const ledger = new BudgetLedger(root);
const contexts = new ContextLedger(root);
let replayedDuplicates = 0;
const activity: unknown[] = [];

for (let t = 0; t < TASKS; t++) {
  const sc = SCENARIOS[t % SCENARIOS.length] as Scenario;
  perScenario[sc.name] ??= { a: zero(), b: zero() };
  const s = perScenario[sc.name] as { a: Totals; b: Totals };
  const working = Array.from({ length: between(sc.files) }, () => ({ ...pick(files) }));
  const steps = between(sc.steps);
  const resumeAt = sc.resume ? Math.floor(steps / 2) : -1;
  // One trace, replayed by both configurations.
  const trace: { agent: number; reads: number[]; edits: number[]; retry: boolean; resume: boolean }[] = [];
  const seen = new Set<number>();
  for (let step = 0; step < steps; step++) {
    const reads: number[] = [];
    for (let i = 0; i < working.length; i++)
      if (!seen.has(i) ? rand() < 0.6 || step === 0 : rand() < sc.reread) reads.push(i);
    for (const i of reads) seen.add(i);
    const edits = reads.filter(() => rand() < sc.edit);
    trace.push({ agent: step % sc.agents, reads, edits, retry: rand() < sc.retry, resume: step === resumeAt });
  }
  // A: no budget.
  const a0 = performance.now();
  {
    const delivered = new Map<string, string>(); // agent:path → hash (only to classify waste, not to save)
    const version = working.map((f) => f.hash);
    let history = 0;
    for (const st of trace) {
      if (st.resume) {
        A.input += history; // rebuild: the whole conversation so far is re-sent
        s.a.input += history;
        A.unnecessary += history;
        s.a.unnecessary += history;
        delivered.clear();
      }
      for (let r = 0; r <= (st.retry ? 1 : 0); r++) {
        for (const i of st.reads) {
          const f = working[i] as (typeof working)[number];
          const key = `${st.agent}:${f.path}`;
          const unchanged = delivered.get(key) === version[i];
          A.input += f.tokens;
          s.a.input += f.tokens;
          history += f.tokens;
          if (unchanged) {
            A.unnecessary += f.tokens;
            s.a.unnecessary += f.tokens;
            A.redundant_reads += f.tokens;
            s.a.redundant_reads += f.tokens;
          }
          delivered.set(key, version[i] as string);
        }
        if (r === 1) {
          A.retries++;
          s.a.retries++;
        }
      }
      for (const i of st.edits) version[i] = createHash('sha256').update(`${version[i]}+`).digest('hex').slice(0, 16);
    }
    A.output += sc.output;
    s.a.output += sc.output;
    A.tasks_completed += 1;
    s.a.tasks_completed += 1;
  }
  A.ms += performance.now() - a0;
  // B: with Token Budget (real ContextLedger + BudgetLedger).
  const b0 = performance.now();
  const bStart = B.input;
  {
    const version = working.map((f) => f.hash);
    let session = 0;
    const sid = (agent: number) => `t${t}-a${agent}-s${session}`;
    for (const st of trace) {
      if (st.resume) {
        session += 1; // a new host session (and provider, for provider-switch) starts from the handoff
        B.input += HANDOFF_BUDGETS.total;
        s.b.input += HANDOFF_BUDGETS.total;
      }
      for (let r = 0; r <= (st.retry ? 1 : 0); r++) {
        const items = st.reads.map((i) => ({
          path: (working[i] as { path: string }).path,
          content_hash: version[i] as string,
          tokens: (working[i] as { tokens: number }).tokens,
        }));
        const plan = await contexts.plan(sid(st.agent), items);
        const sent = plan.send.reduce((n: number, x: { tokens: number }) => n + x.tokens, 0);
        const refs = plan.reuse.length * REF_TOKENS;
        B.input += sent + refs;
        s.b.input += sent + refs;
        B.unnecessary += refs; // references are the only repeated transfer left
        s.b.unnecessary += refs;
        await contexts.commit(sid(st.agent), plan.send);
        for (const i of st.reads)
          activity.push({
            schema: 'foker.budget.activity/1',
            at: new Date(0).toISOString(),
            session_id: sid(st.agent),
            task_id: `t${t}`,
            agent: `foker-a${st.agent}`,
            kind: r ? 'retry' : 'read',
            key: (working[i] as { path: string }).path,
            content_hash: version[i],
            tokens: (working[i] as { tokens: number }).tokens,
            tier: null,
            complexity: null,
            outcome: r ? 'ok' : st.retry ? 'fail' : 'ok',
            tree_hash: null,
            independent: false,
          });
        if (r === 1) {
          B.retries++;
          s.b.retries++;
        }
      }
      for (const i of st.edits) version[i] = createHash('sha256').update(`${version[i]}+`).digest('hex').slice(0, 16);
    }
    const usage = { input: B.input - bStart, output: sc.output, prompt_preview: SECRET };
    const event = {
      event_id: `bench-${t}`,
      agent: 'foker-bench',
      task_id: `t${t}`,
      provider: sc.switch ? 'beta' : 'alpha',
      usage,
    };
    await ledger.record(event);
    if ((await ledger.record(event)).duplicate) replayedDuplicates += 1;
    B.output += sc.output;
    s.b.output += sc.output;
    B.tasks_completed += 1;
    s.b.tasks_completed += 1;
  }
  B.ms += performance.now() - b0;
}

const snap = await ledger.snapshot();
const counted = ledger.view(snap.state, snap.totals, 'project').used_tokens;
const expected = B.input + B.output;
const stored = readdirSync(join(root, BUDGET_PATHS.dir)).map((f) => {
  try {
    return readFileSync(join(root, BUDGET_PATHS.dir, f), 'utf8');
  } catch {
    return '';
  }
});
const waste = detectWaste(activity);
const pct = (a: number, b: number) => (a === 0 ? 0 : Math.round(((a - b) / a) * 1000) / 10);
const result = {
  kind: 'SIMULATED',
  seed: Number(values.seed),
  tasks: TASKS,
  corpus_files: files.length,
  estimator: 'bytes-lf/3.2@1',
  A,
  B,
  reduction_pct: {
    input_tokens: pct(A.input, B.input),
    unnecessary_context: pct(A.unnecessary, B.unnecessary),
    redundant_reads: pct(A.redundant_reads, B.unnecessary),
  },
  accounting: {
    events_replayed_twice: TASKS,
    duplicates_detected: replayedDuplicates,
    duplicate_events_counted: Math.max(0, counted - expected),
    confirmed_usage_lost: expected - counted,
    secret_exposed: stored.some((t) => t.includes(SECRET)),
  },
  waste_detector_on_A_like_trace: { findings: waste.findings.length, confirmed_tokens: waste.tokens_wasted_confirmed },
  quality: {
    tasks_completed_A: A.tasks_completed,
    tasks_completed_B: B.tasks_completed,
    retries_A: A.retries,
    retries_B: B.retries,
    validations_skipped: 0,
  },
  cost: 'NOT_MEASURED (no real provider pricing or usage data; no paid calls)',
  human_interventions: 'NOT_MEASURED (no human in the loop in a simulation)',
  memory_rss_mb: Math.round(process.memoryUsage().rss / 1048576),
  per_scenario: Object.fromEntries(
    Object.entries(perScenario).map(([k, v]) => [
      k,
      { input_A: v.a.input, input_B: v.b.input, reduction_pct: pct(v.a.input, v.b.input) },
    ]),
  ),
};

const md = [
  '# Token Budget benchmark (SIMULATED)',
  '',
  `Seed ${result.seed}, ${TASKS} tasks over ${files.length} real repository files; estimator ${result.estimator}. Command: \`node scripts/bench-token-budget.ts --tasks ${TASKS} --seed ${result.seed}\`.`,
  '',
  'Not a provider measurement: no model was called. Both configurations replay the same deterministic trace; outputs, retries and validations are identical by construction. Cost and human interventions are not measured.',
  '',
  '| Metric | A (no budget) | B (Token Budget) | Reduction |',
  '|---|---:|---:|---:|',
  `| Input/context tokens transferred | ${A.input} | ${B.input} | ${result.reduction_pct.input_tokens}% |`,
  `| Unnecessary context (unchanged re-sends, rebuilds) | ${A.unnecessary} | ${B.unnecessary} | ${result.reduction_pct.unnecessary_context}% |`,
  `| Redundant read tokens | ${A.redundant_reads} | ${B.unnecessary} (refs) | ${result.reduction_pct.redundant_reads}% |`,
  `| Output tokens | ${A.output} | ${B.output} | 0% |`,
  `| Retries | ${A.retries} | ${B.retries} | 0 |`,
  `| Tasks completed | ${A.tasks_completed} | ${B.tasks_completed} | — |`,
  `| Time (ms, local) | ${Math.round(A.ms)} | ${Math.round(B.ms)} | — |`,
  '',
  `Accounting: ${TASKS} events replayed twice → ${replayedDuplicates} duplicates detected, confirmed usage lost ${result.accounting.confirmed_usage_lost}, synthetic secret exposed: ${result.accounting.secret_exposed}.`,
  '',
  '| Scenario | Input A | Input B | Reduction |',
  '|---|---:|---:|---:|',
  ...Object.entries(result.per_scenario).map(
    ([k, v]) => `| ${k} | ${v.input_A} | ${v.input_B} | ${v.reduction_pct}% |`,
  ),
  '',
].join('\n');

if (values.out) writeFileSync(resolve(values.out), md);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
