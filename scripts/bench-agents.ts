/**
 * Deterministic benchmark of the distributed agents (ADR-057). Runs no model and spends nothing.
 *
 *   node scripts/bench-agents.ts [--json] [--out <file>] [--compare <previous.json>]
 *
 * MEASURED: bytes of every generated Claude Code agent, skill and command, and the tier the real router returns
 * for each row of the responsibility matrix. ESTIMATED: tokens, with Foker's estimator (bytes*5/16). Real tokens,
 * cost, time and quality need paid sessions: see docs/benchmarks/anthropic-5-6-agents.md.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBuilt } from './lib/built.mjs';

const { classifyTask, planItems, projectSections, renderProject, requiredTier, resolveProject } =
  await loadBuilt<typeof import('../packages/autofoker/src/index.js')>('autofoker');
const { claudeCode, loadRoles } =
  await loadBuilt<typeof import('../packages/integrations/src/index.js')>('integrations');

const root = fileURLToPath(new URL('..', import.meta.url));
const value = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const bytes = (text: string) => Buffer.byteLength(text);
const estimate = (n: number) => Math.ceil((n * 5) / 16);

const roles = await loadRoles();
const skills = readdirSync(join(root, 'skills')).sort();
const plan = claudeCode.plan({ targets: ['claude-code'], skills: [], roles, protectedPaths: [], secretGlobs: [] });
const agents: Record<string, number> = {};
for (const d of plan)
  if (d.kind === 'file' && d.path.startsWith('.claude/agents/'))
    agents[d.path.slice('.claude/agents/'.length, -3)] = bytes(String(d.content));

/** Responsibility matrix requested for the migration: task, role that does it, backlog kind, expected family. */
const MATRIX = [
  ['locate files', 'foker-reader', 'docs', 'haiku'],
  ['explore an unknown repository', 'foker-explorer', 'docs', 'haiku'],
  ['explain and summarize code', 'foker-analyst', 'docs', 'haiku'],
  ['frontend component', 'foker-frontend', 'component', 'sonnet'],
  ['backend endpoint', 'foker-backend', 'feature', 'sonnet'],
  ['simple bug fix', 'foker-debugger', 'fix', 'sonnet'],
  ['tests and QA', 'foker-qa', 'test', 'sonnet'],
  ['technical documentation', 'foker-docs-writer', 'docs', 'sonnet'],
  ['bounded implementation', 'foker-implementer', 'feature', 'sonnet'],
  ['diff review', 'foker-reviewer', 'docs', 'sonnet'],
  ['refactor', 'foker-backend', 'refactor', 'sonnet'],
  ['architecture', 'foker-architect', 'architecture', 'opus'],
  ['full application planning', 'foker-orchestrator', 'orchestration', 'opus'],
  ['security review', 'foker-security', 'security', 'opus'],
] as const;
const FAMILY = { economy: 'haiku', standard: 'sonnet', advanced: 'opus', frontier: 'opus' } as const;
const routing = MATRIX.map(([task, agent, kind, expected]) => {
  const tier = roles.find((r) => r.name === agent)?.tier;
  const got = requiredTier(
    classifyTask({ title: 'task', kind, scope: ['src/a.ts'], deps: [], escalations: 0 }, tier ?? 'economy'),
  ).tier;
  // A role without a tier inherits the session model outside the backlog: nothing pins it.
  const family = tier ? FAMILY[got] : 'inherit';
  return { task, agent, kind, expected, tier: got, family, ok: family === expected };
});

/**
 * Delegation of a full plan (sample answers below). `copy` is what the skill asked before ADR-057: the main session
 * reads the product sections in the claim and writes them again for the subagent. `reference` sends a command.
 * MEASURED bytes of the real renderer; that the main session copies them verbatim is an assumption.
 */
const project = resolveProject(
  {
    schema_version: 1,
    name: 'TareaApp',
    app_kind: 'saas',
    problem: 'Equipos pequeños pierden tareas en chats',
    requirements: { schema_version: 1, idea: 'Gestor de tareas', product: { type: 'saas' } },
  } as Parameters<typeof resolveProject>[0],
  { appDir: 'apps/web', cssPath: 'apps/web/app/tokens.css' },
);
const document = renderProject(project);
const items = planItems(project).filter((i) => i.kind !== 'approval');
const sections = items.reduce((n, i) => n + bytes(projectSections(document, i.spec)), 0);
const handoff = items.reduce(
  (n, i) => n + bytes(`npx --no-install foker autofoker brief ${i.id} --host claude-code --json`),
  0,
);
const delegation = {
  items: items.length,
  copy: { main_input_bytes: sections, main_output_bytes: sections },
  reference: { main_input_bytes: handoff, main_output_bytes: handoff },
};

const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
const skillBytes = Object.fromEntries(
  skills.map((s) => [s, bytes(readFileSync(join(root, 'skills', s, 'SKILL.md'), 'utf8'))]),
);
const descriptions = sum(Object.fromEntries(roles.map((r) => [r.name, bytes(r.description)])));
const report = {
  schema: 'foker-bench-agents/v1',
  estimator: 'foker bytes*5/16 (estimate, not a tokenizer)',
  agents,
  skills: skillBytes,
  totals: {
    agents_bytes: sum(agents),
    agents_tokens_est: estimate(sum(agents)),
    agent_descriptions_bytes: descriptions,
    skills_bytes: sum(skillBytes),
    skills_tokens_est: estimate(sum(skillBytes)),
  },
  delegation,
  routing,
  routing_ok: routing.filter((r) => r.ok).length,
  routing_total: routing.length,
};

if (value('--out')) writeFileSync(value('--out') as string, `${JSON.stringify(report, null, 2)}\n`);
if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  const previous = value('--compare')
    ? (JSON.parse(readFileSync(value('--compare') as string, 'utf8')) as typeof report)
    : null;
  const delta = (now: number, before: number | undefined) =>
    before ? ` (before ${before}, ${(((now - before) / before) * 100).toFixed(1)} %)` : '';
  for (const [name, n] of Object.entries(agents))
    console.log(`${name.padEnd(24)} ${n} bytes${delta(n, previous?.agents[name])}`);
  for (const key of Object.keys(report.totals) as (keyof typeof report.totals)[])
    console.log(`${key.padEnd(24)} ${report.totals[key]}${delta(report.totals[key], previous?.totals[key])}`);
  console.log(
    `delegation of ${delegation.items} items, main session bytes in/out: copy ${sections}/${sections}, reference ${handoff}/${handoff}`,
  );
  for (const r of routing)
    console.log(
      `${r.ok ? 'ok  ' : 'MISS'} ${r.task} · ${r.agent} · expected ${r.expected}, got ${r.family} (${r.tier})`,
    );
  console.log(
    `routing ${report.routing_ok}/${report.routing_total}${previous ? ` (before ${previous.routing_ok}/${previous.routing_total})` : ''}`,
  );
}
