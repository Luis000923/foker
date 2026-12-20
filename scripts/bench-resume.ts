// Resume benchmark for ADR-054 (issues #19/#20). Deterministic and local: no model, no network, no paid API.
//
// Usage: node scripts/bench-resume.ts [--runs 30] [--json]   (requires `pnpm build`)
//
// Compares the context an agent had to read to resume before ADR-054 (status + next + brief + project
// documents) with the handoff pack of `foker autofoker --resume`. Tokens use Foker's estimator
// (bytes·5/16, as in `autofoker bench`): an estimate, not provider billing.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(repo, 'packages/cli/dist/bin.js');
const { values } = parseArgs({ options: { runs: { type: 'string', default: '30' }, json: { type: 'boolean' } } });
const runs = Math.max(1, Number(values.runs));
const tokens = (text: string) => Math.ceil((Buffer.byteLength(text, 'utf8') * 5) / 16);

function foker(root: string, ...args: string[]): { stdout: string; status: number; ms: number } {
  const started = performance.now();
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FOKER_LANG: '' },
  });
  return { stdout: r.stdout, status: r.status ?? 1, ms: performance.now() - started };
}

function git(root: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.email=b@b', '-c', 'user.name=b', ...args], { cwd: root, stdio: 'ignore' });
}

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'foker-bench-resume-'));
  const write = (p: string, t: string) => {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  };
  write(
    'package.json',
    JSON.stringify({ name: 'bench-app', private: true, devDependencies: { vitest: '1', react: '18' } }),
  );
  write('src/index.ts', 'export const app = 1;\n');
  write('.gitignore', '.foker/\n');
  write(
    'foker.config.yaml',
    'version: 1\nvalidation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\n',
  );
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  return root;
}

const read = (root: string, path: string) => {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch {
    return '';
  }
};

const quantile = (xs: number[], q: number) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)] ?? 0;
const median = (xs: number[]) => quantile(xs, 0.5);

interface Sample {
  scenario: string;
  items: number;
  baseline_tokens: number;
  handoff_tokens: number;
  handoff_tokens_native: number;
  reduction: number;
  resume_ms_median: number;
  resume_ms_p95: number;
  handoff_tokens_p95: number;
  checkpoint_bytes: number;
  checkpoints_written: number;
  duplicate_items: number;
}

function measure(scenario: string, root: string, claimId: string): Sample {
  const before = readdirSync(join(root, '.foker/autofoker/checkpoints')).length;
  const claimed = foker(root, 'autofoker', 'claim', claimId, '--host', 'claude-code', '--json');
  if (claimed.status !== 0) throw new Error(`${scenario}: claim failed ${claimed.stdout.slice(0, 300)}`);
  // Previous flow (skill step 1 + resume + the brief of the in-flight item + project documents).
  const baseline = [
    foker(root, 'autofoker', '--status', '--json').stdout,
    foker(root, 'autofoker', 'next', '--json').stdout,
    foker(root, 'autofoker', 'brief', claimId, '--json').stdout,
    read(root, 'foker/project/PROJECT.md'),
    read(root, 'foker/project/PLAN.md'),
    read(root, 'foker/project/BACKLOG.md'),
  ].join('\n');
  const times: number[] = [];
  let handoff = '';
  let native = 0;
  const sizes: number[] = [];
  for (let i = 0; i < runs; i++) {
    // Hosts alternate within seconds: the handover is explicit (--takeover), as a person would do it.
    const r = foker(root, 'autofoker', '--resume', '--host', i % 2 ? 'claude-code' : 'codex', '--takeover', '--json');
    if (r.status !== 0) throw new Error(`${scenario}: resume exit ${r.status}: ${r.stdout.slice(0, 300)}`);
    const data = JSON.parse(r.stdout).data as { handoff: { text: string; tokens: number } };
    handoff = data.handoff.text;
    native = data.handoff.tokens;
    sizes.push(tokens(handoff));
    times.push(r.ms);
  }
  const dir = join(root, '.foker/autofoker/checkpoints');
  const files = readdirSync(dir);
  const bytes = files.map((f) => statSync(join(dir, f)).size);
  const state = JSON.parse(read(root, '.foker/autofoker/state.json')) as { items: { title: string; status: string }[] };
  const titles = state.items.filter((i) => i.status !== 'cancelled').map((i) => i.title.toLowerCase());
  const b = tokens(baseline);
  const h = median(sizes);
  return {
    scenario,
    items: state.items.length,
    baseline_tokens: b,
    handoff_tokens: h,
    handoff_tokens_native: native,
    reduction: Number((1 - h / b).toFixed(3)),
    resume_ms_median: Math.round(median(times)),
    resume_ms_p95: Math.round(quantile(times, 0.95)),
    handoff_tokens_p95: quantile(sizes, 0.95),
    checkpoint_bytes: Math.round(bytes.reduce((s, x) => s + x, 0) / Math.max(1, bytes.length)),
    checkpoints_written: files.length - before,
    duplicate_items: titles.length - new Set(titles).size,
  };
}

const samples: Sample[] = [];
const roots: string[] = [];
try {
  // A: run started from a natural-language task list (issue #19), plus a repeated list (duplicates must be 0).
  const a = project();
  roots.push(a);
  const list = Array.from({ length: 12 }, (_, i) => `Crear módulo ${i + 1}`).join(', ');
  foker(a, 'autofoker', '--tasks', `${list} y pruebas`, '--host', 'claude-code');
  foker(a, 'autofoker', '--tasks', list, '--host', 'claude-code');
  samples.push(measure('tasks-13', a, 'U01'));
  // B: greenfield plan from discovery answers (ADR-043) with the full document set.
  const b = project();
  roots.push(b);
  const answers = join(b, '..', `answers-${process.pid}.json`);
  writeFileSync(
    answers,
    JSON.stringify({
      schema_version: 1,
      name: 'BenchApp',
      app_kind: 'saas',
      problem: 'Small teams lose tasks in chats',
      goals: ['Centralize tasks'],
      requirements: { schema_version: 1, idea: 'Task manager for small teams', product: { type: 'saas' } },
      acceptance: ['A user creates a task in under 30 seconds'],
    }),
  );
  const planned = foker(b, 'autofoker', '--plan', '--answers', answers, '--skip-attribution', '--force');
  rmSync(answers, { force: true });
  if (planned.status !== 0) throw new Error(`plan failed: ${planned.stdout.slice(0, 300)}`);
  git(b, 'add', '-A');
  git(b, 'commit', '-qm', 'plan');
  samples.push(measure('plan-greenfield', b, 'P01'));
} finally {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
}

if (values.json) console.log(JSON.stringify({ estimator: 'bytes*5/16', runs, samples }, null, 2));
else {
  console.log(`estimator bytes*5/16 · ${runs} resumes per scenario`);
  for (const s of samples)
    console.log(
      `${s.scenario.padEnd(16)} items ${String(s.items).padStart(3)} · baseline ${s.baseline_tokens} → handoff ${s.handoff_tokens} tok (−${(s.reduction * 100).toFixed(1)} %) · resume ${s.resume_ms_median} ms (p95 ${s.resume_ms_p95}) · handoff p95 ${s.handoff_tokens_p95} · checkpoint ${s.checkpoint_bytes} B · +${s.checkpoints_written} checkpoints · duplicates ${s.duplicate_items}`,
    );
}
