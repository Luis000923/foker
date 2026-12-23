#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
/**
 * Token Budget benchmark (issue #26, ADR-055): five configurations, four budget levels, identical conditions.
 *
 *   pnpm --filter @foker/autofoker build && pnpm bench:budget [--tasks 120] [--seed 26] [--levels 1,0.75,0.5,0.4] [--out FILE] [--json FILE]
 *
 * SIMULATED, NOT A PROVIDER MEASUREMENT. No model is called, nothing is paid, no network. Each task replays a
 * deterministic access trace (seeded PRNG) over REAL files of this repository; token sizes use Foker's
 * estimator `bytes-lf/3.2@1` (ceil(bytes x 5/16)). All configurations replay the SAME traces against the
 * SAME project limit.
 *
 *  A. off: no ledger.
 *  B. observe: real BudgetLedger records usage and reservations; never intervenes.
 *  C. advisory: B plus the real planAdaptive / planForOperation in advisory mode (every effect ADVISORY_ONLY).
 *  D. adaptive: the library decisions applied through the sequence the product uses (workflow reserveClaim,
 *     `foker context`, `foker exec`). An optimization counts only when its effect is APPLIED with numeric
 *     before/after evidence (applyEffect). PLANNED / ADVISORY_ONLY / UNSUPPORTED are reported, never as savings.
 *  E. strict: real BudgetLedger in strict mode; a reservation beyond the limit is rejected.
 *
 * Quality is an operational definition: a task is good when it ran, every read of a gold file delivered its
 * full CURRENT content, and its mandatory validation (testing/review) ran. Cost is an ESTIMATE with
 * illustrative prices (never billing). Time and memory are local measurements of this process.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
// --lib DIR loads the library under test from another build (e.g. main) while the corpus, tasks and
// criteria stay those of this checkout, so a before/after comparison changes only the library.
// (Read before parseArgs because the import must happen first; both `--lib DIR` and `--lib=DIR` work.)
const libArg = process.argv.findIndex((a) => a === '--lib' || a.startsWith('--lib='));
const libValue =
  libArg < 0
    ? undefined
    : process.argv[libArg]?.startsWith('--lib=')
      ? process.argv[libArg]?.slice(6)
      : process.argv[libArg + 1];
if (libArg >= 0 && !libValue) throw new Error('--lib needs a directory');
const libRoot = libValue ? resolve(libValue) : repo;
const lib = await import(join(libRoot, 'packages/autofoker/dist/index.js'));
const {
  BudgetLedger,
  HANDOFF_BUDGETS,
  planAdaptive,
  adaptiveSettings,
  applyEffect,
  planForOperation,
  bindingUtilization,
  reservationViews,
} = lib;

const { values } = parseArgs({
  options: {
    tasks: { type: 'string', default: '120' },
    seed: { type: 'string', default: '26' },
    levels: { type: 'string', default: '1,0.75,0.5,0.4' },
    out: { type: 'string' },
    json: { type: 'string' },
    compare: { type: 'string' },
    lib: { type: 'string' },
  },
});
const TASKS = Math.max(10, Number(values.tasks));
const LEVELS = String(values.levels).split(',').map(Number);
// Simulated operation mix (assumptions, hash-derived so the PRNG stream and the traces are unchanged).
const CTX_PLAIN = 0.45; // `foker context "goal"`: no --budget, no anchors, no task
const CTX_EXPLICIT = 0.25; // explicit --budget
const EXEC_EXPLICIT = 0.15; // `foker exec --budget`
const EXEC_FULL = 0.1; // `foker exec --mode full`
const EXEC_SKIP = 0.15; // plain exec whose command failed or whose log was truncated: the cap is skipped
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
const SECRET = ['sk', 'live', 'SYNTHETIC', '0000000000000000'].join('-');
// ILLUSTRATIVE catalog-style prices (USD per million tokens). ESTIMATED: never a bill.
const PRICE = { input: 3, output: 15 };
const costOf = (input: number, output: number) => (input * PRICE.input + output * PRICE.output) / 1e6;
const HUMAN = { human: true, actor: 'bench' };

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

type Cfg = 'A' | 'B' | 'C' | 'D' | 'E';
const CFGS: Cfg[] = ['A', 'B', 'C', 'D', 'E'];
const MODE: Record<Cfg, string> = { A: 'off', B: 'observe', C: 'advisory', D: 'adaptive', E: 'strict' };
const NAME: Record<Cfg, string> = { A: 'A off', B: 'B observe', C: 'C advisory', D: 'D adaptive', E: 'E strict' };
const KIND: Record<string, string> = {
  recognition: 'recon',
  bugfix: 'fix',
  review: 'review',
  testing: 'test',
  docs: 'docs',
  refactor: 'refactor',
};
const PHASE: Record<string, string> = {
  recognition: 'exploration',
  review: 'review',
  testing: 'testing',
  docs: 'planning',
};
const THRESHOLDS = [0.6, 0.8, 0.9, 1];

interface Step {
  agent: number;
  reads: number[];
  edits: number[];
  retry: boolean;
  resume: boolean;
}
interface Task {
  t: number;
  sc: Scenario;
  kind: string;
  phase: string;
  working: { path: string; tokens: number; hash: string }[];
  trace: Step[];
  gold: Set<number>;
  estimate: { optimistic: number; expected: number; conservative: number };
}

// ---- Tasks: ONE trace per task, shared by every configuration. -------------------------------------
const tasks: Task[] = [];
for (let t = 0; t < TASKS; t++) {
  const sc = SCENARIOS[t % SCENARIOS.length] as Scenario;
  const working = Array.from({ length: between(sc.files) }, () => ({ ...pick(files) }));
  const steps = between(sc.steps);
  const resumeAt = sc.resume ? Math.floor(steps / 2) : -1;
  const trace: Step[] = [];
  const seen = new Set<number>();
  for (let step = 0; step < steps; step++) {
    const reads: number[] = [];
    for (let i = 0; i < working.length; i++)
      if (!seen.has(i) ? rand() < 0.6 || step === 0 : rand() < sc.reread) reads.push(i);
    for (const i of reads) seen.add(i);
    const edits = reads.filter(() => rand() < sc.edit);
    trace.push({ agent: step % sc.agents, reads, edits, retry: rand() < sc.retry, resume: step === resumeAt });
  }
  // Gold files (content the task requires) come from a hash, not from the PRNG: the trace stays unchanged.
  const gold = new Set<number>();
  for (const i of seen)
    if (
      (createHash('sha1')
        .update(`${t}|${(working[i] as { path: string }).path}`)
        .digest()[0] as number) %
        2 ===
      0
    )
      gold.add(i);
  if (gold.size === 0) gold.add([...seen][0] as number);
  tasks.push({
    t,
    sc,
    kind: KIND[sc.name] ?? 'feature',
    phase: PHASE[sc.name] ?? 'implementation',
    working,
    trace,
    gold,
    estimate: { optimistic: 0, expected: 0, conservative: 0 },
  });
}
const bump = (v: string) => createHash('sha256').update(`${v}+`).digest('hex').slice(0, 16);

interface Agg {
  tasks_run: number;
  input: number;
  output: number;
  redundant: number;
  rebuilt: number;
  retries: number;
  good: number;
  gold_uses: number;
  gold_ok: number;
  validations_required: number;
  validations_run: number;
  cmd_tokens: number;
  ctx_tokens: number;
  ms: number;
}
const zero = (): Agg => ({
  tasks_run: 0,
  input: 0,
  output: 0,
  redundant: 0,
  rebuilt: 0,
  retries: 0,
  good: 0,
  gold_uses: 0,
  gold_ok: 0,
  validations_required: 0,
  validations_run: 0,
  cmd_tokens: 0,
  ctx_tokens: 0,
  ms: 0,
});

type EffectStatus = 'PLANNED' | 'APPLIED' | 'ADVISORY_ONLY' | 'UNSUPPORTED';
interface EffectTally {
  decisions: number;
  by_status: Record<EffectStatus, number>;
  evidence_before: number;
  evidence_after: number;
  unit: string | null;
  /** APPLIED evidence by kind: only `measured` tokens count as savings. */
  by_kind: Record<string, { before: number; after: number }>;
}
interface PlanEffect {
  effect: string;
  status: EffectStatus;
  evidence: { before: number; after: number; unit: string; kind?: string } | null;
}

interface ConfigResult {
  cfg: Cfg;
  total: Agg;
  by_scenario: Record<string, Agg & { tasks: number }>;
  blocked: number;
  deferred: number;
  interventions: number;
  advisory_would_defer: number;
  warnings: number;
  checkpoints_requested: number;
  level_steps: Record<string, number>;
  max_utilization: number | null;
  thresholds_crossed: number[];
  overrun_over_reservation: number;
  tasks_over_reservation: number;
  reserved_total: number;
  over_limit: number;
  pending_reservations: number;
  pending_tokens: number;
  events: number;
  duplicates_detected: number;
  duplicate_events_counted: number;
  confirmed_usage_lost: number;
  secret_files: number;
  wall_ms: number;
  peak_rss_mb: number;
  peak_heap_mb: number;
  effects: Record<string, EffectTally>;
  plans_null: number;
  context_calls: { total: number; eligible: number; explicit_budget: number; anchored: number };
  exec_calls: { total: number; eligible: number; explicit_budget: number; mode_full: number };
  exec_cap_skipped: number;
  unrecorded_events: number;
  per_task_input: number[];
  ran: boolean[];
}

const claimEffects = (plan: { effects: (PlanEffect & { operation: string | null })[] }) =>
  plan.effects.filter((e) => e.operation !== 'foker.context' && e.operation !== 'foker.exec');
const CTX_DEFAULT = 8000; // config.context.default_budget_tokens default (packages/engine/src/config.ts)
const byteOf = (t: number, tag: string, si: number) =>
  createHash('sha1').update(`${t}|${tag}|${si}`).digest()[0] as number;

async function runConfig(cfg: Cfg, limit: number | null): Promise<ConfigResult> {
  const wall0 = performance.now();
  const root = mkdtempSync(join(tmpdir(), `bench-budget-${cfg}-`));
  const ledgerOn = cfg !== 'A';
  const ledger = new BudgetLedger(root);
  if (ledgerOn) {
    if (limit !== null) await ledger.setLimit('project', { tokens: limit }, HUMAN);
    await ledger.configure({ mode: MODE[cfg] }, HUMAN);
  }
  const total = zero();
  const by_scenario: ConfigResult['by_scenario'] = {};
  const r: ConfigResult = {
    cfg,
    total,
    by_scenario,
    blocked: 0,
    deferred: 0,
    interventions: 0,
    advisory_would_defer: 0,
    warnings: 0,
    checkpoints_requested: 0,
    level_steps: {},
    max_utilization: null,
    thresholds_crossed: [],
    overrun_over_reservation: 0,
    tasks_over_reservation: 0,
    reserved_total: 0,
    over_limit: 0,
    pending_reservations: 0,
    pending_tokens: 0,
    events: 0,
    duplicates_detected: 0,
    duplicate_events_counted: 0,
    confirmed_usage_lost: 0,
    secret_files: 0,
    wall_ms: 0,
    peak_rss_mb: 0,
    peak_heap_mb: 0,
    effects: {},
    plans_null: 0,
    context_calls: { total: 0, eligible: 0, explicit_budget: 0, anchored: 0 },
    exec_calls: { total: 0, eligible: 0, explicit_budget: 0, mode_full: 0 },
    exec_cap_skipped: 0,
    unrecorded_events: 0,
    per_task_input: [],
    ran: [],
  };
  const note = (o: { applied: boolean; recorded: boolean }) => {
    if (o.applied && !o.recorded) r.unrecorded_events += 1;
  };
  let maxUtil = 0;
  let sawUtil = false;
  let expectedCounted = 0;
  const sample = () => {
    const m = process.memoryUsage();
    r.peak_rss_mb = Math.max(r.peak_rss_mb, m.rss / 1048576);
    r.peak_heap_mb = Math.max(r.peak_heap_mb, m.heapUsed / 1048576);
  };
  const tally = (effects: readonly PlanEffect[]) => {
    for (const e of effects) {
      const t: EffectTally = r.effects[e.effect] ?? {
        decisions: 0,
        by_status: { PLANNED: 0, APPLIED: 0, ADVISORY_ONLY: 0, UNSUPPORTED: 0 },
        evidence_before: 0,
        evidence_after: 0,
        unit: null,
        by_kind: {},
      };
      r.effects[e.effect] = t;
      t.decisions += 1;
      t.by_status[e.status] += 1;
      if (e.status === 'APPLIED' && e.evidence) {
        t.evidence_before += e.evidence.before;
        t.evidence_after += e.evidence.after;
        const kn = e.evidence.kind ?? 'unspecified';
        const k = t.by_kind[kn] ?? { before: 0, after: 0 };
        t.by_kind[kn] = k;
        k.before += e.evidence.before;
        k.after += e.evidence.after;
        t.unit = e.evidence.unit;
      }
    }
  };
  const live = async () => {
    const snap = await ledger.snapshot();
    const b = bindingUtilization(ledger, snap.state, snap.totals, ['project']);
    if (b.utilization !== null) {
      sawUtil = true;
      maxUtil = Math.max(maxUtil, b.utilization);
    }
    return { ...b, state: snap.state };
  };
  // Standalone operations (`foker context`, `foker exec`) plan through the real library entry point.
  const standalone = async () => {
    const plan = await planForOperation(root);
    if (!plan) r.plans_null += 1;
    else {
      r.level_steps[plan.level] = (r.level_steps[plan.level] ?? 0) + 1;
      r.warnings += plan.warnings.length;
      const u = plan.utilization as number | null;
      if (u !== null) {
        sawUtil = true;
        maxUtil = Math.max(maxUtil, u);
      }
    }
    return plan;
  };

  for (const [taskIndex, task] of tasks.entries()) {
    const { sc } = task;
    by_scenario[sc.name] = by_scenario[sc.name] ?? { ...zero(), tasks: 0 };
    const sa = by_scenario[sc.name] as Agg & { tasks: number };
    sa.tasks += 1;
    const t0 = performance.now();
    const op = `op-${cfg}-${task.t}`;
    const who = { session_id: null, task_id: `t${task.t}`, agent: 'foker' };
    const validationRequired = sc.name === 'testing' || sc.name === 'review';
    if (validationRequired) {
      total.validations_required += 1;
      sa.validations_required += 1;
    }
    const skip = () => {
      const dt = performance.now() - t0;
      total.ms += dt;
      sa.ms += dt;
      r.per_task_input.push(0);
      r.ran.push(false);
      sample();
    };
    let reserved = 0;
    if (ledgerOn) {
      // ---- claim: mirrors reserveClaim() in packages/autofoker/src/workflow.ts ----
      const l = await live();
      const requested = task.estimate.expected;
      let want = requested;
      let plan: ReturnType<typeof planAdaptive> | null = null;
      if (cfg === 'C' || cfg === 'D') {
        plan = planAdaptive({
          mode: MODE[cfg],
          thresholds: adaptiveSettings(l.state.settings),
          utilization: l.utilization,
          binding_scope: l.scope,
          remaining_tokens: l.remaining,
          phase: task.kind === 'test' ? 'testing' : null,
          item: { kind: task.kind, id: `t${task.t}` },
          // Same inputs as reserveClaim() in workflow.ts: the pending tasks (this one and the later ones; a
          // deferred task is not retried in this simulation) and the QA reserve of the pending test/review work.
          remaining_work: remainingWork(taskIndex),
          qa_reserve_tokens: qaReserve(taskIndex),
          retries: 0,
          requested_tokens: requested,
          estimate: task.estimate,
          reservations: reservationViews(l.state, Date.now()),
          protected_phases: l.state.settings.protected_phases,
        });
        r.warnings += plan.warnings.length;
        if (cfg === 'C' && !plan.claim.allowed) r.advisory_would_defer += 1;
        if (plan.checkpoint_requested && cfg === 'D') r.checkpoints_requested += 1;
        if (plan.applied && !plan.claim.allowed) {
          note(
            await applyEffect(
              root,
              plan,
              'defer_claim',
              { before: 1, after: 0, unit: 'claims', kind: 'measured' },
              who,
            ),
          );
          tally(claimEffects(plan));
          r.deferred += 1;
          r.interventions += 1; // upper bound: a person raises the limit or reprioritises
          skip();
          continue;
        }
        if (plan.applied) want = plan.adjustments.effective_tokens;
      }
      let granted = true;
      try {
        granted = (
          await ledger.reserve({ operation_id: op, agent: 'foker-bench', tokens: want, task_id: `t${task.t}` })
        ).granted;
      } catch (e) {
        if ((e as { code?: string }).code !== 'FKR-BUD-001') throw e; // strict rejection
        granted = false;
      }
      if (!granted) {
        if (plan) tally(claimEffects(plan));
        r.blocked += 1;
        r.interventions += 1; // upper bound: FKR-BUD-003-style decision, raise the limit or stop
        skip();
        continue;
      }
      if (plan?.applied && want < requested)
        note(
          await applyEffect(
            root,
            plan,
            'reserve_tokens',
            { before: requested, after: want, unit: 'tokens', kind: 'hold' },
            who,
          ),
        );
      if (plan) tally(claimEffects(plan));
      reserved = want;
      r.reserved_total += want;
    }
    // ---- execute the task: same trace in every configuration ----
    const version = task.working.map((f) => f.hash);
    const delivered = new Map<string, string>();
    let history = 0;
    let taskInput = 0;
    let goldUses = 0;
    let goldOk = 0;
    const steps = task.trace.length;
    for (let si = 0; si < steps; si++) {
      const st = task.trace[si] as Step;
      let stepInput = 0;
      if (st.resume) {
        // No host applies the handoff effect (ADVISORY_ONLY): every mode rebuilds the whole history.
        stepInput += history;
        total.rebuilt += history;
        sa.rebuilt += history;
        delivered.clear();
      }
      for (let rep = 0; rep <= (st.retry ? 1 : 0); rep++) {
        for (const i of st.reads) {
          const f = task.working[i] as Task['working'][number];
          const key = `${st.agent}:${f.path}`;
          const unchanged = delivered.get(key) === version[i];
          stepInput += f.tokens;
          history += f.tokens;
          if (unchanged) {
            total.redundant += f.tokens;
            sa.redundant += f.tokens;
          }
          delivered.set(key, version[i] as string);
          if (task.gold.has(i)) {
            goldUses += 1;
            goldOk += 1; // full body delivered
          }
        }
        if (rep === 1) {
          total.retries += 1;
          sa.retries += 1;
        }
      }
      // ---- `foker context` call (step 0 always, then 25% of steps) ----
      if (si === 0 || byteOf(task.t, 'ctx', si) < 64) {
        const sel = byteOf(task.t, 'ctxkind', si) / 256;
        const kind = sel < CTX_PLAIN ? 'plain' : sel < CTX_PLAIN + CTX_EXPLICIT ? 'explicit' : 'anchored';
        r.context_calls.total += 1;
        if (kind === 'plain') r.context_calls.eligible += 1;
        else if (kind === 'explicit') r.context_calls.explicit_budget += 1;
        else r.context_calls.anchored += 1;
        let pack = CTX_DEFAULT;
        if (cfg === 'C' || cfg === 'D') {
          const plan = await standalone();
          const eff = plan?.effects.find((e: { effect: string }) => e.effect === 'context_budget');
          if (plan && eff && cfg === 'D' && plan.mode === 'adaptive' && kind === 'plain') {
            // Same rule as packages/cli/src/commands/context.ts.
            const scaled = Math.max(1000, Math.floor(CTX_DEFAULT * plan.adjustments.context_multiplier));
            if (scaled < CTX_DEFAULT) {
              pack = scaled;
              // A limit, not a measurement: the pack that is really delivered is not known here.
              note(
                await applyEffect(
                  root,
                  plan,
                  'context_budget',
                  { before: CTX_DEFAULT, after: scaled, unit: 'tokens', kind: 'limit' },
                  who,
                ),
              );
            }
          }
          if (plan) tally(plan.effects);
        }
        stepInput += pack;
        history += CTX_DEFAULT;
        total.ctx_tokens += pack;
      }
      // ---- `foker exec` call: simulated output of this step (hash-derived, identical in every mode) ----
      const hb = createHash('sha1').update(`${task.t}|cmd|${si}`).digest();
      const cmdTokens = 300 + ((((hb[0] as number) << 8) | (hb[1] as number)) % 6000);
      const esel = byteOf(task.t, 'execkind', si) / 256;
      const ekind = esel < EXEC_EXPLICIT ? 'explicit' : esel < EXEC_EXPLICIT + EXEC_FULL ? 'full' : 'plain';
      r.exec_calls.total += 1;
      if (ekind === 'plain') r.exec_calls.eligible += 1;
      else if (ekind === 'explicit') r.exec_calls.explicit_budget += 1;
      else r.exec_calls.mode_full += 1;
      let sent = cmdTokens;
      if (cfg === 'C' || cfg === 'D') {
        const plan = await standalone();
        const eff = plan?.effects.find((e: { effect: string }) => e.effect === 'command_output_cap');
        const cap = plan?.mode === 'adaptive' ? plan.adjustments.max_tool_result_tokens : null;
        const skipped = byteOf(task.t, 'execskip', si) / 256 < EXEC_SKIP;
        if (plan && eff && cfg === 'D' && ekind === 'plain' && cap !== null && skipped) r.exec_cap_skipped += 1;
        else if (plan && eff && cfg === 'D' && ekind === 'plain' && cap !== null) {
          // Same rule as packages/cli/src/commands/exec.ts: MEASURED evidence = the same summary rendered
          // without and with the cap (here: simulated summary tokens). No difference, no APPLIED.
          sent = Math.min(cmdTokens, cap);
          note(
            await applyEffect(
              root,
              plan,
              'command_output_cap',
              { before: cmdTokens, after: sent, unit: 'tokens', kind: 'measured', observed: sent },
              who,
            ),
          );
        }
        if (plan) tally(plan.effects);
      }
      stepInput += sent;
      history += cmdTokens;
      total.cmd_tokens += sent;
      for (const i of st.edits) version[i] = bump(version[i] as string);
      const outShare =
        Math.floor(sc.output / steps) + (si === steps - 1 ? sc.output - Math.floor(sc.output / steps) * steps : 0);
      taskInput += stepInput;
      total.input += stepInput;
      sa.input += stepInput;
      total.output += outShare;
      sa.output += outShare;
    }
    if (ledgerOn) {
      const event = {
        event_id: `bench-${cfg}-${task.t}`,
        agent: 'foker-bench',
        task_id: `t${task.t}`,
        operation_id: op,
        provider: sc.switch ? 'beta' : 'alpha',
        usage: { input: taskInput, output: sc.output, prompt_preview: SECRET },
      };
      await ledger.record(event);
      r.events += 1;
      if ((await ledger.record(event)).duplicate) r.duplicates_detected += 1;
      expectedCounted += taskInput + sc.output;
      await ledger.settle(op, { usage: 'reported' });
      const actual = taskInput + sc.output;
      if (actual > reserved) {
        r.overrun_over_reservation += actual - reserved;
        r.tasks_over_reservation += 1;
      }
    }
    total.tasks_run += 1;
    sa.tasks_run += 1;
    total.gold_uses += goldUses;
    total.gold_ok += goldOk;
    sa.gold_uses += goldUses;
    sa.gold_ok += goldOk;
    if (validationRequired) {
      total.validations_run += 1;
      sa.validations_run += 1;
    }
    if (goldOk === goldUses) {
      total.good += 1;
      sa.good += 1;
    }
    r.per_task_input.push(taskInput);
    r.ran.push(true);
    const dt = performance.now() - t0;
    total.ms += dt;
    sa.ms += dt;
    sample();
  }

  if (ledgerOn) {
    const snap = await ledger.snapshot();
    const counted = ledger.view(snap.state, snap.totals, 'project').used_tokens;
    r.duplicate_events_counted = Math.max(0, counted - expectedCounted);
    r.confirmed_usage_lost = expectedCounted - counted;
    r.over_limit = limit !== null ? Math.max(0, counted - limit) : 0;
    const open = Object.values(snap.state.reservations as Record<string, { status: string; tokens: number }>).filter(
      (x) => x.status === 'active' || x.status === 'pending_reconciliation',
    );
    r.pending_reservations = open.length;
    r.pending_tokens = open.reduce((n, x) => n + x.tokens, 0);
    const stored = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => {
        try {
          return readFileSync(join(d.parentPath, d.name), 'utf8');
        } catch {
          return '';
        }
      });
    r.secret_files = stored.filter((x) => x.includes(SECRET)).length;
  } else if (limit !== null) {
    r.over_limit = Math.max(0, total.input + total.output - limit);
  }
  r.max_utilization = sawUtil ? maxUtil : limit ? (total.input + total.output) / limit : null;
  r.thresholds_crossed = THRESHOLDS.filter((x) => (r.max_utilization ?? 0) >= x).map((x) => x * 100);
  r.wall_ms = performance.now() - wall0;
  sample();
  return r;
}

// ---- Run: A first (also sets estimates and the limits), then B..E at each level. ----------------------
const remainingWork = (from: number) =>
  tasks.slice(from).map((x) => ({
    id: `t${x.t}`,
    kind: x.kind,
    expected: x.estimate.expected,
    conservative: x.estimate.conservative,
    priority: x.t,
    unblocks: 0,
  }));
const qaReserve = (from: number) =>
  tasks
    .slice(from)
    .filter((x) => x.kind === 'test' || x.kind === 'review')
    .reduce((n, x) => n + Math.max(x.estimate.expected, x.estimate.conservative), 0);
const BENCH_T0 = performance.now();
const A0 = await runConfig('A', null);
for (const task of tasks) {
  const distinct = new Set(task.trace.flatMap((s) => s.reads));
  const fresh = [...distinct].reduce((n, i) => n + (task.working[i] as { tokens: number }).tokens, 0);
  const handoff = task.sc.resume ? HANDOFF_BUDGETS.total : 0;
  task.estimate = {
    optimistic: fresh + task.sc.output,
    expected: Math.ceil(fresh * 1.5) + task.sc.output + handoff,
    conservative: (A0.per_task_input[task.t] as number) + task.sc.output,
  };
}
const A_TOTAL = A0.total.input + A0.total.output;
const A_PER_TASK = A0.per_task_input;
const GOLD_ALL = A0.total.gold_uses;
interface Level {
  fraction: number;
  limit: number;
  set: Record<Cfg, ConfigResult>;
}
const levels: Level[] = [];
for (const fraction of LEVELS) {
  const limit = Math.floor(A_TOTAL * fraction);
  const set = {} as Record<Cfg, ConfigResult>;
  for (const c of CFGS) set[c] = await runConfig(c, limit);
  levels.push({ fraction, limit, set });
}
const BENCH_MS = performance.now() - BENCH_T0;

// ---- Derived metrics --------------------------------------------------------------------------------
const n = (x: number) => Math.round(x).toLocaleString('en-US');
const pct1 = (x: number) => `${Math.round(x * 1000) / 10}%`;
const usd = (x: number) => `USD ${x.toFixed(2)}`;
const mb = (x: number) => x.toFixed(0);
const quality = (r: ConfigResult) => r.total.good / TASKS;
const goldRan = (r: ConfigResult) => (r.total.gold_uses ? r.total.gold_ok / r.total.gold_uses : 1);
const goldAll = (r: ConfigResult) => (GOLD_ALL ? r.total.gold_ok / GOLD_ALL : 1);
const cost = (r: ConfigResult) => costOf(r.total.input, r.total.output);
const costPerGood = (r: ConfigResult) => (r.total.good ? cost(r) / r.total.good : null);
const fmtCpg = (r: ConfigResult) => (costPerGood(r) === null ? 'n/a' : `USD ${(costPerGood(r) as number).toFixed(3)}`);
const kindSaved = (r: ConfigResult, id: string, kind: string) => {
  const k = r.effects[id]?.by_kind[kind];
  return k ? k.before - k.after : 0;
};
/** Savings on executed tasks: tokens A spent on the SAME tasks minus what the mode spent. */
function savings(r: ConfigResult) {
  let executedA = 0;
  let executedMode = 0;
  let notExecutedA = 0;
  for (let t = 0; t < TASKS; t++) {
    if (r.ran[t]) {
      executedA += A_PER_TASK[t] as number;
      executedMode += r.per_task_input[t] as number;
    } else notExecutedA += A_PER_TASK[t] as number;
  }
  // Only MEASURED token evidence is a saving. Limits and holds are reported apart, never as savings.
  const measured = kindSaved(r, 'command_output_cap', 'measured');
  const limit = kindSaved(r, 'context_budget', 'limit');
  const hold = kindSaved(r, 'reserve_tokens', 'hold');
  return {
    executed_a_input: executedA,
    executed_mode_input: executedMode,
    executed_input_difference: executedA - executedMode,
    executed_saving: measured,
    modeled_limit_reduction: limit,
    reservation_hold_freed: hold,
    not_executed_input: notExecutedA,
    applied_evidence_tokens: measured + limit,
  };
}

const row = (set: Record<Cfg, ConfigResult>, label: string, f: (r: ConfigResult) => string) =>
  `| ${label} | ${CFGS.map((c) => f(set[c])).join(' | ')} |`;
const head = `| Metric | ${CFGS.map((c) => NAME[c]).join(' | ')} |\n|---|${CFGS.map(() => '---:').join('|')}|`;
const sv = (r: ConfigResult, a: ConfigResult) => {
  const s = savings(r);
  return { ...s, pct: a.total.input ? s.executed_saving / s.executed_a_input : 0 };
};

const lvlTitle = (l: Level) => `${Math.round(l.fraction * 100)}% of A (limit ${n(l.limit)} tokens)`;
const levelSection = (l: Level) => {
  const s = l.set;
  const a = s.A;
  const lines = [
    `### Budget level ${lvlTitle(l)}`,
    '',
    head,
    row(s, `Completed (of ${TASKS})`, (r) => String(r.total.tasks_run)),
    row(s, 'Deferred (adaptive claim gate; not a failure)', (r) => String(r.deferred)),
    row(s, 'Failed = blocked/rejected by strict (not completed)', (r) => String(r.blocked)),
    row(s, 'Quality: good tasks / all tasks', (r) => `${r.total.good} (${pct1(quality(r))})`),
    row(s, 'Gold coverage, tasks that ran', (r) => pct1(goldRan(r))),
    row(s, 'Gold coverage, overall (not-run tasks count as uncovered)', (r) => pct1(goldAll(r))),
    row(s, 'Mandatory validations run', (r) => `${r.total.validations_run}/${r.total.validations_required}`),
    row(s, 'Input tokens (ESTIMATED)', (r) => n(r.total.input)),
    row(s, 'Output tokens (ESTIMATED)', (r) => n(r.total.output)),
    row(s, 'Redundant reads (tokens)', (r) => n(r.total.redundant)),
    row(s, 'Rebuilt history on resume (tokens)', (r) => n(r.total.rebuilt)),
    row(s, 'Estimated cost (ESTIMATED USD, illustrative prices)', (r) => usd(cost(r))),
    row(s, 'Estimated cost per correct task (ESTIMATED)', fmtCpg),
    row(s, 'Counted savings on executed tasks (MEASURED tokens only)', (r) =>
      r.cfg === 'A' ? '-' : `${n(sv(r, a).executed_saving)} (${pct1(sv(r, a).pct)})`,
    ),
    row(s, 'Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving)', (r) =>
      r.cfg === 'A' ? '-' : n(savings(r).modeled_limit_reduction),
    ),
    row(s, 'Reservation headroom freed by holds (reserve_tokens; NOT a saving)', (r) =>
      r.cfg === 'A' ? '-' : n(savings(r).reservation_hold_freed),
    ),
    row(s, 'Reduction from NOT executing (tokens; NOT an improvement)', (r) =>
      r.cfg === 'A' ? '-' : n(savings(r).not_executed_input),
    ),
    row(s, 'Human interventions (upper bound, one per deferred/blocked task)', (r) =>
      r.cfg === 'D' || r.cfg === 'E' ? String(r.interventions) : 'not applicable (nothing stops)',
    ),
    row(s, 'Pending reservations at end', (r) =>
      r.cfg === 'A' ? 'n/a' : `${r.pending_reservations} (${n(r.pending_tokens)} tokens)`,
    ),
    row(s, 'Reserved tokens (sum of claims)', (r) => (r.cfg === 'A' ? 'n/a' : n(r.reserved_total))),
    row(s, 'Consumption over reservation (tokens; tasks)', (r) =>
      r.cfg === 'A' ? 'n/a' : `${n(r.overrun_over_reservation)}; ${r.tasks_over_reservation}`,
    ),
    row(s, 'Overconsumption over project limit (tokens)', (r) => n(r.over_limit)),
    row(s, 'Duplicates counted (events counted twice)', (r) =>
      r.cfg === 'A' ? 'n/a' : `${r.duplicate_events_counted} (${r.duplicates_detected}/${r.events} replays detected)`,
    ),
    row(s, 'Files containing the synthetic secret', (r) => (r.cfg === 'A' ? 'n/a' : String(r.secret_files))),
    row(s, 'Local wall time of the run (ms; MEASURED)', (r) => n(r.wall_ms)),
    row(
      s,
      'Peak RSS / peak heapUsed (MB; MEASURED, process-wide)',
      (r) => `${mb(r.peak_rss_mb)} / ${mb(r.peak_heap_mb)}`,
    ),
    row(s, 'Max utilization (used + reserved) / limit', (r) =>
      r.max_utilization === null ? 'n/a' : pct1(r.max_utilization),
    ),
    row(s, 'Would-defer claims (advisory preview)', (r) => (r.cfg === 'C' ? String(r.advisory_would_defer) : 'n/a')),
    '',
    `Adaptive levels per standalone operation (C advisory, D adaptive): C ${['normal', 'optimize', 'reduce', 'essential', 'paused'].map((x) => `${x} ${s.C.level_steps[x] ?? 0}`).join(', ')}; D ${['normal', 'optimize', 'reduce', 'essential', 'paused'].map((x) => `${x} ${s.D.level_steps[x] ?? 0}`).join(', ')}.`,
    '',
    `D effects by status at this level (decisions emitted; evidence in tokens or claims):`,
    '',
    '| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |',
    '|---|---:|---:|---:|---:|---|',
    ...Object.keys(s.D.effects)
      .sort()
      .map((id) => {
        const t = s.D.effects[id] as EffectTally;
        const ev = t.by_status.APPLIED
          ? Object.entries(t.by_kind)
              .map(([k, v]) => `${k}: ${n(v.before)} -> ${n(v.after)} ${t.unit}`)
              .join('; ')
          : '-';
        return `| ${id} | ${t.by_status.PLANNED} | ${t.by_status.APPLIED} | ${t.by_status.ADVISORY_ONLY} | ${t.by_status.UNSUPPORTED} | ${ev} |`;
      }),
    '',
  ];
  return lines.join('\n');
};

// Consistency: D savings on executed tasks must equal the APPLIED evidence of executed tasks only
// (tasks D never ran contribute no evidence because no operation ran for them).
const consistency = levels.map((l) => {
  const s = savings(l.set.D);
  return {
    fraction: l.fraction,
    executed_input_difference: s.executed_input_difference,
    applied_evidence: s.applied_evidence_tokens,
  };
});

const mainRows = levels.flatMap((l) =>
  CFGS.map((c) => {
    const r = l.set[c];
    const v = sv(r, l.set.A);
    return `| ${Math.round(l.fraction * 100)}% | ${NAME[c]} | ${r.total.tasks_run}/${r.deferred}/${r.blocked} | ${pct1(quality(r))} | ${n(r.total.input)} | ${fmtCpg(r)} | ${c === 'A' ? '-' : `${n(v.executed_saving)} (${pct1(v.pct)})`} | ${c === 'A' ? '-' : n(savings(r).not_executed_input)} |`;
  }),
);

const md = [
  '# Token Budget benchmark (SIMULATED)',
  '',
  '> **SIMULATED. NOT A PROVIDER MEASUREMENT.** No model was called, nothing was paid and no network call was made. Token counts are ESTIMATES (`bytes-lf/3.2@1`). Costs are ESTIMATES with illustrative prices, never billing. The only MEASURED values are local: wall time and process memory of this simulation. There are no provider measurements.',
  '',
  `Seed ${values.seed}, ${TASKS} tasks over ${files.length} real repository files. Command: \`pnpm bench:budget\` (\`node scripts/bench-token-budget.ts --tasks ${TASKS} --seed ${values.seed}\`). Whole benchmark: ${n(BENCH_MS)} ms wall time (20 runs plus the unlimited baseline).`,
  '',
  'All five configurations replay the SAME traces (reads, edits, retries, agents, outputs, gold files, context and exec calls) against the SAME project limit, with the SAME quality criteria.',
  '',
  '- **A off**: no ledger. Reference for token counts and for the budget levels.',
  '- **B observe**: real `BudgetLedger` records usage and reservations; never intervenes.',
  '- **C advisory**: B plus the real `planAdaptive`/`planForOperation` in advisory mode. Every effect is ADVISORY_ONLY; behavior is unchanged. Would-defer claims are counted.',
  `- **D adaptive**: the library decisions applied through the same sequence the product uses. Claim: \`planAdaptive\` then \`applyEffect(defer_claim)\` or a shrunk reservation followed by \`applyEffect(reserve_tokens)\` (as \`reserveClaim\` in \`workflow.ts\`). \`foker context\`: \`planForOperation\`, scaled default budget only without explicit \`--budget\` and without anchors/task, then \`applyEffect(context_budget)\` (as \`commands/context.ts\`). \`foker exec\`: \`planForOperation\`, cap only without explicit \`--budget\` and not \`--mode full\`, then \`applyEffect(command_output_cap)\` (as \`commands/exec.ts\`). An optimization counts as a saving only when its effect is APPLIED with MEASURED token evidence: \`command_output_cap\` (summary rendered without and with the cap; skipped when the command fails or the log is truncated, simulated here for ${Math.round(EXEC_SKIP * 100)}% of plain calls). \`context_budget\` is a LIMIT and \`reserve_tokens\` is a HOLD: both are APPLIED but never savings.`,
  '- **E strict**: real `BudgetLedger` in strict mode; a reservation beyond the limit is rejected and the task does not run.',
  '',
  '## Parameters',
  '',
  `- Total consumption of A (input + output): ${n(A_TOTAL)} tokens (unlimited run). Project limits: ${LEVELS.map((f) => `${Math.round(f * 100)}% = ${n(Math.floor(A_TOTAL * f))}`).join(', ')}, each computed once from A.`,
  `- ESTIMATED illustrative prices: input USD ${PRICE.input}/Mtok, output USD ${PRICE.output}/Mtok. They do not come from \`models.yaml\` or any provider.`,
  '- Per-task reservation estimate (identical in every mode): expected = 1.5 x tokens of distinct files read + output + handoff when resuming. It does not include context packs or command output, so consumption over reservation is expected.',
  `- Simulated operation mix (hash-derived, never from the PRNG, same in every mode; these shares are ASSUMPTIONS, not measurements). \`foker context\`: step 0 of every task plus 25% of the other steps; ${Math.round(CTX_PLAIN * 100)}% plain calls (no \`--budget\`, no anchors, no task: the only ones adaptive may scale), ${Math.round(CTX_EXPLICIT * 100)}% with explicit \`--budget\`, ${Math.round((1 - CTX_PLAIN - CTX_EXPLICIT) * 100)}% with anchors or a task scope; every pack is the ${CTX_DEFAULT}-token default. \`foker exec\`: one per step, ${Math.round(EXEC_EXPLICIT * 100)}% with explicit \`--budget\`, ${Math.round(EXEC_FULL * 100)}% with \`--mode full\`, the rest plain.`,
  '- Session reference reuse (`foker context --session`) and handoff reuse are NOT simulated in any mode: they are not adaptive effects (the handoff effect is ADVISORY_ONLY, no host applies it), so an adaptive saving must not rely on them.',
  '',
  '## Summary (per budget level and mode)',
  '',
  'Completed/deferred/failed: completed = ran to the end; deferred = held back by the adaptive claim gate (counts as not completed, not a failure); failed = blocked/rejected by strict (not completed).',
  '',
  '| Level | Mode | Completed / deferred / failed | Quality (good/120) | Input tokens (ESTIMATED) | Cost per correct task (ESTIMATED) | Counted savings on executed tasks (MEASURED only) | Reduction from not executing (NOT an improvement) |',
  '|---|---|---:|---:|---:|---:|---:|---:|',
  ...mainRows,
  '',
  `Consistency check, D: input tokens A spent on the executed tasks minus what D spent, versus APPLIED evidence (command_output_cap measured + context_budget limit) per level: ${consistency.map((c) => `${Math.round(c.fraction * 100)}%: ${n(c.executed_input_difference)} vs ${n(c.applied_evidence)}${c.executed_input_difference === c.applied_evidence ? ' (equal)' : ' (DIFFERENT)'}`).join('; ')}. Only the measured part is counted as savings; the limit part is a modeled consequence of the assumption that a pack fills its budget.`,
  '',
  '## Tables per budget level',
  '',
  ...levels.map(levelSection),
  '## Estimated versus measured',
  '',
  '- ESTIMATED: every token count, every cost, every reservation, every saving. They come from the `bytes-lf/3.2@1` estimator over real file sizes and from fixed simulated command output.',
  '- MEASURED (local only): wall time and process memory. Memory is process-wide and the 21 runs share one process, so peak RSS only grows and is indicative. Time includes the real ledger on disk and the real planning calls.',
  '- MEASURED by a provider: nothing. There is no provider usage, latency or billing in this document.',
  '- Reserved (estimate) versus consumed (simulated actual) is in each table (`Reserved tokens` against input + output).',
  '',
  '## Interpretation',
  '',
  ...interpretation(),
  '',
  '## Comparison with the previous run (40% only)',
  '',
  'The previous run reported D at 40% with quality 98/120 = 81.7%, 22 tasks deferred, 7.23M input tokens and USD 25.67 estimated. Those figures are NOT comparable with the 40% row of this run, for two reasons that make this run more conservative:',
  '',
  "1. The previous D reused session context by reference (`ContextLedger`), dropped references and assumed a handoff on resume. That reuse is not an adaptive effect (the handoff is ADVISORY_ONLY; `drop_redundant_refs` is UNSUPPORTED) and it produced most of D's apparent savings. This run simulates no session reuse in any mode, so D saves only what its APPLIED effects prove.",
  '2. The previous run applied the planned cap and multiplier to every step. This run applies them only where the product does (see D definition) and counts them only with evidence.',
  '',
  '## Limitations',
  '',
  '- The corpus is the tracked `packages/*/src/**/*.ts` files of the working tree at run time, so absolute token totals move when those files change; compare modes inside one run, not across runs.',
  '- Simulated traces over real files. A real agent may read ranges, ask again after truncation, or behave differently.',
  '- Quality is an operational definition (full gold content delivered, mandatory validation run). It does not capture the effect of a smaller `foker context` pack or a capped command summary on the correctness of real code. The context and exec effects are therefore reported as measured token reductions with that quality impact NOT modeled. Treat them as upper bounds on benefit.',
  '- Shares of plain/explicit/anchored calls, the context-call frequency and the 8000-token pack are assumptions. Real savings scale with how often hosts call `foker context` and `foker exec` without explicit budgets.',
  '- Only `command_output_cap` has MEASURED token evidence. `context_budget` is a limit: the benchmark assumes each pack fills its budget, so the modeled reduction is shown apart and never counted. `reserve_tokens` is a hold (headroom, not consumption). `defer_claim` removes a claim (the work does not run). `checkpoint` stays PLANNED: this simulation writes no checkpoints (the CLI does). `prefer_cheaper`, `avoid_delegations`, `redistribute_shares`, `reclaim_reservations` and `handoff` are ADVISORY_ONLY and `drop_redundant_refs` stays PLANNED here (it applies only in `foker context --session`, measured in `packages/cli/test/context-savings-measure.test.ts`, not simulated): none is counted. No catalog is given to the planner, so `prefer_cheaper` never appears.',
  '- Human interventions are an upper bound: one per deferred or blocked task. A single decision (raising the limit) could release several.',
  '- Constants of `planAdaptive` (multipliers, caps, thresholds) are hypotheses. A benchmark with real providers is pending and needs explicit authorization.',
  '- Savings from tasks that did not run are never counted as improvement.',
  '',
].join('\n');

function interpretation(): string[] {
  const out: string[] = [];
  for (const l of levels) {
    const s = l.set;
    const d = s.D;
    const v = sv(d, s.A);
    const e = s.E;
    const ev = sv(e, s.A);
    out.push(
      `- ${Math.round(l.fraction * 100)}%: D completed ${d.total.tasks_run}/${TASKS} (deferred ${d.deferred}), quality ${pct1(quality(d))}, counted savings ${n(v.executed_saving)} measured input tokens (${pct1(v.pct)}) on the tasks it executed (plus ${n(savings(d).modeled_limit_reduction)} modeled from context limits, not counted), plus ${n(savings(d).not_executed_input)} from not executing (not an improvement). E completed ${e.total.tasks_run}/${TASKS} (blocked ${e.blocked}), quality ${pct1(quality(e))}, counted savings ${n(ev.executed_saving)} on executed tasks and ${n(savings(e).not_executed_input)} from not executing. Overconsumption over the limit: A ${n(s.A.over_limit)}, B ${n(s.B.over_limit)}, C ${n(s.C.over_limit)}, D ${n(d.over_limit)}, E ${n(e.over_limit)}.`,
    );
  }
  out.push(
    '',
    'Only the "counted savings" figure is a defensible optimization: it is MEASURED evidence from `command_output_cap`. Lower totals reached by running fewer tasks are lower quality, not savings. At 100% the limit equals what A consumes: D defers a task only when it does not fit next to the protected QA reserve (the 90% level is an evaluation signal, not a deferral), so every task that can finish within the limit is completed. Below 100% the limit cannot cover the work, so D completes what fits and defers the rest. D never exceeds the limit by more than the last in-flight task; A, B and C (which never stop) exceed it by the amount shown.',
  );
  return out;
}

// Acceptance criteria, traces and the operation mix live in this script: its own hash pins them.
const CRITERIA_VERSION = createHash('sha256')
  .update(readFileSync(fileURLToPath(import.meta.url)))
  .digest('hex');
const INPUTS_FINGERPRINT = createHash('sha256')
  .update(
    JSON.stringify({
      corpus: files.map((f) => [f.path, f.hash]),
      tasks: TASKS,
      seed: Number(values.seed),
      levels: LEVELS,
      limits: LEVELS.map((f) => Math.floor(A_TOTAL * f)),
      estimator: 'bytes-lf/3.2@1',
      criteria: CRITERIA_VERSION,
    }),
  )
  .digest('hex');
const json = {
  kind: 'SIMULATED',
  provider_measurements: 'none',
  seed: Number(values.seed),
  tasks: TASKS,
  corpus_files: files.length,
  // Everything a fair comparison must share: corpus paths and contents, tasks, seed, levels, limits,
  // estimator and acceptance criteria. Only the library under test may differ.
  inputs_fingerprint: INPUTS_FINGERPRINT,
  estimator: 'bytes-lf/3.2@1',
  prices_estimated_usd_per_mtok: PRICE,
  a_total_tokens: A_TOTAL,
  benchmark_wall_ms: BENCH_MS,
  assumptions: {
    context_default_budget_tokens: CTX_DEFAULT,
    context_call_shares: { plain: CTX_PLAIN, explicit_budget: CTX_EXPLICIT, anchored: 1 - CTX_PLAIN - CTX_EXPLICIT },
    exec_call_shares: {
      cap_skipped_of_plain: EXEC_SKIP,
      explicit_budget: EXEC_EXPLICIT,
      mode_full: EXEC_FULL,
      plain: 1 - EXEC_EXPLICIT - EXEC_FULL,
    },
  },
  levels: levels.map((l) => ({
    fraction: l.fraction,
    limit: l.limit,
    results: l.set,
    savings: Object.fromEntries(CFGS.map((c) => [c, savings(l.set[c])])),
    quality: Object.fromEntries(
      CFGS.map((c) => [
        c,
        { good: l.set[c].total.good, of: TASKS, gold_ran: goldRan(l.set[c]), gold_overall: goldAll(l.set[c]) },
      ]),
    ),
    estimated_cost_usd: Object.fromEntries(CFGS.map((c) => [c, cost(l.set[c])])),
    cost_per_correct_task_usd: Object.fromEntries(CFGS.map((c) => [c, costPerGood(l.set[c])])),
    // Which tasks ran and the estimated input tokens each consumed: lets two runs be compared on equal work.
    per_task: Object.fromEntries(CFGS.map((c) => [c, { ran: l.set[c].ran, input: l.set[c].per_task_input }])),
  })),
  consistency_d: consistency,
};
const slim = JSON.stringify(
  json,
  function (this: object, k: string, v: unknown) {
    // Per-config arrays stay out of `results` (they live in `per_task`).
    if (k === 'per_task_input' || (k === 'ran' && 'per_task_input' in this)) return undefined;
    return v;
  },
  2,
);

/**
 * "Before vs after": this run against a baseline JSON produced by this same script over the same corpus,
 * tasks and seed with the baseline's library. Tokens are compared only on tasks that ran in BOTH runs.
 * Duplicate consumption = events counted twice by the ledger (replayed events must be detected and ignored).
 * Lost evidence = usage events that were expected but not counted, plus, for D, the gap between the executed
 * input difference and the evidence of APPLIED effects (a saving or hold must always carry its evidence).
 */
function compareSection(basePath: string): string {
  const base = JSON.parse(readFileSync(resolve(basePath), 'utf8'));
  if (base.inputs_fingerprint !== INPUTS_FINGERPRINT)
    throw new Error(
      'baseline differs in corpus, tasks, seed, levels, limits, estimator or criteria: not comparable (rerun it with --lib)',
    );
  const rows: string[] = [];
  const bad: string[] = [];
  const dropped: string[] = [];
  const costlier: string[] = [];
  json.levels.forEach((l, i) => {
    const b = base.levels[i];
    for (const c of CFGS) {
      const nr = l.results[c] as ConfigResult;
      const br = b.results[c];
      const qn = l.quality[c] as { good: number };
      const sn = l.savings[c] as { executed_saving: number };
      const nt = l.per_task[c] as { ran: boolean[]; input: number[] };
      const bt = b.per_task[c];
      let both = 0;
      let nb = 0;
      let bb = 0;
      let higher = 0;
      for (let t = 0; t < TASKS; t++)
        if (nt.ran[t] && bt.ran[t]) {
          both += 1;
          nb += nt.input[t] ?? 0;
          bb += bt.input[t] ?? 0;
          if ((nt.input[t] ?? 0) > (bt.input[t] ?? 0)) higher += 1;
        }
      if (nb > bb)
        costlier.push(
          `${Math.round(l.fraction * 100)}% ${NAME[c as Cfg]}: +${n(nb - bb)} input tokens (${pct1((nb - bb) / bb)}) on ${higher} of ${both} common tasks`,
        );
      const lostOf = (r: typeof nr, cons: { executed_input_difference: number; applied_evidence: number } | null) =>
        r.confirmed_usage_lost + (cons ? Math.abs(cons.executed_input_difference - cons.applied_evidence) : 0);
      const consNew = c === 'D' ? (json.consistency_d[i] ?? null) : null;
      const consBase = c === 'D' ? base.consistency_d[i] : null;
      const f = (r: ConfigResult) => `${r.total.tasks_run}/${r.deferred}/${r.blocked}`;
      rows.push(
        `| ${Math.round(l.fraction * 100)}% | ${NAME[c as Cfg]} | ${f(br)} | ${f(nr)} | ${pct1(b.quality[c].good / TASKS)} | ${pct1(qn.good / TASKS)} | ${both} | ${n(bb)} | ${n(nb)} | ${n(b.savings[c].executed_saving)} | ${n(sn.executed_saving)} | ${br.duplicate_events_counted} -> ${nr.duplicate_events_counted} | ${lostOf(br, consBase)} -> ${lostOf(nr, consNew)} |`,
      );
      if (nr.duplicate_events_counted !== 0 || lostOf(nr, consNew) !== 0) bad.push(`${l.fraction}/${c}`);
      if (qn.good < b.quality[c].good)
        dropped.push(
          `${Math.round(l.fraction * 100)}% ${NAME[c as Cfg]} (${b.quality[c].good} -> ${qn.good} good tasks)`,
        );
    }
  });
  return [
    '',
    '## Before (main a0979ac) vs after',
    '',
    '> SIMULATED, like the rest of this document. Same corpus, tasks, seed, traces, budget limits and acceptance criteria in both columns; only the library under test differs (main `a0979ac` against this tree). Both runs use this script, so the baseline also passes `remaining_work` and `qa_reserve_tokens`, which main ignores.',
    '',
    '- **Equivalent work**: input tokens summed only over the tasks that ran in BOTH runs. Lower totals reached by running fewer tasks are never counted as savings; limits modeled by `context_budget`, reservations freed and tasks deferred are not savings either.',
    '- **Counted savings**: MEASURED `command_output_cap` evidence on executed tasks (same definition as the main table).',
    '- **Duplicate consumption**: events counted twice by the ledger (expected 0; replays are detected and ignored).',
    '- **Lost evidence**: usage events expected but not counted, plus, for D, the absolute gap between the executed input difference and the evidence of APPLIED effects (expected 0).',
    '',
    '| Level | Mode | Before done/deferred/failed | After done/deferred/failed | Quality before | Quality after | Tasks in both | Input before (equal work) | Input after (equal work) | Savings before | Savings after | Duplicates before -> after | Lost evidence before -> after |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...rows,
    '',
    bad.length
      ? `Checks FAILED (duplicates or lost evidence not 0) in: ${bad.join(', ')}.`
      : 'Checks: duplicate consumption and lost evidence are 0 in every mode and level after the change.',
    dropped.length
      ? `Quality below the baseline in: ${dropped.join('; ')}.`
      : 'Quality is not below the baseline in any mode or level.',
    costlier.length
      ? `Equivalent work cost MORE after the change in: ${costlier.join('; ')}. The new policy defers different tasks, so the budget utilization (and with it the adaptive level that scales the \`context_budget\` limit of plain \`foker context\` calls) differs when those common tasks run. Probable cause, not traced per task: a different adaptive level when their packs are planned. This is a modeled cost, not measured usage.`
      : 'Equivalent work never cost more after the change.',
    '',
  ].join('\n');
}
/**
 * reclaim_reservations and prefer_cheaper act inside a claim, not in the replay above, so they get a fixed
 * scenario of their own with the real ledger, task ledger and router. SIMULATED like everything here. Skipped
 * with `--lib` builds that predate them.
 */
async function effectsSection(): Promise<string> {
  if (!lib.reclaimDeadHolds || !lib.cheaperModel) return '';
  const { TaskStore } = await import(join(libRoot, 'packages/engine/dist/index.js'));
  const root = mkdtempSync(join(tmpdir(), 'foker-bench-effects-'));
  const ledger = new BudgetLedger(root);
  const human = { human: true, actor: 'bench' };
  await ledger.configure({ mode: 'adaptive' }, human);
  await ledger.setLimit('project', { tokens: 1_000_000 }, human);
  const tasks = new TaskStore(root, { maxActive: 50 });
  // [count, reports usage, task ended, left pending_reconciliation]
  const groups: [string, number, boolean, boolean, boolean][] = [
    ['ended with complete usage', 4, true, true, false],
    ['ended without usage', 2, false, true, false],
    ['pending_reconciliation', 2, true, true, true],
    ['still running', 2, true, false, false],
  ];
  const ops: [string, string][] = [];
  for (const [label, count, usage, ended, pending] of groups)
    for (let i = 0; i < count; i++) {
      const name = `g${ops.length}`;
      const task = await tasks.begin({
        description: name,
        scope: { paths: [`${name}/**`] },
        profile: 'default',
        max_attempts: 3,
        client_token: name,
      });
      const operation_id = `claim-${task.task_id}`;
      await ledger.reserve({ operation_id, agent: 'bench', task_id: task.task_id, tokens: 100_000 });
      if (usage)
        await ledger.record({
          event_id: name,
          agent: 'bench',
          task_id: task.task_id,
          operation_id,
          // Pending: one category unknown, so the hold is uncertain.
          usage: pending ? { input: 20_000 } : { input: 20_000, output: 0 },
        });
      if (pending) await ledger.settle(operation_id, { usage: 'unknown' });
      if (ended) await tasks.cancel(task.task_id, 'cancel');
      ops.push([label, operation_id]);
    }
  const freed = await lib.reclaimDeadHolds(root, ledger);
  const released = new Set(freed.released);
  const entry = (id: string, tier: string, price: number) => ({
    id,
    provider: 'bench',
    tier,
    authorized: true,
    cost: { input_per_mtok: price, output_per_mtok: price },
  });
  const config = {
    schema_version: 1,
    providers: { bench: { enabled: true } },
    models: [entry('standard-model', 'standard', 10), entry('frontier-model', 'frontier', 4)],
  };
  const input = {
    config,
    features: lib.classifyTask({ title: 'x', kind: 'feature', scope: [], deps: [], escalations: 0 }),
    agent: 'bench',
  };
  const chosen = lib.route(input);
  const cheaper = lib.cheaperModel(input, chosen);
  return [
    '',
    '## Claim-time adaptive effects (SIMULATED scenario)',
    '',
    'Fixed local scenario with the real ledger, task ledger and router; token and price values are invented. Freed holds are headroom and a lower catalog price is a ceiling: neither is a saving.',
    '',
    '| Reservations (100,000 tokens each) | Count | Closed by `reclaim_reservations` |',
    '|---|---:|---:|',
    ...groups.map(
      ([label, count]) =>
        `| ${label} | ${count} | ${ops.filter(([l, op]) => l === label && released.has(op)).length} |`,
    ),
    '',
    `Held tokens before -> after: ${n(freed.before)} -> ${n(freed.after)}.`,
    `\`prefer_cheaper\`: ${chosen.model} -> ${cheaper?.id ?? 'unchanged'} (input + output, USD per Mtok: 20 -> ${cheaper ? 8 : 20}).`,
    '`redistribute_shares` and `avoid_delegations` are advice only and have no number here.',
    '',
  ].join('\n');
}
const effects = await effectsSection();
const mdFinal = `${md}${effects}${values.compare ? compareSection(values.compare) : ''}`;
if (values.out) writeFileSync(resolve(values.out), mdFinal);
if (values.json) writeFileSync(resolve(values.json), `${slim}\n`);
process.stdout.write(`${mdFinal}\n`);
