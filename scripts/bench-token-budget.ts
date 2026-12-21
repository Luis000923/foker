#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
/**
 * Token Budget benchmark (issue #26, ADR-055): five configurations under identical conditions.
 *
 *   pnpm --filter @foker/autofoker build && node scripts/bench-token-budget.ts [--tasks 120] [--seed 26] [--out FILE] [--json FILE]
 *
 * SIMULATED, NOT A PROVIDER MEASUREMENT. No model is called and nothing is paid. Each task replays a
 * deterministic access trace (seeded PRNG) over REAL files of this repository; token sizes use
 * Foker's estimator `bytes-lf/3.2@1` (ceil(bytes x 5/16)). All configurations replay the SAME traces
 * (same reads, edits, retries, agents, outputs, gold files) against the SAME project limit.
 *
 *  A. off: no ledger, no context reuse. A resume or provider switch rebuilds the whole history.
 *  B. observe: real BudgetLedger records usage and reservations; never intervenes; no context reuse.
 *  C. advisory: B plus the real `planAdaptive` in advisory mode; warnings are counted, behaviour is unchanged.
 *  D. adaptive: the real `planAdaptive` decisions are applied (real ContextLedger reuse, reference
 *     dropping, command-output caps (file content in the task scope is never truncated), reservation scaling, essential-only claims, checkpoint requests).
 *     Testing and review phases are never reduced.
 *  E. strict: real BudgetLedger in strict mode; a reservation beyond the limit is rejected and the task
 *     does not run (a person would have to decide).
 *
 * Quality is MEASURED: a task is good when it ran, every read of a gold file left its CURRENT content
 * available in full to the agent, and its mandatory validation (testing/review) ran.
 * Cost is an ESTIMATE with illustrative prices (never billing). Latency is local simulation overhead.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const lib = await import(join(repo, 'packages/autofoker/dist/index.js'));
const {
  BudgetLedger,
  ContextLedger,
  HANDOFF_BUDGETS,
  detectWaste,
  BUDGET_PATHS,
  planAdaptive,
  bindingUtilization,
  reservationViews,
} = lib;

const { values } = parseArgs({
  options: {
    tasks: { type: 'string', default: '120' },
    seed: { type: 'string', default: '26' },
    'limit-fraction': { type: 'string', default: '0.4' },
    'sensitivity-fraction': { type: 'string', default: '0.75' },
    out: { type: 'string' },
    json: { type: 'string' },
  },
});
const TASKS = Math.max(10, Number(values.tasks));
const LIMIT_FRACTION = Number(values['limit-fraction']);
const SENSITIVITY_FRACTION = Number(values['sensitivity-fraction']);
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
const REF_TOKENS = 18; // "[unchanged since ...: path@hash8 - reuse earlier copy]"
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
  unnecessary: number;
  redundant: number;
  retries: number;
  good: number;
  gold_uses: number;
  gold_ok: number;
  validations_required: number;
  validations_run: number;
  cmd_tokens: number;
  cmd_trimmed: number;
  ms: number;
}
const zero = (): Agg => ({
  tasks_run: 0,
  input: 0,
  output: 0,
  unnecessary: 0,
  redundant: 0,
  retries: 0,
  good: 0,
  gold_uses: 0,
  gold_ok: 0,
  validations_required: 0,
  validations_run: 0,
  cmd_tokens: 0,
  cmd_trimmed: 0,
  ms: 0,
});

interface ConfigResult {
  cfg: Cfg;
  total: Agg;
  by_scenario: Record<string, Agg & { tasks: number }>;
  blocked: number;
  deferred: number;
  interventions: number;
  advisory_would_defer: number;
  warnings: number;
  checkpoints: number;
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
  secret_exposed: boolean;
  rss_mb: number;
  waste_findings: number | null;
  per_task_input: number[];
}

async function runConfig(cfg: Cfg, limit: number | null): Promise<ConfigResult> {
  const root = mkdtempSync(join(tmpdir(), `bench-budget-${cfg}-`));
  const ledgerOn = cfg !== 'A';
  const ledger = new BudgetLedger(root);
  const contexts = new ContextLedger(root);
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
    checkpoints: 0,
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
    secret_exposed: false,
    rss_mb: 0,
    waste_findings: null,
    per_task_input: [],
  };
  const activity: unknown[] = [];
  let maxUtil = 0;
  let sawUtil = false;
  let expectedCounted = 0;
  let used0 = 0; // confirmed usage before the current task (real ledger snapshot at claim time)
  let stateAtClaim: unknown = null;

  const live = async () => {
    const snap = await ledger.snapshot();
    const b = bindingUtilization(ledger, snap.state, snap.totals, ['project']);
    if (b.utilization !== null) {
      sawUtil = true;
      maxUtil = Math.max(maxUtil, b.utilization);
    }
    return { ...b, state: snap.state };
  };
  const ledgerUsed = async () => {
    const snap = await ledger.snapshot();
    return ledger.view(snap.state, snap.totals, 'project').used_tokens as number;
  };
  // Mid-task utilization: confirmed usage before the task plus the larger of this task's hold and its
  // consumption so far (the same (used + held) / limit the ledger reports, without re-reading the log).
  const midTask = (consumed: number, reserved: number) => {
    const u = limit ? (used0 + Math.max(consumed, reserved)) / limit : null;
    if (u !== null) {
      sawUtil = true;
      maxUtil = Math.max(maxUtil, u);
    }
    return {
      utilization: u,
      scope: limit ? 'project' : null,
      remaining: limit ? limit - used0 - Math.max(consumed, reserved) : null,
      state: stateAtClaim as Awaited<ReturnType<typeof live>>['state'],
    };
  };
  const adaptiveInput = (task: Task, l: Awaited<ReturnType<typeof live>>, retries: number) => ({
    mode: MODE[cfg],
    utilization: l.utilization,
    binding_scope: l.scope,
    remaining_tokens: l.remaining,
    phase: task.phase,
    item: { kind: task.kind },
    retries,
    requested_tokens: task.estimate.expected,
    estimate: task.estimate,
    reservations: reservationViews(l.state, Date.now()),
  });

  for (const task of tasks) {
    const { sc } = task;
    by_scenario[sc.name] = by_scenario[sc.name] ?? { ...zero(), tasks: 0 };
    const sa = by_scenario[sc.name] as Agg & { tasks: number };
    sa.tasks += 1;
    const t0 = performance.now();
    const op = `op-${cfg}-${task.t}`;
    const validationRequired = sc.name === 'testing' || sc.name === 'review';
    if (validationRequired) {
      total.validations_required += 1;
      sa.validations_required += 1;
    }
    let reserved = 0;
    stateAtClaim = null;
    used0 = 0;
    if (ledgerOn) {
      const l = await live();
      stateAtClaim = l.state;
      let want = task.estimate.expected;
      if (cfg === 'C' || cfg === 'D') {
        const d = planAdaptive(adaptiveInput(task, l, 0));
        if (cfg === 'C' && !d.claim.allowed) r.advisory_would_defer += 1;
        if (cfg === 'D') {
          if (!d.claim.allowed) {
            r.deferred += 1;
            r.interventions += 1; // a person must raise the limit or reprioritise
            total.ms += performance.now() - t0;
            sa.ms += performance.now() - t0;
            r.per_task_input.push(0);
            continue;
          }
          want = d.adjustments.effective_tokens;
        }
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
        r.blocked += 1;
        r.interventions += 1; // FKR-BUD-003-style decision: raise the limit or stop
        total.ms += performance.now() - t0;
        sa.ms += performance.now() - t0;
        r.per_task_input.push(0);
        continue;
      }
      reserved = want;
      r.reserved_total += want;
      // Used + held at claim time: everything confirmed before the task plus this task's own hold.
      used0 = await ledgerUsed();
    }
    // ---- execute the task ----
    const version = task.working.map((f) => f.hash);
    const delivered = new Map<string, string>(); // non-reuse configs: classify waste only
    let history = 0;
    let session = 0;
    let taskInput = 0;
    let goldUses = 0;
    let goldOk = 0;
    const steps = task.trace.length;
    for (let si = 0; si < steps; si++) {
      const st = task.trace[si] as Step;
      let stepInput = 0;
      let adaptive: ReturnType<typeof planAdaptive> | null = null;
      if (cfg === 'C' || cfg === 'D') {
        adaptive = planAdaptive(
          adaptiveInput(task, midTask(taskInput + (task.sc.output * si) / steps, reserved), st.retry ? 1 : 0),
        );
        r.level_steps[adaptive.level] = (r.level_steps[adaptive.level] ?? 0) + 1;
        r.warnings += adaptive.warnings.length;
        if (adaptive.checkpoint_requested) r.checkpoints += 1;
      }
      const reuse = cfg === 'D';
      const shielded = task.phase === 'testing' || task.phase === 'review';
      // The cap applies ONLY to command output and logs (planAdaptive: applies_to 'command_output').
      const cap = reuse && adaptive && !shielded ? adaptive.adjustments.max_tool_result_tokens : null;
      const dropRefs = reuse && adaptive?.strategies.some((x: { id: string }) => x.id === 'drop_redundant_refs');
      const ctxMult = reuse && adaptive ? adaptive.adjustments.context_multiplier : 1;
      if (st.resume) {
        if (reuse) {
          session += 1; // new host session starts from the handoff; ContextLedger knows nothing of it
          stepInput += HANDOFF_BUDGETS.total;
        } else {
          stepInput += history; // rebuild: the whole conversation so far is re-sent
          r.total.unnecessary += history;
          sa.unnecessary += history;
          delivered.clear();
        }
      }
      const sidNow = `t${task.t}-a${st.agent}-s${session}`;
      for (let rep = 0; rep <= (st.retry ? 1 : 0); rep++) {
        if (reuse) {
          const items = st.reads.map((i) => ({
            path: (task.working[i] as { path: string }).path,
            content_hash: version[i] as string,
            tokens: (task.working[i] as { tokens: number }).tokens,
          }));
          const plan = await contexts.plan(sidNow, items);
          const fullySent: typeof plan.send = [];
          const partial = new Set<string>();
          let sent = 0;
          for (const x of plan.send) {
            // Task-scope file content is never truncated (planAdaptive: never_truncate 'task_scope_files').
            sent += x.tokens;
            fullySent.push(x);
          }
          const refs = dropRefs ? 0 : Math.ceil(plan.reuse.length * ctxMult) * REF_TOKENS;
          stepInput += sent + refs;
          total.unnecessary += refs;
          sa.unnecessary += refs;
          total.redundant += refs;
          sa.redundant += refs;
          await contexts.commit(sidNow, fullySent);
          for (const i of st.reads)
            if (task.gold.has(i)) {
              goldUses += 1;
              if (!partial.has((task.working[i] as { path: string }).path)) goldOk += 1;
            }
          for (const i of st.reads)
            activity.push({
              schema: 'foker.budget.activity/1',
              at: new Date(0).toISOString(),
              session_id: sidNow,
              task_id: `t${task.t}`,
              agent: `foker-a${st.agent}`,
              kind: rep ? 'retry' : 'read',
              key: (task.working[i] as { path: string }).path,
              content_hash: version[i],
              tokens: (task.working[i] as { tokens: number }).tokens,
              tier: null,
              complexity: null,
              outcome: rep ? 'ok' : st.retry ? 'fail' : 'ok',
              tree_hash: null,
              independent: false,
            });
        } else {
          for (const i of st.reads) {
            const f = task.working[i] as Task['working'][number];
            const key = `${st.agent}:${f.path}`;
            const unchanged = delivered.get(key) === version[i];
            stepInput += f.tokens;
            history += f.tokens;
            if (unchanged) {
              total.unnecessary += f.tokens;
              sa.unnecessary += f.tokens;
              total.redundant += f.tokens;
              sa.redundant += f.tokens;
            }
            delivered.set(key, version[i] as string);
            if (task.gold.has(i)) {
              goldUses += 1;
              goldOk += 1; // full body delivered
            }
          }
        }
        if (rep === 1) {
          total.retries += 1;
          sa.retries += 1;
        }
      }
      // Simulated command/test-runner output of this step: identical in every configuration (hash-derived,
      // not from the PRNG). Only adaptive may cap it, and never in testing/review.
      const hb = createHash('sha1').update(`${task.t}|cmd|${si}`).digest();
      const cmdTokens = 300 + ((((hb[0] as number) << 8) | (hb[1] as number)) % 6000);
      stepInput += cap !== null ? Math.min(cmdTokens, cap) : cmdTokens;
      history += cmdTokens;
      total.cmd_tokens += cmdTokens;
      if (cap !== null && cmdTokens > cap) total.cmd_trimmed += cmdTokens - cap;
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
      const taskOut = sc.output;
      const event = {
        event_id: `bench-${cfg}-${task.t}`,
        agent: 'foker-bench',
        task_id: `t${task.t}`,
        operation_id: op,
        provider: sc.switch ? 'beta' : 'alpha',
        usage: { input: taskInput, output: taskOut, prompt_preview: SECRET },
      };
      await ledger.record(event);
      r.events += 1;
      if ((await ledger.record(event)).duplicate) r.duplicates_detected += 1;
      expectedCounted += taskInput + taskOut;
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
    const dt = performance.now() - t0;
    total.ms += dt;
    sa.ms += dt;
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
    const stored = readdirSync(join(root, BUDGET_PATHS.dir)).map((f) => {
      try {
        return readFileSync(join(root, BUDGET_PATHS.dir, f), 'utf8');
      } catch {
        return '';
      }
    });
    r.secret_exposed = stored.some((x) => x.includes(SECRET));
  } else if (limit !== null) {
    r.over_limit = Math.max(0, total.input + total.output - limit);
  }
  if (cfg === 'D') r.waste_findings = detectWaste(activity).findings.length;
  r.max_utilization = sawUtil ? maxUtil : limit ? (total.input + total.output) / limit : null;
  r.thresholds_crossed = THRESHOLDS.filter((x) => (r.max_utilization ?? 0) >= x).map((x) => x * 100);
  r.rss_mb = Math.round(process.memoryUsage().rss / 1048576);
  return r;
}

// ---- Run: A first (also sets estimates and the limit), then B..E. -----------------------------------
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
const runSet = async (fraction: number) => {
  const limit = Math.floor(A_TOTAL * fraction);
  const set: Record<Cfg, ConfigResult> = { A: await runConfig('A', limit) } as Record<Cfg, ConfigResult>;
  for (const c of CFGS.slice(1)) set[c] = await runConfig(c, limit);
  return { fraction, limit, set };
};
const main = await runSet(LIMIT_FRACTION);
const sens = await runSet(SENSITIVITY_FRACTION);

// ---- Report -----------------------------------------------------------------------------------------
const n = (x: number) => Math.round(x).toLocaleString('en-US').replaceAll(',', '.');
const pct1 = (x: number) => `${Math.round(x * 1000) / 10}%`;
const usd = (x: number) => `USD ${x.toFixed(2)}`;
const quality = (r: ConfigResult) => r.total.good / TASKS;
const goldCov = (r: ConfigResult) => (r.total.gold_uses ? r.total.gold_ok / r.total.gold_uses : 1);
const row = (label: string, f: (r: ConfigResult) => string, set = main.set) =>
  `| ${label} | ${CFGS.map((c) => f(set[c])).join(' | ')} |`;
const head = `| Métrica | ${CFGS.map((c) => NAME[c]).join(' | ')} |\n|---|${CFGS.map(() => '---:').join('|')}|`;
const goodInput = (r: ConfigResult) => (r.total.good ? r.total.input / r.total.good : 0);

const verdicts = (set: Record<Cfg, ConfigResult>) =>
  CFGS.slice(1).map((c) => {
    const r = set[c];
    const a = set.A;
    const saved = a.total.input - r.total.input;
    if (r.total.input >= a.total.input)
      return `- ${NAME[c]}: sin ahorro de contexto frente a A (calidad ${pct1(quality(r))}).`;
    if (r.total.good < a.total.good)
      return `- ${NAME[c]}: AHORRO NO VÁLIDO COMO MEJORA. Ahorra ${n(saved)} tokens de entrada (${pct1(saved / a.total.input)}) pero la calidad baja de ${pct1(quality(a))} a ${pct1(quality(r))} (${r.total.good}/${TASKS} tareas buenas; ${r.total.tasks_run}/${TASKS} ejecutadas; cobertura de contenido gold ${pct1(goldCov(r))}).`;
    return `- ${NAME[c]}: ahorra ${n(saved)} tokens de entrada (${pct1(saved / a.total.input)}) con calidad igual a A (${pct1(quality(r))}). Válido solo dentro de esta simulación.`;
  });

const res = main.set;
const md = [
  '# Token Budget benchmark (SIMULADO)',
  '',
  '> **SIMULADO. NO ES UNA MEDICIÓN DE PROVEEDOR.** No se llamó a ningún modelo ni se pagó nada. Los costes son ESTIMACIONES con precios ilustrativos, no facturación. La latencia es solo sobrecarga local de la simulación, no latencia de modelo.',
  '',
  `Semilla ${values.seed}, ${TASKS} tareas sobre ${files.length} archivos reales del repositorio; estimador \`bytes-lf/3.2@1\`. Comando: \`node scripts/bench-token-budget.ts --tasks ${TASKS} --seed ${values.seed}\`.`,
  '',
  'Las cinco configuraciones reproducen las MISMAS trazas (lecturas, ediciones, reintentos, agentes, salidas y archivos gold) frente al MISMO límite de proyecto.',
  '',
  '- **A off**: sin ledger y sin reutilización de contexto; una reanudación reconstruye todo el historial.',
  '- **B observe**: `BudgetLedger` real registra uso y reservas; nunca interviene ni reutiliza contexto.',
  '- **C advisory**: B más `planAdaptive` real en modo advisory; se cuentan avisos y no cambia el comportamiento.',
  '- **D adaptive**: decisiones reales de `planAdaptive` aplicadas (reutilización con `ContextLedger` real, descarte de referencias, tope de resultados de herramienta, escalado de reservas, reclamos solo esenciales, checkpoints). Testing y review nunca se reducen.',
  '- **E strict**: `BudgetLedger` real en modo strict; una reserva por encima del límite se rechaza y la tarea no se ejecuta.',
  '',
  '## Parámetros',
  '',
  `- Consumo total de A (entrada + salida): ${n(A_TOTAL)} tokens.`,
  `- Límite de proyecto principal: **${pct1(main.fraction)} del consumo de A = ${n(main.limit)} tokens**, calculado una sola vez a partir de A. Elegido para que el presupuesto ligue de verdad y se crucen los umbrales 60/80/90/100 %. Sensibilidad con ${pct1(sens.fraction)} = ${n(sens.limit)} tokens (más abajo).`,
  `- Precios ilustrativos ESTIMADOS: entrada USD ${PRICE.input}/Mtok, salida USD ${PRICE.output}/Mtok (no proceden de \`models.yaml\` ni de ningún proveedor).`,
  '- Estimador de reserva por tarea (idéntico en todas): esperado = 1,5 × tokens de archivos distintos leídos + salida + handoff si reanuda; conservador = coste ingenuo de A.',
  '',
  `## Comparación A–E (límite ${pct1(main.fraction)} de A)`,
  '',
  head,
  row(`Tareas ejecutadas (de ${TASKS})`, (r) => String(r.total.tasks_run)),
  row('Tareas bloqueadas (strict) / aplazadas (adaptive)', (r) => `${r.blocked} / ${r.deferred}`),
  row('Tokens de contexto/entrada', (r) => n(r.total.input)),
  row('Tokens de salida', (r) => n(r.total.output)),
  row('Lecturas redundantes (tokens)', (r) => n(r.total.redundant)),
  row('Contexto innecesario (reenvíos, reconstrucciones)', (r) => n(r.total.unnecessary)),
  row('Coste ESTIMADO (USD)', (r) => usd(costOf(r.total.input, r.total.output))),
  row('Latencia local total (ms, no es latencia de modelo)', (r) => n(r.total.ms)),
  row('Latencia local por tarea ejecutada (ms)', (r) =>
    r.total.tasks_run ? (r.total.ms / r.total.tasks_run).toFixed(2) : '0',
  ),
  row('Memoria RSS tras la configuración (MB)', (r) => String(r.rss_mb)),
  row('Salida de comandos recortada por el tope (tokens)', (r) => n(r.total.cmd_trimmed)),
  row('Reintentos', (r) => String(r.total.retries)),
  row(`Calidad funcional (tareas buenas / ${TASKS})`, (r) => `${r.total.good} (${pct1(quality(r))})`),
  row('Cobertura de contenido gold completo', (r) => pct1(goldCov(r))),
  row('Validaciones obligatorias ejecutadas', (r) => `${r.total.validations_run}/${r.total.validations_required}`),
  row('Entrada por tarea buena (tokens)', (r) => n(goodInput(r))),
  row('Intervenciones humanas (tareas que necesitan una persona)', (r) =>
    r.cfg === 'D' || r.cfg === 'E' ? String(r.interventions) : 'n/a',
  ),
  row('Reservas pendientes al final', (r) =>
    r.cfg === 'A' ? 'n/a' : `${r.pending_reservations} (${n(r.pending_tokens)} tokens)`,
  ),
  row('Sobreconsumo sobre reservas (tokens; tareas)', (r) =>
    r.cfg === 'A' ? 'n/a' : `${n(r.overrun_over_reservation)}; ${r.tasks_over_reservation}`,
  ),
  row('Sobreconsumo sobre el límite (tokens)', (r) => n(r.over_limit)),
  row('Avisos advisory/adaptive (conteo)', (r) => (r.cfg === 'C' || r.cfg === 'D' ? String(r.warnings) : 'n/a')),
  row('Aplazamientos que advisory habría hecho', (r) => (r.cfg === 'C' ? String(r.advisory_would_defer) : 'n/a')),
  row('Checkpoints solicitados', (r) => (r.cfg === 'C' || r.cfg === 'D' ? String(r.checkpoints) : 'n/a')),
  row('Utilización máxima (usado + reservado) / límite', (r) =>
    r.max_utilization === null ? 'n/a' : pct1(r.max_utilization),
  ),
  row('Umbrales cruzados (%)', (r) => (r.thresholds_crossed.length ? r.thresholds_crossed.join('/') : 'ninguno')),
  '',
  'Niveles adaptativos por paso (C advisory y D adaptive):',
  '',
  ...(['C', 'D'] as Cfg[]).map(
    (c) =>
      `- ${NAME[c]}: ${['normal', 'optimize', 'reduce', 'essential', 'paused'].map((l) => `${l} ${res[c].level_steps[l] ?? 0}`).join(', ')}.`,
  ),
  '',
  '## Calidad medida',
  '',
  'Definición: una tarea es **buena** si se ejecutó, si en cada lectura de un archivo gold el contenido VIGENTE quedó disponible completo para el agente (entregado completo, o referenciado tras una entrega completa sin cambios en la misma sesión; tras una edición debe entregarse completo otra vez) y si ejecutó su validación obligatoria (testing/review). El tope de `planAdaptive` solo recorta salida de comandos y logs (`applies_to: command_output`); el contenido de archivos del alcance de la tarea nunca se trunca. Una tarea no ejecutada no es buena.',
  '',
  ...verdicts(res),
  '',
  `Descartes de referencias, topes y reservas reducidas son hipótesis de \`planAdaptive\` (constantes sin ajustar con evidencia). Una referencia descartada se modela como si no quitara contenido de la sesión.`,
  '',
  '## Historial del hallazgo: D (antes de la corrección del tope)',
  '',
  'Una versión anterior de `planAdaptive` aplicaba `max_tool_result_tokens` también al contenido de archivos del alcance de la tarea. Con el mismo límite del 40 %, trazas de solo archivos (sin salida de comandos) y 114 archivos de corpus, D dio: 111/120 tareas ejecutadas, 9 aplazadas, 5.503.846 tokens de entrada, coste ESTIMADO USD 21,10, cobertura gold completa 83,6 %, **calidad 86/120 = 71,7 %** (24/24 validaciones). El ahorro de contexto del 63,9 % costaba 28,3 puntos de calidad y se marcó como AHORRO NO VÁLIDO. Con el 75 % la calidad era 100 %. Corrección: el tope pasa a aplicarse solo a salida de comandos y logs; esta tabla ya refleja esa corrección. Las cifras anteriores no son comparables 1:1 con las actuales porque ahora todas las configuraciones reciben además una salida de comandos simulada por paso.',
  '',
  `## Sensibilidad (límite ${pct1(sens.fraction)} de A = ${n(sens.limit)} tokens)`,
  '',
  head,
  row('Tareas ejecutadas', (r) => String(r.total.tasks_run), sens.set),
  row('Bloqueadas / aplazadas', (r) => `${r.blocked} / ${r.deferred}`, sens.set),
  row('Tokens de entrada', (r) => n(r.total.input), sens.set),
  row('Coste ESTIMADO (USD)', (r) => usd(costOf(r.total.input, r.total.output)), sens.set),
  row('Calidad (tareas buenas)', (r) => `${r.total.good} (${pct1(quality(r))})`, sens.set),
  row('Intervenciones humanas', (r) => (r.cfg === 'D' || r.cfg === 'E' ? String(r.interventions) : 'n/a'), sens.set),
  row('Sobreconsumo sobre el límite (tokens)', (r) => n(r.over_limit), sens.set),
  row(
    'Umbrales cruzados (%)',
    (r) => (r.thresholds_crossed.length ? r.thresholds_crossed.join('/') : 'ninguno'),
    sens.set,
  ),
  '',
  ...verdicts(sens.set),
  '',
  '## Contabilidad',
  '',
  ...CFGS.slice(1).map(
    (c) =>
      `- ${NAME[c]}: ${res[c].events} eventos reproducidos dos veces, ${res[c].duplicates_detected} duplicados detectados, ${res[c].duplicate_events_counted} contados de más, uso confirmado perdido ${res[c].confirmed_usage_lost}, secreto sintético expuesto: ${res[c].secret_exposed}.`,
  ),
  `- Detector de desperdicio (\`detectWaste\`) sobre la actividad de lectura de D: ${res.D.waste_findings} hallazgos; incluye lecturas servidas por referencia, por lo que no mide tokens transferidos.`,
  '',
  '## Por escenario (límite principal)',
  '',
  '| Escenario | Entrada A | Entrada B | Entrada C | Entrada D | Entrada E | Buenas A | Buenas D | Buenas E | Tareas |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...SCENARIOS.map((sc) => {
    const g = (c: Cfg) => res[c].by_scenario[sc.name] as Agg & { tasks: number };
    return `| ${sc.name} | ${n(g('A').input)} | ${n(g('B').input)} | ${n(g('C').input)} | ${n(g('D').input)} | ${n(g('E').input)} | ${g('A').good} | ${g('D').good} | ${g('E').good} | ${g('A').tasks} |`;
  }),
  '',
  '## Simulado frente a real',
  '',
  '- Nada de esto es una medición de proveedor: ninguna cifra procede de uso facturado ni de latencia de modelo.',
  '- El coste es ESTIMADO con precios ilustrativos declarados; no es facturación y no debe compararse con una factura.',
  '- La latencia es sobrecarga local de la simulación (ledger en disco incluido), no tiempo de modelo ni de red.',
  '- La memoria es el RSS del proceso del benchmark; las configuraciones se ejecutan en el mismo proceso, así que el valor es orientativo y solo crece.',
  '- La calidad es una definición operativa (contenido gold completo + validación ejecutada), no la corrección real de código producido por un modelo.',
  '- Las trazas (lecturas, ediciones, reintentos) son sintéticas sobre archivos reales; un agente real puede leer por rangos o pedir de nuevo un resultado truncado.',
  '- Las constantes de `planAdaptive` son hipótesis; un benchmark real con proveedores queda pendiente y requiere autorización.',
  '- Una tarea no ejecutada por strict o aplazada por adaptive no cuenta como ahorro: baja la calidad medida.',
  '',
].join('\n');

const json = {
  kind: 'SIMULATED',
  seed: Number(values.seed),
  tasks: TASKS,
  corpus_files: files.length,
  estimator: 'bytes-lf/3.2@1',
  prices_estimated_usd_per_mtok: PRICE,
  a_total_tokens: A_TOTAL,
  main: { fraction: main.fraction, limit: main.limit, results: main.set },
  sensitivity: { fraction: sens.fraction, limit: sens.limit, results: sens.set },
};
const slim = JSON.stringify(json, (k, v) => (k === 'per_task_input' ? undefined : v), 2);
if (values.out) writeFileSync(resolve(values.out), md);
if (values.json) writeFileSync(resolve(values.json), `${slim}\n`);
process.stdout.write(`${md}\n`);
