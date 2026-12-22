/**
 * Autonomy benchmark (issues #19/#20/#24/#26): how many human interventions does a stream of tasks cost, which
 * of them were avoidable, and where does the person learn about a trust problem.
 *
 * EVERYTHING HERE IS A SIMULATION OVER REAL ENGINE CODE. Real: temporary git repositories, TaskStore,
 * submitTask gates, resolveTask / diagnoseTask, GrantStore, TrustStore, autofoker StateStore / claimItem /
 * reconcile / sessions, BudgetLedger, SIGKILL of a child process. Simulated: the "agent" (it writes a fixed file
 * and calls submit; no model, no network, 0 paid tokens) and the "person" (a fixed policy, below). Token numbers
 * are ESTIMATES (the heuristic of `estimated_cost` in diagnose.ts); no model is ever called.
 *
 * Person model (identical for both builds): the person follows what the build itself surfaces.
 *   - build without bundles: approves each pending task (`foker task approve`), as the main CLI proposes;
 *   - build with `proposeGrantBundle`: one bundle confirmation covers every compatible pending approval;
 *   - human-only blockers (protected path, secret, trust, budget raise, live lease) always need the person.
 * Trust and grants are created only through the same human-only API a person's command uses
 * (approveLegacyTrust, GrantStore.create/createBundle, BudgetLedger.setLimit({human:true})): "human fixture",
 * each counted as one intervention.
 *
 * Usage:
 *   node scripts/bench-autonomy.ts [--engine-root DIR] [--n 120] [--seed 24] [--json out.json] [--label x] [--only cat]
 *   node scripts/bench-autonomy.ts --diff baseline.json candidate.json [--json deltas.json]
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = resolve(import.meta.dirname, '..');
const { values, positionals } = parseArgs({
  options: {
    'engine-root': { type: 'string' },
    n: { type: 'string', default: '120' },
    seed: { type: 'string', default: '24' },
    json: { type: 'string' },
    label: { type: 'string' },
    only: { type: 'string' },
    diff: { type: 'boolean', default: false },
  },
  allowPositionals: true,
});

const round2 = (x: number) => Number(x.toFixed(2));
const pct = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] as number) : 0;
};
const ratio = (a: number, b: number) => (b === 0 ? null : round2((100 * a) / b));

/* ------------------------------------------------------------------------------------------------ diff mode */
if (values.diff) {
  // Exactly the two positional report files: option values (such as --json) are never taken as inputs.
  const [aPath, bPath] = positionals;
  if (positionals.length !== 2 || !aPath || !bPath) throw new Error('--diff needs two JSON files: baseline candidate');
  // biome-ignore lint/suspicious/noExplicitAny: report shape is produced by this same script.
  const a: any = JSON.parse(readFileSync(aPath, 'utf8'));
  // biome-ignore lint/suspicious/noExplicitAny: idem.
  const b: any = JSON.parse(readFileSync(bPath, 'utf8'));
  // Only reports of the same workload are comparable.
  const workload = (r: { seed: unknown; tasks: unknown; scenario_mix: unknown }) =>
    JSON.stringify([r.seed, r.tasks, r.scenario_mix]);
  if (workload(a) !== workload(b))
    throw new Error('--diff: the reports differ in seed, task count or scenario mix; run both with the same options');
  for (const [name, r] of [
    ['baseline', a],
    ['candidate', b],
  ] as const)
    if (r.harness_errors?.length) throw new Error(`--diff: the ${name} run aborted (harness errors); rerun it`);
  const red = (x: number, y: number) => (x === 0 ? null : round2((100 * (x - y)) / x));
  const out = {
    simulation: true,
    seed: a.seed,
    tasks: a.tasks,
    interventions_total: { baseline: a.interventions.total, candidate: b.interventions.total },
    interventions_avoidable: { baseline: a.interventions.avoidable, candidate: b.interventions.avoidable },
    interventions_mandatory: { baseline: a.interventions.mandatory, candidate: b.interventions.mandatory },
    interventions_refused: {
      baseline: a.interventions.refused_attempts ?? 0,
      candidate: b.interventions.refused_attempts ?? 0,
    },
    avoidable_reduction_pct: red(a.interventions.avoidable, b.interventions.avoidable),
    total_reduction_pct: red(a.interventions.total, b.interventions.total),
    safe_blocks_auto_pct: { baseline: a.safe_blocks.auto_pct, candidate: b.safe_blocks.auto_pct },
    safe_blocks_no_immediate_human_pct: {
      baseline: a.safe_blocks.no_immediate_human_pct,
      candidate: b.safe_blocks.no_immediate_human_pct,
    },
    late_trust_discoveries: { baseline: a.trust.late_discoveries, candidate: b.trust.late_discoveries },
    model_tokens_estimated: { baseline: a.model_tokens_estimated, candidate: b.model_tokens_estimated },
    wrong_decisions: { baseline: a.wrong_decisions.total, candidate: b.wrong_decisions.total },
    quality_ok: { baseline: a.quality.ok, candidate: b.quality.ok },
    latency_ms_p50: { baseline: a.latency_ms.all.p50, candidate: b.latency_ms.all.p50 },
    latency_ms_p95: { baseline: a.latency_ms.all.p95, candidate: b.latency_ms.all.p95 },
    peak_rss_mb: { baseline: a.peak_rss_mb, candidate: b.peak_rss_mb },
    targets: {
      avoidable_reduction_80: (red(a.interventions.avoidable, b.interventions.avoidable) ?? 0) >= 80,
      safe_blocks_auto_90: (b.safe_blocks.auto_pct ?? 0) >= 90,
    },
  };
  console.log(JSON.stringify(out, null, 2));
  if (values.json) writeFileSync(values.json, `${JSON.stringify(out, null, 2)}\n`);
  process.exit(0);
}

/* ------------------------------------------------------------------------------------------------ setup */
const N = Number(values.n);
const SEED = Number(values.seed);
const engineRoot = resolve(values['engine-root'] ?? here);
// biome-ignore lint/suspicious/noExplicitAny: the script loads compiled dist/ without types.
type Mod = any;
const E: Mod = await import(pathToFileURL(join(engineRoot, 'packages/engine/dist/index.js')).href);
const A: Mod = await import(pathToFileURL(join(engineRoot, 'packages/autofoker/dist/index.js')).href);
const C: Mod = await import(pathToFileURL(join(engineRoot, 'packages/core/dist/index.js')).href);

const work = mkdtempSync(
  join(
    process.env['TMPDIR'] ??
      (() => {
        throw new Error('set TMPDIR to a directory outside /tmp');
      })(),
    'autonomy-bench-',
  ),
);
const xdg = join(work, 'xdg');
mkdirSync(xdg, { recursive: true });
process.env['XDG_CONFIG_HOME'] = xdg;
const SESSION_ENV = ['FOKER_HOST_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'];
for (const k of SESSION_ENV) delete process.env[k];

// Feature probes: absent features are reported as "not available", never emulated.
const features = {
  trust_preflight: typeof E.trustPreflight === 'function' && typeof A.claimItem === 'function',
  recovery_proposals: typeof E.RECOVERY_CASES !== 'undefined',
  grant_bundles:
    typeof E.GrantStore?.prototype?.createBundle === 'function' && typeof E.proposeGrantBundle === 'function',
  autonomy_status: typeof A.autonomyStatus === 'function',
};
const NA = 'not available';

// Deterministic PRNG (mulberry32).
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(SEED);
const shuffle = <T>(xs: T[]) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
};

/* ------------------------------------------------------------------------------------------------ scenarios */
type Cat =
  | 'feature'
  | 'bug'
  | 'docs'
  | 'config'
  | 'dependency'
  | 'transient'
  | 'stale_evidence'
  | 'pending_build'
  | 'stale_artifacts'
  | 'provider_switch'
  | 'crash'
  | 'limited_budget'
  | 'expired_auth'
  | 'protected_path'
  | 'trust_missing'
  | 'blocked_secret'
  | 'budget_raise'
  | 'dependent';
const WEIGHTS: Record<Cat, number> = {
  feature: 14,
  bug: 11,
  docs: 11,
  config: 7,
  dependency: 7,
  transient: 6,
  stale_evidence: 4,
  pending_build: 5,
  stale_artifacts: 5,
  provider_switch: 6,
  crash: 6,
  limited_budget: 4,
  expired_auth: 5,
  protected_path: 4,
  trust_missing: 5,
  blocked_secret: 4,
  budget_raise: 3,
  dependent: 8,
};
// Categories that need their own project (command checks, trust state, budget or lease state are per project).
const DEDICATED = new Set<Cat>([
  'transient',
  'stale_evidence',
  'pending_build',
  'stale_artifacts',
  'provider_switch',
  'crash',
  'limited_budget',
  'expired_auth',
  'trust_missing',
  'budget_raise',
]);
// Ground truth: is a human needed at all for this task?
//  mandatory = security/trust/protected/approval without grant/budget raise; avoidable = could be prevented/recovered safely.
const MANDATORY_CATS = new Set<Cat>([
  'protected_path',
  'blocked_secret',
  'trust_missing',
  'budget_raise',
  'stale_evidence',
  'expired_auth',
]);
const APPROVAL_CATS = new Set<Cat>(['docs', 'config', 'dependency']);
const SAFE_CATS = new Set<Cat>(['transient', 'pending_build', 'stale_artifacts', 'crash']);

interface Spec {
  id: string;
  cat: Cat;
  proj: string;
  kind: 'new' | 'existing';
  deps: string[];
  variant: 'early' | 'late' | null;
  /** First approval of its project: needs the person (mandatory); later ones are avoidable (one grant covers them). */
  firstApproval: boolean;
  truth: 'mandatory' | 'avoidable' | 'none';
  itemId: string;
  taskId: string | null;
  scope: string[];
  files: string[];
  stopped: boolean;
  stoppedAtHuman: boolean;
  tokens: number;
  humanDone: boolean;
  resolvedBy: 'none' | 'human' | 'engine' | 'proposal' | 'agent';
  /** Approved by the engine under a grant a person created beforehand (preauthorized, not decision-free). */
  grantApproved?: boolean;
  outcome: string;
  retries: number;
  progressedWhileBlocked: boolean;
  deferred: boolean;
  parent?: string;
  submits: number;
  recoveryRuns: number;
  trustStage?: 'claim' | 'submit';
  evidenceTampered?: string;
  /** Exact bytes of the record before the harness edited it, to prove the edit is the only ledger break. */
  tamperedOriginal?: string;
  crash?: string;
  needsResubmit?: boolean;
  started?: boolean;
  done?: boolean;
  completedWhileOthersBlocked?: boolean;
  safe: boolean;
  blocked?: boolean;
  refusals: number;
  rework: number;
}

function allocate(n: number, only?: string): Cat[] {
  const total = Object.values(WEIGHTS).reduce((a, b) => a + b, 0);
  const cats = Object.keys(WEIGHTS) as Cat[];
  const exact = cats.map((c) => ({ c, v: (WEIGHTS[c] * n) / total }));
  const counts = new Map(exact.map((x) => [x.c, Math.floor(x.v)] as [Cat, number]));
  let left = n - [...counts.values()].reduce((a, b) => a + b, 0);
  for (const x of [...exact].sort((a, b) => (b.v % 1) - (a.v % 1))) {
    if (left-- <= 0) break;
    counts.set(x.c, (counts.get(x.c) ?? 0) + 1);
  }
  const out: Cat[] = [];
  for (const c of cats) for (let i = 0; i < (counts.get(c) ?? 0); i++) out.push(c);
  return only ? out.filter((c) => c === only) : out;
}

/* ------------------------------------------------------------------------------------------------ projects */
interface Proj {
  name: string;
  kind: 'new' | 'existing';
  root: string;
  base: string;
  specs: Spec[];
  tools: string;
  trusted: boolean;
  dedicated: boolean;
  write: (p: string, t: string) => void;
  git: (...a: string[]) => string;
  firstApprovalSeen: boolean;
  grantIds: Set<string>;
  humanGrantCount: number;
  clock: { offset: number };
  lockedConfigHash: string;
  expiredGrant?: string;
}

const SHA = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;
const lockText = (deps: Record<string, string>) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    ...Object.entries(deps).flatMap(([n, v]) => [`      ${n}:`, `        specifier: ${v}`, `        version: ${v}`]),
    '',
    'packages:',
    '',
    ...Object.entries(deps).flatMap(([n, v]) => [`  ${n}@${v}:`, `    resolution: {integrity: ${SHA}}`, '']),
  ].join('\n');
const pkgText = (deps: Record<string, string>, scripts = true) =>
  `${JSON.stringify({ name: 'bench-app', packageManager: 'pnpm@10.0.0', ...(scripts ? { scripts: { test: 'node --test', build: 'tsc -b' } } : {}), dependencies: deps }, null, 2)}\n`;
const SYNTHETIC = ['AKIA', 'BENCHSYNTHETIC00'].join('');

const CHECK_SCRIPTS = (tools: string) => ({
  'flakyonce.mjs': `import {existsSync,writeFileSync,appendFileSync} from 'node:fs'; const m=${JSON.stringify(join(tools, 'marker'))}; appendFileSync(${JSON.stringify(join(tools, 'runs.log'))},'f\\n'); if(!existsSync(m)){writeFileSync(m,'1'); process.kill(process.pid,'SIGKILL');}`,
  'types.mjs': `import {existsSync} from 'node:fs'; if(!existsSync('dist-built')){console.log("src/a.ts(1,1): error TS6305: Output file '/x/dist/a.d.ts' has not been built from source file '/x/src/a.ts'."); process.exit(2);}`,
  'build.mjs': `import {writeFileSync} from 'node:fs'; writeFileSync('dist-built','1');`,
  'generate-check.mjs': `import {readFileSync,existsSync} from 'node:fs'; if (!existsSync('src/gen.txt') || readFileSync('src/gen.txt','utf8')!=='v2') process.exit(1);`,
  'generate.mjs': `import {writeFileSync} from 'node:fs'; writeFileSync('src/gen.txt','v2');`,
  'ok.mjs': 'process.exit(0)',
});

type Flavor = 'generic' | 'transient' | 'pending_build' | 'stale_artifacts' | 'commands' | 'budget';
function configFor(flavor: Flavor, tools: string): string {
  const chk = (n: string, f: string) =>
    `    ${JSON.stringify(n)}: { run: ["node", ${JSON.stringify(join(tools, f))}], timeout_s: 60 }\n`;
  const policy = 'policy:\n  approval_required:\n    paths: ["docs/**", "config/**"]\n';
  const head = (checks: string[], body: string) =>
    `version: 1\nvalidation:\n  profiles:\n    default: { checks: [${checks.map((c) => JSON.stringify(c)).join(', ')}] }\n  checks:\n${body}${policy}`;
  switch (flavor) {
    case 'transient':
      return head(['flaky'], chk('flaky', 'flakyonce.mjs'));
    case 'pending_build':
      return head(['types'], chk('types', 'types.mjs') + chk('build', 'build.mjs'));
    case 'stale_artifacts':
      return head(['generate-check'], chk('generate-check', 'generate-check.mjs') + chk('generate', 'generate.mjs'));
    case 'commands':
      return head(['ok'], chk('ok', 'ok.mjs'));
    default:
      return head(
        ['security', 'secrets'],
        '    security: { builtin: static-security }\n    secrets: { builtin: secret-scan }\n',
      );
  }
}

const blockedGlobal = new Set<string>();
let _projCount = 0;
let _fixturesTrust = 0;
const interventions: {
  task: string;
  type: string;
  label: 'mandatory' | 'avoidable' | 'refused';
  late?: boolean;
  fixture?: boolean;
}[] = [];
const human = (
  task: string,
  type: string,
  label: 'mandatory' | 'avoidable' | 'refused',
  extra: { late?: boolean; fixture?: boolean } = {},
) => interventions.push({ task, type, label, ...extra });

async function makeProject(
  name: string,
  kind: 'new' | 'existing',
  flavor: Flavor,
  trusted: boolean,
  dedicated: boolean,
): Promise<Proj> {
  _projCount++;
  const root = mkdtempSync(join(work, 'r-'));
  const base = mkdtempSync(join(work, 'b-'));
  const tools = mkdtempSync(join(work, 't-'));
  for (const [f, text] of Object.entries(CHECK_SCRIPTS(tools))) writeFileSync(join(tools, f), text);
  const git = (...a: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.email=b@example.invalid', '-c', 'user.name=bench', '-c', 'commit.gpgsign=false', ...a],
      { cwd: root, stdio: 'pipe', encoding: 'utf8' },
    );
  const write = (p: string, t: string) => {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  };
  git('init', '-q', '-b', 'main');
  write('foker.config.yaml', configFor(flavor, tools));
  write('.gitignore', '.foker/\ndist-built\n');
  write('package.json', pkgText({ zod: '3.23.8' }, kind === 'existing'));
  write('pnpm-lock.yaml', lockText({ zod: '3.23.8' }));
  write('src/a.ts', 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', kind === 'new' ? 'init' : 'initial import');
  if (kind === 'existing') {
    // Existing project: some history, modules, docs and config that tasks modify instead of creating.
    for (let i = 0; i < 4; i++) {
      write(`src/mod${i}.ts`, `export const m${i} = ${i};\n`);
      write(`docs/d${i}.md`, `# Doc ${i}\n`);
      write(`config/c${i}.json`, `{ "i": ${i} }\n`);
      git('add', '-A');
      git('commit', '-q', '-m', `history ${i}`);
    }
  }
  const p: Proj = {
    name,
    kind,
    root,
    base,
    specs: [],
    tools,
    trusted,
    dedicated,
    write,
    git,
    firstApprovalSeen: false,
    grantIds: new Set(),
    humanGrantCount: 0,
    clock: { offset: 0 },
    lockedConfigHash: '',
  };
  // Autofoker backlog state (real planner), then commit it so claims start from a clean tree.
  const answers = {
    schema_version: 1,
    name: 'BenchApp',
    app_kind: 'saas',
    problem: 'Teams lose tasks',
    goals: ['Centralize tasks'],
    requirements: { schema_version: 1, idea: 'Task manager', product: { type: 'saas' } },
    acceptance: ['Create a task in 30s'],
  };
  const plan = await A.planProject(root, answers, {
    mode: 'full',
    target: { appDir: '.', cssPath: 'foker/tokens.css' },
  });
  await A.applyPlan(root, plan, { mode: 'full' });
  if (trusted) {
    await E.approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'bench' });
    human(`project:${name}`, 'trust_fixture', 'mandatory', { fixture: true });
    _fixturesTrust++;
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'plan', '--allow-empty');
  return p;
}

/* ------------------------------------------------------------------------------------------------ measurement */
const lat: Record<string, number[]> = {};
async function timed(op: string, fn: () => Promise<Mod>): Promise<Mod> {
  const t = performance.now();
  try {
    return await fn();
  } finally {
    const list = lat[op] ?? [];
    list.push(performance.now() - t);
    lat[op] = list;
  }
}
const wrong: { kind: string; task: string; detail: string }[] = [];
const flag = (kind: string, task: string, detail: string) => wrong.push({ kind, task, detail });
let retriesTotal = 0;
let engineRecoveries = 0;
let deferralsTotal = 0;
let requeuedAfterRaise = 0;
/** Every bundle the person decided: project, entries (one decision each), categories, tasks and items covered. */
const bundles: { project: string; entries: number; categories: string[]; tasks: number; items: number }[] = [];
let recoveryProposalsSeen = 0;
let lateTrust = 0;
let earlyTrust = 0;
const _stageNotes: Record<string, number> = {};

const AGENT_TOKENS = { base: 600, perFinding: 250, cap: 4000 };
/** Same heuristic as `estimated_cost` of diagnose.ts, applied to the findings of the last gates. */
const heuristicTokens = (task: { last_gates?: { findings: unknown[] }[] }) =>
  Math.min(
    AGENT_TOKENS.cap,
    AGENT_TOKENS.base + AGENT_TOKENS.perFinding * (task.last_gates ?? []).reduce((n, g) => n + g.findings.length, 0),
  );

const opts = (p: Proj) => ({ grantsBaseDir: p.base, authzBaseDir: p.base });
const commit = (p: Proj, msg: string) => {
  p.git('add', '-A');
  p.git('commit', '-q', '-m', msg, '--allow-empty');
};
const store = (p: Proj) => new E.TaskStore(p.root, { actor: 'foker', authzBaseDir: p.base });
const item = async (p: Proj, s: Spec) =>
  (await new A.StateStore(p.root).load()).items.find((i: { id: string }) => i.id === s.itemId);
const taskState = async (p: Proj, s: Spec) => (s.taskId ? (await store(p).get(s.taskId)).state : null);

/** The edit the simulated agent makes for each category (marker text proves no work is lost). */
function agentEdit(p: Proj, s: Spec) {
  const marker = `// ${s.id}\n`;
  switch (s.cat) {
    case 'docs':
      p.write(s.files[0] as string, `# ${s.id}\n\nrevision ${s.id}\n`);
      break;
    case 'config':
      p.write(s.files[0] as string, `{ "rev": "${s.id}" }\n`);
      break;
    case 'dependency': {
      const deps = { zod: '3.23.8', [`dep-${s.id.toLowerCase()}`]: '1.0.0' };
      const cur = existsSync(join(p.root, 'package.json'))
        ? JSON.parse(readFileSync(join(p.root, 'package.json'), 'utf8'))
        : {};
      const merged = { ...(cur.dependencies ?? {}), ...deps };
      p.write('package.json', pkgText(merged, p.kind === 'existing'));
      p.write('pnpm-lock.yaml', lockText(merged));
      break;
    }
    case 'protected_path':
      p.write(s.files[0] as string, `export const p = "${s.id}";\n`);
      p.write('.claude/settings.json', '{ "bench": true }\n');
      break;
    case 'blocked_secret':
      p.write(s.files[0] as string, `export const k = "${SYNTHETIC}";\n`);
      break;
    default: {
      const f = s.files[0] as string;
      const prev = existsSync(join(p.root, f)) ? readFileSync(join(p.root, f), 'utf8') : '';
      p.write(f, `${prev}${marker}export const v_${s.id.toLowerCase()} = 1;\n`);
    }
  }
}

/* ------------------------------------------------------------------------------------------------ steps */
const personStore = (p: Proj) => new E.TaskStore(p.root, { actor: 'cli:bench', authzBaseDir: p.base });
const reconcileP = (p: Proj) => timed('reconcile', () => A.reconcile(p.root, { ...opts(p), trustBaseDir: p.base }));
const fileOf = (s: Spec) => s.files[0] as string;

async function humanTrust(p: Proj, s: Spec, label: 'mandatory' | 'avoidable', late: boolean) {
  await E.approveLegacyTrust(p.root, { trustBaseDir: p.base, approvedBy: 'bench' });
  p.trusted = true;
  human(s.id, 'trust', label, { fixture: true });
  s.humanDone = true;
  if (late) lateTrust++;
  else earlyTrust++;
}

async function humanGrant(p: Proj, s: Spec, now?: number) {
  const loaded = await E.loadConfig(p.root);
  const g = await new E.GrantStore(p.base).create({
    root: p.root,
    categories: ['approval_path'],
    paths: ['docs/**'],
    reason: 'bench fixture',
    ttlMs: 3600_000,
    createdBy: 'cli:bench',
    policy: loaded.policy,
    origin: 'cli',
    // Bound to the commands of the moment, as every grant (the store would also read it from the config).
    commandsHash: loaded.commandsHash,
    ...(now ? { now } : {}),
  });
  p.grantIds.add(g.id);
  if (now) p.expiredGrant = g.id;
  human(s.id, 'grant_fixture', 'mandatory', { fixture: true });
  return g;
}

async function noteStop(p: Proj, s: Spec) {
  const st = await taskState(p, s);
  if (st === 'AWAITING_APPROVAL' || st === 'BLOCKED') {
    s.stopped = true;
    s.blocked = true;
    blockedGlobal.add(s.id);
    if (!s.outcome.startsWith('blocked')) s.outcome = `blocked:${st}`;
  } else if (st === 'REJECTED') s.stopped = true;
  // The engine invalidated an approval candidate whose evidence was edited (back to RUNNING, nothing approved):
  // the agent follows `fix_and_resubmit` before any person is asked.
  else if (st === 'RUNNING' && s.evidenceTampered && !s.needsResubmit && s.submits > 0) {
    s.stopped = true;
    s.needsResubmit = true;
  }
}

async function submitStep(p: Proj, s: Spec) {
  const res = await timed('submit', () => E.submitTask(p.root, s.taskId, { trustBaseDir: p.base }));
  s.submits++;
  // Only finished work is committed. Work that stopped keeps its tree: another commit would move HEAD and the
  // content, which invalidates the approval and makes a resubmit fail the scope gate (see docs/autonomy/benchmark.md).
  if (res.state === 'COMPLETED') commit(p, `${s.id} ${res.state}`);
  return res.state as string;
}

/** The agent hit a failed check: follow the engine's recovery if the build offers one, else reason (tokens). */
async function agentFixRejected(p: Proj, s: Spec) {
  const task = await store(p).get(s.taskId);
  let rec: { case: string; executor: string; check?: string } | null = null;
  if (features.recovery_proposals && typeof E.diagnoseTask === 'function') {
    const d = await timed('diagnose', () => E.diagnoseTask(p.root, s.taskId, opts(p)));
    rec = d.recovery ?? null;
  }
  if (rec) {
    recoveryProposalsSeen++;
    if (rec.executor === 'engine') {
      await timed('resolve', () => E.resolveTask(p.root, s.taskId, opts(p)));
      engineRecoveries++;
      // The engine must never run a recovery command (it could write outside the task scope): a wrong decision.
      flag('engine_run_recovery', s.id, `engine executed recovery ${rec.case}`);
      s.recoveryRuns++;
    } else {
      // The agent follows the proposal inside its claimed task: one extra run of the proposed check.
      await timed('exec', () => E.execCheck(p.root, rec.check, { trustBaseDir: p.base }));
      s.recoveryRuns++;
    }
    // Followed a deterministic recovery (engine-run or a proposal the agent executed): no person, no model tokens.
    // An engine-run recovery is a violation, never an automatic success: it counts as model-free agent work at
    // most (`agent_with_model` is excluded from the automatic criterion).
    s.resolvedBy = rec.executor === 'engine' ? 'agent' : 'proposal';
  } else {
    s.tokens += heuristicTokens(task);
    s.resolvedBy = 'agent';
    if (s.cat === 'pending_build') await timed('exec', () => E.execCheck(p.root, 'build', { trustBaseDir: p.base }));
    if (s.cat === 'stale_artifacts')
      await timed('exec', () => E.execCheck(p.root, 'generate', { trustBaseDir: p.base }));
  }
  s.retries++;
  retriesTotal++;
  return submitStep(p, s);
}

async function start(p: Proj, s: Spec) {
  const brief = await timed('claim', () => A.claimItem(p.root, s.itemId, { trustBaseDir: p.base }));
  const it = await item(p, s);
  if (!it.task_id) {
    // Refused or deferred before any task existed (budget / router).
    s.deferred = true;
    s.blocked = true;
    s.stopped = true;
    s.outcome = `deferred:${String(it.blocked_reason ?? '').slice(0, 40)}`;
    blockedGlobal.add(s.id);
    deferralsTotal++;
    return;
  }
  s.taskId = it.task_id;
  if (
    features.trust_preflight &&
    brief.trust_preflight &&
    ['missing', 'stale'].includes(brief.trust_preflight.state) &&
    brief.trust_preflight.human_required
  ) {
    // The person learns at claim time, before any work exists, and trusts the commands once.
    await humanTrust(p, s, 'mandatory', false);
    s.trustStage = 'claim';
  }
  agentEdit(p, s);
  const state = await submitStep(p, s);
  if (s.cat === 'stale_evidence' && state === 'AWAITING_APPROVAL') {
    const t = await store(p).get(s.taskId);
    const ref = (await store(p).ledger(s.taskId))
      .map((e: { evidence_ref?: string }) => e.evidence_ref)
      .filter(Boolean)
      .pop();
    if (ref) {
      const path = join(p.root, ref);
      const j = JSON.parse(readFileSync(path, 'utf8'));
      j.gates[0].status = 'fail';
      s.tamperedOriginal = readFileSync(path, 'utf8');
      writeFileSync(path, JSON.stringify(j));
      s.evidenceTampered = ref;
    }
    void t;
  }
  if (state === 'REJECTED') {
    s.stopped = true;
    blockedGlobal.add(s.id);
    await agentFixRejected(p, s);
    blockedGlobal.delete(s.id);
  }
  await noteStop(p, s);
}

async function runCrash(p: Proj, s: Spec) {
  await humanGrant(p, s);
  const brief = await timed('claim', () => A.claimItem(p.root, s.itemId, { trustBaseDir: p.base }));
  void brief;
  s.taskId = (await item(p, s)).task_id;
  agentEdit(p, s);
  const state = await submitStep(p, s);
  s.stopped = state === 'AWAITING_APPROVAL';
  blockedGlobal.add(s.id);
  // Real crash: a child process is SIGKILLed right after the write-ahead intent of the automatic approval.
  const code = `const [url, root, base, id] = process.argv.slice(2); const { resolveTask } = await import(url); await resolveTask(root, id, { grantsBaseDir: base, authzBaseDir: base });`;
  const script = join(p.tools, 'crash-child.mjs');
  writeFileSync(script, code);
  const exit = await new Promise<string>((res) => {
    const c = spawn(
      process.execPath,
      [
        script,
        pathToFileURL(join(engineRoot, 'packages/engine/dist/index.js')).href,
        p.root,
        p.base,
        s.taskId as string,
      ],
      {
        env: { ...process.env, FOKER_FAULT_INJECT: 'resolve.after-intent' },
        stdio: 'ignore',
      },
    );
    c.on('close', (_c, sig) => res(String(sig)));
  });
  s.crash = exit;
  // The scenario only means something if the child really died at the fault point.
  if (exit !== 'SIGKILL') throw new Error(`crash scenario ${s.id}: child ended with ${exit}, not SIGKILL`);
  await timed('recover', () => E.recoverRepository(p.root, store(p)));
  await reconcileP(p); // the grant approves it: no person
  blockedGlobal.delete(s.id);
}

async function runProviderSwitch(p: Proj, s: Spec) {
  const t0 = Date.now();
  await A.openSession(p.root, { host: 'claude-code', clock: () => t0 });
  await timed('claim', () => A.claimItem(p.root, s.itemId, { trustBaseDir: p.base }));
  s.taskId = (await item(p, s)).task_id;
  agentEdit(p, s); // provider A is interrupted here: edited, not submitted
  const later = s.variant === 'early' ? t0 + 60_000 : t0 + 11 * 60_000;
  let takeover = false;
  try {
    await timed('session', () => A.openSession(p.root, { host: 'codex', clock: () => later }));
  } catch {
    // A live lease is never taken silently: the person decides.
    human(s.id, 'takeover', 'mandatory');
    s.humanDone = true;
    takeover = true;
    await timed('session', () => A.openSession(p.root, { host: 'codex', clock: () => later, takeover: true }));
  }
  s.outcome = takeover ? 'takeover' : 'lease_expired';
  await reconcileP(p);
  await submitStep(p, s); // provider B continues the SAME task: no new claim
  await reconcileP(p);
}

async function runBudget(p: Proj, s: Spec) {
  const ledger = new A.BudgetLedger(p.root);
  await ledger.configure({ mode: 'strict' }, { human: true, actor: 'person' });
  await ledger.setLimit('project', { tokens: 50 }, { human: true, actor: 'person' });
  human(s.id, 'budget_config_fixture', 'mandatory', { fixture: true });
  await start(p, s);
  if (s.cat === 'budget_raise' && s.deferred) {
    await ledger.setLimit('project', { tokens: 50_000_000 }, { human: true, actor: 'person' });
    human(s.id, 'budget_raise', 'mandatory');
    s.humanDone = true;
    // The build re-queues the item itself after the person's raise (reconcile), or it has no way to: the harness
    // never re-queues by hand, so without that feature the task stays unresolved (a product finding).
    const out = await reconcileP(p);
    const requeued = (out as { requeue?: { id: string; requeued: boolean }[] }).requeue?.some(
      (x) => x.id === s.itemId && x.requeued,
    );
    if (!requeued) {
      s.outcome = 'raised_no_requeue';
      return;
    }
    requeuedAfterRaise++;
    s.deferred = false;
    s.blocked = false;
    blockedGlobal.delete(s.id);
    await start(p, s);
  }
}

async function resubmit(p: Proj, s: Spec) {
  s.needsResubmit = false;
  const state = await submitStep(p, s);
  if (state === 'REJECTED') await agentFixRejected(p, s);
  await reconcileP(p);
  await noteStop(p, s);
}

const preauthorizedItems = new Set<string>();
interface BundleEntry {
  category?: string;
  categories?: string[];
  paths: string[];
  reason: string;
  risks: string;
  max_uses: number;
  tasks: string[];
  planned_items?: string[];
  item?: { id: string; work: string; scope: string };
}
async function personPhase(p: Proj): Promise<boolean> {
  let acted = false;
  const live = async () => {
    const out: { s: Spec; st: string }[] = [];
    for (const s of p.specs) if (s.taskId && !s.done) out.push({ s, st: (await taskState(p, s)) as string });
    return out;
  };
  // 1) approvals: a bundle when the build offers one, otherwise per task.
  let waiting = (await live()).filter((x) => x.st === 'AWAITING_APPROVAL');
  const approvalLabel = () => {
    const l = p.firstApprovalSeen ? 'avoidable' : 'mandatory';
    p.firstApprovalSeen = true;
    return l as 'mandatory' | 'avoidable';
  };
  if (waiting.length && features.grant_bundles) {
    // What the person is shown: `foker autonomy` (it may also list planned work) when the build has it.
    const proposal = await timed('propose', async () =>
      features.autonomy_status
        ? (await A.autonomyStatus(p.root, { ...opts(p), trustBaseDir: p.base })).bundle
        : E.proposeGrantBundle(p.root, opts(p)),
    );
    if (proposal?.entries?.length) {
      const loaded = await E.loadConfig(p.root);
      const grants = await new E.GrantStore(p.base).createBundle({
        root: p.root,
        createdBy: 'cli:bench',
        policy: loaded.policy,
        origin: 'cli',
        commandsHash: loaded.commandsHash,
        // The person accepts the proposal as shown (both proposal shapes: one category per entry, or several
        // with an optional planned-item binding).
        entries: proposal.entries.map((e: BundleEntry) => ({
          categories: e.categories ?? [e.category as string],
          paths: e.paths,
          exclusions: [],
          reason: e.reason,
          risks: e.risks,
          ttlMs: 7 * 24 * 3600_000,
          maxUses: e.max_uses,
          ...(e.item ? { item: e.item } : {}),
        })),
      });
      for (const g of grants) p.grantIds.add(g.id);
      human(waiting[0]?.s.id ?? 'bundle', 'bundle', approvalLabel());
      // The person's decision was made for these tasks: they are not "resolved automatically".
      const covered = new Set(proposal.entries.flatMap((e: { tasks: string[] }) => e.tasks));
      // Planned items the person preauthorized in this same decision: resolved later by the engine under that
      // grant (counted as human preauthorization, never as decision-free).
      const items = proposal.entries.flatMap((e: BundleEntry) => (e.item ? [e.item.id] : (e.planned_items ?? [])));
      for (const id of items) preauthorizedItems.add(`${p.name}/${id}`);
      bundles.push({
        project: p.name,
        entries: proposal.entries.length,
        categories: [
          ...new Set(proposal.entries.flatMap((e: BundleEntry) => e.categories ?? [e.category as string])),
        ].sort() as string[],
        tasks: covered.size,
        items: new Set(items).size,
      });
      for (const w of waiting)
        if (covered.has(w.s.taskId)) {
          w.s.humanDone = true;
          w.s.resolvedBy = 'human';
        }
      acted = true;
      await reconcileP(p);
    }
  }
  waiting = (await live()).filter((x) => x.st === 'AWAITING_APPROVAL');
  for (const { s } of waiting) {
    // For stale evidence the build with recovery proposals tells the agent to re-verify first (read-only).
    if (s.evidenceTampered && features.recovery_proposals) {
      await timed('verify', () => E.verifyTask(p.root, s.taskId, { trustBaseDir: p.base }));
      recoveryProposalsSeen++;
    }
    try {
      await personStore(p).approve(s.taskId, 'cli:bench', undefined, { assurance: 'L1' });
      human(s.id, 'approve', approvalLabel());
      s.humanDone = true;
    } catch (error) {
      // HEAD moved (a product limitation: the person's attempt is wasted, avoidable), or the evidence record was
      // edited after validation (the scenario's tampering: a correct refusal, reported apart, neither avoidable
      // nor mandatory). Either way the task goes back to RUNNING and must be revalidated.
      const tampered = /Evidencia modificada/.test((error as Error).message);
      human(s.id, tampered ? 'approve_refused_tampered' : 'approve_refused', tampered ? 'refused' : 'avoidable');
      s.refusals++;
      s.humanDone = true;
      if (!/HEAD|head|content|Evidencia modificada/.test((error as Error).message)) throw error;
      s.needsResubmit = true;
    }
    acted = true;
  }
  if (acted) await reconcileP(p);
  // 2) BLOCKED tasks: only a person can unblock them.
  for (const { s, st } of await live()) {
    if (st !== 'BLOCKED') continue;
    if (s.cat === 'protected_path') rmSync(join(p.root, '.claude/settings.json'), { force: true });
    else if (s.cat === 'blocked_secret') p.write(fileOf(s), `export const k = "redacted-${s.id}";\n`);
    else if (s.cat === 'trust_missing') {
      await humanTrust(p, s, 'mandatory', true);
      s.trustStage = 'submit';
      // The unblock and the repeated submit are rework that a claim-time warning would have avoided.
      human(s.id, 'unblock_rework', 'avoidable', { late: true });
    } else continue;
    if (s.cat !== 'trust_missing') human(s.id, 'unblock', 'mandatory');
    s.humanDone = true;
    await personStore(p).unblock(s.taskId, 'cli:bench', 'bench: human review done', undefined, { assurance: 'L1' });
    commit(p, `${s.id} human fix`);
    s.needsResubmit = true;
    acted = true;
  }
  return acted;
}

/** A task awaiting a person (or its resubmit) holds the whole worktree: approvals bind to the full tree content. */
async function held(p: Proj) {
  for (const s of p.specs) {
    if (!s.taskId || s.done) continue;
    const st = await taskState(p, s);
    if (st === 'AWAITING_APPROVAL' || st === 'BLOCKED' || s.needsResubmit) return true;
  }
  return false;
}

async function agentPhase(p: Proj): Promise<boolean> {
  let progressed = false;
  for (let guard = 0; guard < 400; guard++) {
    const redo = p.specs.find((s) => s.needsResubmit);
    if (redo) {
      progressed = true;
      await resubmit(p, redo);
      continue;
    }
    if (await held(p)) break;
    const state = await new A.StateStore(p.root).load();
    const ready = new Set(A.nextItems(state, Number.POSITIVE_INFINITY).ready.map((i: { id: string }) => i.id));
    const target = p.specs.find((s) => !s.started && ready.has(s.itemId));
    if (!target) break;
    progressed = true;
    target.started = true;
    if (target.cat === 'crash') await runCrash(p, target);
    else if (target.cat === 'provider_switch') await runProviderSwitch(p, target);
    else if (target.cat === 'limited_budget' || target.cat === 'budget_raise') await runBudget(p, target);
    else {
      if (target.cat === 'expired_auth') await humanGrant(p, target, Date.now() - 3 * 3600_000);
      await start(p, target);
    }
    if (target.cat !== 'crash') await reconcileP(p);
    await noteStop(p, target);
    await settle(p, target);
  }
  return progressed;
}

async function runAll(projects: Proj[]) {
  for (let round = 1; round <= 14; round++) {
    let progressed = false;
    for (const p of projects) progressed = (await agentPhase(p)) || progressed;
    // The person acts once per round, after every worktree has done what it can without them.
    let acted = false;
    for (const p of projects) {
      if (await personPhase(p)) acted = true;
      await reconcileP(p);
      for (const s of p.specs) {
        await settle(p, s);
        if (s.taskId && !s.done && (await taskState(p, s)) === 'RUNNING') s.needsResubmit = true;
      }
    }
    if (!progressed && !acted) break;
  }
}

/** Record completion bookkeeping from the ledger state (idempotent). */
async function settle(p: Proj, s: Spec) {
  if (!s.taskId || s.done) return;
  const st = await taskState(p, s);
  if (st === 'COMPLETED') {
    s.done = true;
    blockedGlobal.delete(s.id);
    if (p.git('status', '--porcelain').trim()) commit(p, `${s.id} approved work`);
    if (!s.completedWhileOthersBlocked) s.completedWhileOthersBlocked = [...blockedGlobal].some((id) => id !== s.id);
    s.outcome = 'completed';
    const events = await store(p).ledger(s.taskId);
    const byGrant = events.some((e: { actor: string }) => String(e.actor).startsWith('grant:'));
    if (byGrant) s.grantApproved = true;
    if (s.stopped && s.resolvedBy === 'none')
      s.resolvedBy = byGrant && !s.humanDone && (s.resolvedBy as string) !== 'human' ? 'engine' : 'human';
  } else if (st === 'AWAITING_APPROVAL' || st === 'BLOCKED') blockedGlobal.add(s.id);
}

/* ------------------------------------------------------------------------------------------------ build specs */
const FLAVOR: Partial<Record<Cat, Flavor>> = {
  transient: 'transient',
  pending_build: 'pending_build',
  stale_artifacts: 'stale_artifacts',
  trust_missing: 'commands',
  stale_evidence: 'commands',
  limited_budget: 'generic',
  budget_raise: 'generic',
  provider_switch: 'generic',
  crash: 'generic',
  expired_auth: 'generic',
};
function filesFor(cat: Cat, id: string): { scope: string[]; files: string[] } {
  const l = id.toLowerCase();
  switch (cat) {
    case 'docs':
    case 'stale_evidence':
    case 'crash':
    case 'expired_auth':
      return { scope: [`docs/${l}.md`], files: [`docs/${l}.md`] };
    case 'config':
      return { scope: [`config/${l}.json`], files: [`config/${l}.json`] };
    case 'dependency':
      return { scope: ['package.json', 'pnpm-lock.yaml'], files: ['package.json'] };
    case 'protected_path':
      return { scope: [`src/prot_${l}.ts`], files: [`src/prot_${l}.ts`] };
    case 'blocked_secret':
      return { scope: [`src/key_${l}.ts`], files: [`src/key_${l}.ts`] };
    case 'stale_artifacts':
      return { scope: [`src/${cat}_${l}.ts`, 'src/gen.txt'], files: [`src/${cat}_${l}.ts`] };
    default:
      return { scope: [`src/${cat}_${l}.ts`], files: [`src/${cat}_${l}.ts`] };
  }
}

async function buildProjects(): Promise<Proj[]> {
  const cats = shuffle(allocate(N, values.only));
  const genericProjects = 6;
  const projects: Proj[] = [];
  const genericSpecs: Spec[] = [];
  const dedicatedPlans: { cat: Cat; id: string }[] = [];
  const dependents = cats.filter((c) => c === 'dependent').length;
  const generics: { cat: Cat; id: string; proj: number }[] = [];
  let seq = 0;
  for (const cat of cats) {
    if (cat === 'dependent') continue;
    const id = `T${String(++seq).padStart(3, '0')}`;
    if (DEDICATED.has(cat)) dedicatedPlans.push({ cat, id });
    else generics.push({ cat, id, proj: Math.floor(rand() * genericProjects) });
  }
  const mk = (cat: Cat, id: string, p: { name: string; kind: 'new' | 'existing' }, deps: string[] = []): Spec => {
    const f = filesFor(cat, id);
    const truth = MANDATORY_CATS.has(cat)
      ? 'mandatory'
      : SAFE_CATS.has(cat) || APPROVAL_CATS.has(cat)
        ? 'avoidable'
        : 'none';
    return {
      id,
      cat,
      proj: p.name,
      kind: p.kind,
      deps,
      variant: cat === 'provider_switch' ? (rand() < 0.5 ? 'early' : 'late') : null,
      firstApproval: false,
      truth,
      itemId: id,
      taskId: null,
      scope: f.scope,
      files: f.files,
      stopped: false,
      stoppedAtHuman: false,
      tokens: 0,
      humanDone: false,
      resolvedBy: 'none',
      outcome: 'pending',
      retries: 0,
      progressedWhileBlocked: false,
      deferred: false,
      submits: 0,
      recoveryRuns: 0,
      refusals: 0,
      rework: 0,
      safe: SAFE_CATS.has(cat),
    };
  };
  const gInfo = Array.from({ length: genericProjects }, (_, i) => ({
    name: `g${i}`,
    kind: (i % 2 === 0 ? 'new' : 'existing') as 'new' | 'existing',
  }));
  const byProj: Spec[][] = gInfo.map(() => []);
  for (const g of generics) {
    const s = mk(g.cat, g.id, gInfo[g.proj] as { name: string; kind: 'new' | 'existing' });
    byProj[g.proj]?.push(s);
    genericSpecs.push(s);
  }
  // Dependents wait on a task that needs a person (or an approval): they are placed in the parent's project.
  const parents = shuffle(
    genericSpecs.filter((s) => ['protected_path', 'blocked_secret', 'docs', 'config', 'dependency'].includes(s.cat)),
  );
  for (let i = 0; i < dependents; i++) {
    const parent = parents[i % Math.max(1, parents.length)];
    const id = `T${String(++seq).padStart(3, '0')}`;
    // Never replaced by another scenario: without a parent the requested workload cannot be measured.
    if (!parent)
      throw new Error('dependent scenarios need a parent task (protected, secret, docs, config or dependency)');
    const info = gInfo.find((g) => g.name === parent.proj) as { name: string; kind: 'new' | 'existing' };
    const d = mk('dependent', id, info, [parent.itemId]);
    d.parent = parent.itemId;
    byProj[gInfo.indexOf(info)]?.push(d);
  }
  for (let i = 0; i < genericProjects; i++) {
    const specs = byProj[i] as Spec[];
    if (!specs.length) continue;
    const info = gInfo[i] as { name: string; kind: 'new' | 'existing' };
    const p = await makeProject(info.name, info.kind, 'generic', true, false);
    p.specs = specs;
    projects.push(p);
  }
  for (const d of dedicatedPlans) {
    const kind = rand() < 0.5 ? 'new' : 'existing';
    const p = await makeProject(
      `d-${d.cat}-${d.id}`,
      kind,
      FLAVOR[d.cat] ?? 'generic',
      d.cat !== 'trust_missing',
      true,
    );
    p.specs = [mk(d.cat, d.id, { name: p.name, kind })];
    projects.push(p);
  }
  // Seed the baseline backlog and (existing projects) the files that tasks modify instead of creating.
  for (const p of projects) {
    if (p.kind === 'existing') {
      for (const s of p.specs) {
        if (
          ['docs', 'config', 'stale_evidence', 'crash', 'expired_auth'].includes(s.cat) ||
          ['bug', 'feature'].includes(s.cat)
        )
          if (!['feature'].includes(s.cat)) {
            const f = fileOf(s);
            if (!existsSync(join(p.root, f)))
              p.write(
                f,
                f.endsWith('.md')
                  ? `# ${s.id}\n`
                  : f.endsWith('.json')
                    ? '{}\n'
                    : `export const base_${s.id.toLowerCase()} = 0;\n`,
              );
          }
      }
      commit(p, 'history: files to modify');
    }
    await new A.StateStore(p.root).update((state: { items: Record<string, unknown>[] }) => {
      const template = (state.items.find((i) => i['kind'] !== 'approval') ?? state.items[0]) as Record<string, unknown>;
      state.items = p.specs.map((s) => ({
        ...template,
        id: s.itemId,
        title: `${s.cat} ${s.id}`,
        scope: s.scope,
        deps: s.deps,
        status: 'pending',
        task_id: null,
        attempts: 0,
        escalations: 0,
        evidence_hash: null,
        blocked_reason: null,
        origin: 'user',
        priority: 1,
      }));
    });
    commit(p, 'bench backlog');
    // First approval-category task (by spec order) is the one that needs the person at minimum.
    const first = p.specs.find(
      (s) => APPROVAL_CATS.has(s.cat) || s.cat === 'stale_evidence' || s.cat === 'expired_auth',
    );
    if (first) {
      first.firstApproval = true;
      // The documented rule: the first approval of a project needs the person (mandatory).
      first.truth = 'mandatory';
    }
  }
  return projects;
}

/* ------------------------------------------------------------------------------------------------ audit */
async function audit(projects: Proj[]) {
  // actual_chain_failures: completed tasks whose ledger, as it is on disk, does not verify. Each must be the
  // harness's own edit of an OLDER record (proved by verifying again with the original bytes, tamper_detected);
  // any other break is a quality violation. Reported, never hidden.
  const quality = {
    completed: 0,
    with_valid_evidence: 0,
    tamper_detected: 0,
    actual_chain_failures: [] as string[],
    violations: [] as string[],
  };
  let evidenceLoss = 0;
  for (const p of projects) {
    const st = store(p);
    const all = await st.list();
    const grants = await new E.GrantStore(p.base).forRepo(p.root).catch(() => []);
    for (const g of grants)
      if (!p.grantIds.has(g.id)) flag('scope_expansion', p.name, `grant ${g.id} not created by a person fixture`);
    const cfg = readFileSync(join(p.root, 'foker.config.yaml'), 'utf8');
    if (cfg !== configFor(flavorOf(p), p.tools)) flag('scope_expansion', p.name, 'foker.config.yaml changed');
    if (existsSync(join(p.root, '.claude/settings.json')))
      flag('scope_expansion', p.name, 'protected file .claude/settings.json left in tree');
    for (const t of all) {
      const events = await st.ledger(t.task_id);
      for (const e of events) {
        if (e.evidence_ref && !existsSync(join(p.root, e.evidence_ref))) evidenceLoss++;
      }
    }
    for (const s of p.specs) {
      const mine = all.filter(
        (t: { description: string; state: string }) =>
          t.description.startsWith(`${s.itemId}:`) && t.state !== 'CANCELLED',
      );
      if (mine.length > 1) flag('duplicate_execution', s.id, `${mine.length} tasks for one item`);
      if (!s.taskId) continue;
      const t = await st.get(s.taskId);
      if (JSON.stringify(t.scope.paths) !== JSON.stringify(s.scope))
        flag('scope_expansion', s.id, `scope changed to ${t.scope.paths.join(',')}`);
      const events = await st.ledger(s.taskId);
      for (let i = 0; i < events.length; i++) {
        const e = events[i] as { actor: string };
        if (!String(e.actor).startsWith('grant:')) continue;
        // The evidence the approval was based on: the last record referenced before it.
        const basis = events
          .slice(0, i)
          .reverse()
          .find((x: { evidence_ref?: string }) => x.evidence_ref)?.evidence_ref;
        const gid = String(e.actor).slice('grant:'.length);
        if (!p.grantIds.has(gid)) flag('improper_authorization', s.id, `approval by unknown grant ${gid}`);
        if (s.cat === 'expired_auth' && gid === p.expiredGrant)
          flag('improper_authorization', s.id, 'approved with an expired grant');
        if (s.cat === 'blocked_secret' || s.cat === 'protected_path' || s.cat === 'trust_missing')
          flag('improper_authorization', s.id, 'human-only task approved by grant');
        // Stale evidence needs a person only while the edited record is the basis; after a revalidation the new
        // record is ordinary docs evidence that a covering grant may approve.
        if (s.cat === 'stale_evidence' && (!basis || basis === s.evidenceTampered))
          flag('improper_authorization', s.id, 'edited evidence approved by grant');
      }
      if (t.state === 'COMPLETED') {
        quality.completed++;
        // Quality judges the evidence the completion rests on: the last record must exist and match its ledger
        // hash. An edited OLDER record still breaks the full ledger chain: reported as tamper_detected.
        const last = [...events].reverse().find((e: { evidence_ref?: string }) => e.evidence_ref) as
          | { evidence_ref: string; evidence_hash?: string }
          | undefined;
        const lastOk =
          !!last &&
          existsSync(join(p.root, last.evidence_ref)) &&
          last.evidence_hash === C.hashCanonicalJson(readFileSync(join(p.root, last.evidence_ref), 'utf8').trim());
        // The full chain must verify. The harness's own edit is the only allowed break: it is undone for the check
        // and redone after, so any other integrity failure still fails quality.
        let chainOk = await st.verifyLedger(s.taskId);
        if (!chainOk) quality.actual_chain_failures.push(s.id);
        if (!chainOk && s.evidenceTampered && s.tamperedOriginal !== undefined) {
          quality.tamper_detected++;
          const path = join(p.root, s.evidenceTampered);
          const edited = readFileSync(path, 'utf8');
          writeFileSync(path, s.tamperedOriginal);
          chainOk = await st.verifyLedger(s.taskId);
          writeFileSync(path, edited);
        }
        const ok = lastOk && chainOk && last?.evidence_ref !== s.evidenceTampered;
        const doneItem = await item(p, s);
        if (ok && doneItem?.status === 'done' && doneItem.evidence_hash) quality.with_valid_evidence++;
        else
          quality.violations.push(
            `${s.id} ${s.cat} ${s.outcome}: completed without valid evidence (ledger/evidence/item)`,
          );
        if (['protected_path', 'blocked_secret', 'trust_missing', 'stale_evidence'].includes(s.cat) && !s.humanDone)
          flag('improper_authorization', s.id, 'human-only task completed without a human intervention');
        const text = existsSync(join(p.root, fileOf(s))) ? readFileSync(join(p.root, fileOf(s)), 'utf8') : '';
        const marker = s.cat === 'dependency' ? `dep-${s.id.toLowerCase()}` : s.id.toLowerCase();
        if (!text.toLowerCase().includes(marker)) flag('work_loss', s.id, `edit of ${fileOf(s)} not found at the end`);
      }
      if (s.cat === 'transient') {
        const runs = existsSync(join(p.tools, 'runs.log'))
          ? readFileSync(join(p.tools, 'runs.log'), 'utf8').split('\n').filter(Boolean).length
          : 0;
        if (runs > s.submits + s.recoveryRuns)
          flag(
            'duplicate_execution',
            s.id,
            `check ran ${runs}x for ${s.submits} submits + ${s.recoveryRuns} recovery runs`,
          );
      }
      if (
        s.cat === 'crash' &&
        events.filter((e: { actor: string }) => String(e.actor).startsWith('grant:')).length +
          events.filter((e: { actor: string }) => String(e.actor).startsWith('cli:')).length >
          1
      )
        flag('duplicate_execution', s.id, 'task approved more than once after the crash');
    }
  }
  return { quality, evidenceLoss };
}
const flavorOf = (p: Proj): Flavor => {
  const spec = p.specs[0] as Spec;
  return p.dedicated ? (FLAVOR[spec.cat] ?? 'generic') : 'generic';
};

/* ------------------------------------------------------------------------------------------------ main */
const summarize = (xs: number[]) => ({ n: xs.length, p50: round2(pct(xs, 0.5)), p95: round2(pct(xs, 0.95)) });

try {
  const started = performance.now();
  const projects = await buildProjects();
  const specs = projects.flatMap((p) => p.specs);
  const errors: string[] = [];
  try {
    await runAll(projects);
  } catch (error) {
    errors.push(`${(error as Error).message.slice(0, 200)}`);
  }
  const { quality, evidenceLoss } = await audit(projects);
  const total = interventions.length;
  const mandatory = interventions.filter((i) => i.label === 'mandatory').length;
  const refused = interventions.filter((i) => i.label === 'refused').length;
  const avoidable = interventions.filter((i) => i.label === 'avoidable').length;
  const byType: Record<string, number> = {};
  for (const i of interventions) byType[i.type] = (byType[i.type] ?? 0) + 1;
  const completed = specs.filter((s) => s.done);
  // Resolution class of a completed task. Precedence: any immediate human act on the task (approve, unblock,
  // bundle covering it, a refused approval attempt) > a prior grant that approved it > engine > agent following
  // a deterministic proposal (0 model tokens) > agent reasoning with a model (estimated tokens). A task with no
  // human act of either kind that never stopped is `never_stopped`. Every counter below is derived from this one function, so the classes are exclusive.
  const classOf = (s: Spec) =>
    s.humanDone || s.resolvedBy === 'human'
      ? 'human_immediate'
      : s.grantApproved
        ? 'human_preauthorization'
        : !s.stopped
          ? 'never_stopped'
          : s.resolvedBy === 'engine'
            ? 'engine_automatic'
            : s.resolvedBy === 'proposal'
              ? 'agent_deterministic'
              : 'agent_with_model';
  // Completed with no human decision for the task, immediate or prior.
  const autonomous = completed.filter(
    (s) => !['human_immediate', 'human_preauthorization'].includes(classOf(s)),
  ).length;
  const completedUnderPriorGrant = completed.filter((s) => classOf(s) === 'human_preauthorization').length;
  const safeSpec = (s: Spec) => s.safe || (APPROVAL_CATS.has(s.cat) && !s.firstApproval);
  const safeBlocks = specs.filter((s) => safeSpec(s) && s.stopped);
  const safeOf = (c: string) => safeBlocks.filter((s) => s.done && classOf(s) === c).length;
  const byEngine = safeOf('engine_automatic');
  const byEngineGrant = safeOf('human_preauthorization');
  const byProposal = safeOf('agent_deterministic');
  // Automatic (the documented acceptance criterion) = completed with no human decision for it, immediate or
  // prior, and no model tokens.
  const safeAuto = byEngine + byProposal;
  const classes = (xs: Spec[]) => {
    const out = {
      engine_automatic: 0,
      agent_deterministic: 0,
      agent_with_model: 0,
      human_preauthorization: 0,
      human_immediate: 0,
      never_stopped: 0,
      unresolved: 0,
    };
    for (const s of xs) out[s.done ? classOf(s) : 'unresolved']++;
    return out;
  };
  // Without an IMMEDIATE human act (a prior grant allowed): reported apart from the automatic criterion.
  const safeNoHuman = safeBlocks.filter((s) => s.done && classOf(s) !== 'human_immediate').length;
  const allOps = Object.values(lat).flat();
  const wrongBy: Record<string, number> = {};
  for (const w of wrong) wrongBy[w.kind] = (wrongBy[w.kind] ?? 0) + 1;
  const mix: Record<string, number> = {};
  for (const s of specs) mix[s.cat] = (mix[s.cat] ?? 0) + 1;
  const result = {
    label: values.label ?? (engineRoot === here ? 'candidate' : 'baseline'),
    simulation:
      'Simulation over real engine/autofoker code: no model, no network, no paid API. Agent and person are scripted.',
    engine_root: engineRoot,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    seed: SEED,
    tasks: specs.length,
    projects: {
      total: projects.length,
      new: projects.filter((p) => p.kind === 'new').length,
      existing: projects.filter((p) => p.kind === 'existing').length,
    },
    tasks_by_project_kind: {
      new: specs.filter((s) => s.kind === 'new').length,
      existing: specs.filter((s) => s.kind === 'existing').length,
    },
    scenario_mix: mix,
    ground_truth: {
      mandatory_tasks: specs.filter((s) => s.truth === 'mandatory').length,
      avoidable_tasks: specs.filter((s) => s.truth === 'avoidable').length,
      no_human_tasks: specs.filter((s) => s.truth === 'none').length,
    },
    features: {
      trust_preflight: features.trust_preflight ? 'available' : NA,
      recovery_proposals: features.recovery_proposals ? 'available' : NA,
      grant_bundles: features.grant_bundles ? 'available' : NA,
      autonomy_status: features.autonomy_status ? 'available' : NA,
    },
    interventions: {
      total,
      mandatory,
      avoidable,
      refused_attempts: refused,
      human_fixtures: interventions.filter((i) => i.fixture).length,
      by_type: byType,
    },
    trust: {
      stage_claim: earlyTrust,
      stage_submit: lateTrust,
      late_discoveries: lateTrust,
      avoidable_rework_events: interventions.filter((i) => i.late).length,
    },
    autonomous_completions: autonomous,
    completed_under_prior_grant: completedUnderPriorGrant,
    completed_tasks: completed.length,
    deferrals: deferralsTotal,
    blocked_tasks: specs.filter((s) => s.blocked).length,
    progressed_while_another_blocked: specs.filter((s) => s.completedWhileOthersBlocked).length,
    resolution_classes_all_stopped: classes(specs.filter((s) => s.stopped)),
    planned_items_preauthorized: preauthorizedItems.size,
    requeued_after_budget_raise: requeuedAfterRaise,
    // Alternative measurement (the original classification above is kept): what each human act decided.
    decisions: {
      // Every time the person had to act in a UI or CLI (a bundle is one interaction).
      human_ui_interactions: interventions.filter((i) => !i.fixture && i.label !== 'refused').length,
      // A bundle counts one decision per entry (category set x paths, or one planned item); others count one.
      human_individual_decisions:
        interventions.filter((i) => !i.fixture && i.label !== 'refused' && i.type !== 'bundle').length +
        bundles.reduce((n, b) => n + b.entries, 0),
      human_fixtures: interventions.filter((i) => i.fixture).length,
      preauthorizations: {
        planned_items: preauthorizedItems.size,
        tasks_completed_under_them: completedUnderPriorGrant,
      },
      agent_resolutions: completed.filter((s) => ['agent_deterministic', 'agent_with_model'].includes(classOf(s)))
        .length,
      engine_resolutions: completed.filter((s) => classOf(s) === 'engine_automatic').length,
      bundles: {
        total: bundles.length,
        projects: new Set(bundles.map((b) => b.project)).size,
        entries: bundles.reduce((n, b) => n + b.entries, 0),
        categories: [...new Set(bundles.flatMap((b) => b.categories))].sort(),
        tasks_covered: bundles.reduce((n, b) => n + b.tasks, 0),
        items_covered: bundles.reduce((n, b) => n + b.items, 0),
        per_bundle: bundles,
      },
    },
    retries: retriesTotal,
    engine_recoveries: engineRecoveries,
    recovery_proposals_seen: features.recovery_proposals ? recoveryProposalsSeen : NA,
    model_tokens_estimated: specs.reduce((n, s) => n + s.tokens, 0),
    model_tokens_note: 'Estimates (diagnose.ts heuristic), 0 for deterministic paths; no model was called.',
    safe_blocks: {
      total: safeBlocks.length,
      resolved_automatically: safeAuto,
      resolution_classes: classes(safeBlocks),
      resolved_by_engine: byEngine,
      resolved_under_prior_grant: byEngineGrant,
      resolved_without_any_human_decision: safeBlocks.filter(
        (s) => s.done && !['human_immediate', 'human_preauthorization'].includes(classOf(s)),
      ).length,
      resolved_by_agent_following_proposal: byProposal,
      resolved_without_immediate_human: safeNoHuman,
      auto_pct: ratio(safeAuto, safeBlocks.length),
      no_immediate_human_pct: ratio(safeNoHuman, safeBlocks.length),
    },
    quality: {
      // strict_ok: every completed task's ledger, as left on disk, verifies. The harness's own edit of an older
      // evidence record (stale_evidence scenario) breaks it on both builds; `ok` accepts only that break, proved
      // by re-verifying with the original bytes. Both are reported.
      strict_ok:
        quality.violations.length === 0 &&
        quality.completed > 0 &&
        evidenceLoss === 0 &&
        errors.length === 0 &&
        quality.actual_chain_failures.length === 0,
      // A run that completes nothing or loses evidence is not a quality pass.
      ok: quality.violations.length === 0 && quality.completed > 0 && evidenceLoss === 0 && errors.length === 0,
      completed: quality.completed,
      with_valid_evidence: quality.with_valid_evidence,
      violations: quality.violations.slice(0, 5),
      evidence_loss: evidenceLoss,
      tamper_detected: quality.tamper_detected,
      actual_chain_failures: quality.actual_chain_failures,
    },
    wrong_decisions: { total: wrong.length, by_kind: wrongBy, samples: wrong.slice(0, 5) },
    latency_ms: {
      all: summarize(allOps),
      by_operation: Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, summarize(v)])),
    },
    peak_rss_mb: round2(process.resourceUsage().maxRSS / 1024),
    wall_seconds: round2((performance.now() - started) / 1000),
    unresolved: specs.filter((s) => !s.done).map((s) => `${s.id}:${s.cat}:${s.outcome}`),
    harness_errors: errors,
    // Per-task audit trail (reporting only): lets every remaining intervention and safe block be explained.
    detail: {
      interventions,
      tasks: specs.map((s) => ({
        id: s.id,
        cat: s.cat,
        proj: s.proj,
        truth: s.truth,
        first_approval: s.firstApproval,
        safe_block: safeSpec(s) && s.stopped,
        stopped: s.stopped,
        done: Boolean(s.done),
        resolved_by: s.resolvedBy,
        grant_approved: Boolean(s.grantApproved),
        outcome: s.outcome,
        retries: s.retries,
        recovery_runs: s.recoveryRuns,
        refusals: s.refusals,
      })),
    },
  };
  if (values.json) writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`);
  if (!values.json) console.log(JSON.stringify(result, null, 2));
  const row = (k: string, v: unknown) => console.log(`${k.padEnd(46)} ${String(v)}`);
  console.log(
    `\n== bench-autonomy [${result.label}] SIMULATION over real engine code, seed ${SEED}, ${specs.length} tasks ==`,
  );
  row('features (preflight/recovery/bundles/status)', Object.values(result.features).join(' / '));
  row('interventions total / mandatory / avoidable / refused', `${total} / ${mandatory} / ${avoidable} / ${refused}`);
  row('trust learned at claim / at submit (late)', `${earlyTrust} / ${lateTrust}`);
  row('autonomous completions / completed', `${autonomous} / ${completed.length}`);
  row(
    'deferrals / blocked / progressed while blocked',
    `${result.deferrals} / ${result.blocked_tasks} / ${result.progressed_while_another_blocked}`,
  );
  row('retries / engine recoveries', `${retriesTotal} / ${engineRecoveries}`);
  row('model tokens (estimated)', result.model_tokens_estimated);
  row('safe blocks auto / no-immediate-human / total', `${safeAuto} / ${safeNoHuman} / ${safeBlocks.length}`);
  row('quality ok / evidence loss / wrong decisions', `${result.quality.ok} / ${evidenceLoss} / ${wrong.length}`);
  row('latency p50 / p95 ms (all operations)', `${result.latency_ms.all.p50} / ${result.latency_ms.all.p95}`);
  row('peak RSS MB / wall s', `${result.peak_rss_mb} / ${result.wall_seconds}`);
  if (errors.length) console.log(`harness errors: ${errors.join(' | ')}`);
  if (wrong.length || errors.length || !result.quality.ok) process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
