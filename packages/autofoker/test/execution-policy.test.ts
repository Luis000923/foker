import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  adviseMain,
  adviseRun,
  buildRequest,
  chooseMode,
  classifyTask,
  createPlan,
  diagnoseCost,
  EXECUTION_MODES,
  isSupportFile,
  requiredTier,
  verifies,
} from '../src/index.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function folder(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'foker mode '));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const signals = (over = {}) => ({ source_tokens: 1000, layers: 1, risk: [], uncertain: 0, ...over });
const OPUS = { input_per_mtok: 4, output_per_mtok: 20 };
const SONNET = { input_per_mtok: 2, output_per_mtok: 10 };

describe('a cheaper model for the main session', () => {
  const current = { id: 'big', price: OPUS };
  const candidates = [
    { id: 'big', tier: 'frontier', price: OPUS },
    { id: 'mid', tier: 'balanced', price: SONNET },
    { id: 'tiny', tier: 'economy', price: { input_per_mtok: 0.1, output_per_mtok: 0.5 } },
  ];
  it('is told with its limits, never for the cheapest tier or for large work', () => {
    const advice = adviseMain({ mode: 'direct', current, candidates });
    expect(advice).toMatchObject({ model: 'mid', percent_of_price: 50 });
    expect(advice?.text).toContain('quality not measured');
    expect(adviseMain({ mode: 'advanced', current, candidates })).toBeNull();
    expect(adviseMain({ mode: 'direct', current: null, candidates })).toBeNull();
    expect(adviseMain({ mode: 'direct', current: { id: 'mid', price: SONNET }, candidates })).toBeNull();
  });
});

describe('the mode of a task', () => {
  it('grows with the size, and never goes down for a risk, a doubt or a failure', () => {
    const at = (n: number | null) => chooseMode(signals({ source_tokens: n })).mode;
    expect([500, 1500, 1501, 4000, 4001, 40_000, 40_001].map(at)).toEqual([
      'direct',
      'direct',
      'light',
      'light',
      'standard',
      'standard',
      'advanced',
    ]);
    expect(at(null)).toBe('standard');
    expect(chooseMode(signals({ risk: ['auth'] })).mode).toBe('light');
    expect(chooseMode(signals({ uncertain: 1 })).mode).toBe('standard');
    const order = (m: string) => EXECUTION_MODES.indexOf(m as never);
    for (const source_tokens of [0, 2000, 10_000, 90_000, null])
      for (const extra of [{ risk: ['data'] }, { uncertain: 2 }, { failures: 1 }, { layers: 4 }]) {
        const plain = chooseMode(signals({ source_tokens }));
        const raised = chooseMode(signals({ source_tokens, ...extra }));
        expect(order(raised.mode)).toBeGreaterThanOrEqual(order(plain.mode));
      }
    expect(chooseMode(signals({ failures: 9 })).mode).toBe('advanced');
  });

  it('keeps the mode that a person named, and says why it chose one', () => {
    expect(chooseMode(signals({ source_tokens: 90_000 }), 'direct').mode).toBe('direct');
    expect(chooseMode(signals({ risk: ['payment'] })).reasons.join()).toContain('payment');
  });
});

describe('who does a unit', () => {
  const ask = (over = {}) =>
    adviseRun({ mode: 'standard', source_tokens: 4000, main: OPUS, worker: SONNET, ...over }).run;
  it('delegates only when a cheaper model wins back the start of an agent', () => {
    expect(ask()).toBe('delegate');
    expect(ask({ source_tokens: 100 })).toBe('self');
    expect(ask({ worker: OPUS })).toBe('self');
    expect(ask({ worker: null })).toBe('self');
    expect(ask({ single: true })).toBe('self');
    expect(ask({ mode: 'direct' })).toBe('self');
    expect(ask({ mode: 'light' })).toBe('self');
    expect(ask({ mode: 'advanced', source_tokens: 100 })).toBe('delegate');
    expect(ask({ mode: 'advanced', single: true })).toBe('self');
  });
});

describe('the steps of a migration in each mode', () => {
  const files: Record<string, string> = {
    'index.php': "<?php require 'lib/a.php'; ?><h1>Hi</h1>",
    'login.php': "<?php session_start(); if (password_verify($_POST['p'], $h)) { $_SESSION['u'] = 1; }",
    'lib/a.php': '<?php function a() { return 1; }',
    'schema.sql': 'CREATE TABLE a (id INT PRIMARY KEY);',
  };
  for (let i = 0; i < 20; i++) files[`p${i}.php`] = `<?php require 'lib/a.php'; echo ${i};`;
  it('holds every component once, waits only for earlier units and always compares', async () => {
    const root = folder(files);
    const whole = await createPlan(root, buildRequest('PHP a Laravel', {}), { dryRun: true, mode: 'advanced' });
    const all = whole.plan.increments.flatMap((i) => i.components).sort();
    const sizes: number[] = [];
    for (const mode of EXECUTION_MODES) {
      const { plan } = await createPlan(root, buildRequest('PHP a Laravel', {}), { dryRun: true, mode });
      sizes.push(plan.increments.length);
      expect(plan.execution).toMatchObject({ mode, requested: mode });
      expect(plan.increments.flatMap((i) => i.components).sort(), mode).toEqual(all);
      expect(plan.increments.filter(verifies), mode).toHaveLength(1);
      const ids = plan.increments.map((i) => i.id);
      expect(new Set(ids).size).toBe(ids.length);
      plan.increments.forEach((i, n) => {
        for (const d of i.deps) expect(ids.slice(0, n), `${mode} ${i.id}`).toContain(d);
      });
      // What the whole pipeline accepts is not lost when its steps are joined.
      const accepted = new Set(plan.increments.flatMap((i) => i.acceptance));
      for (const a of whole.plan.increments.flatMap((i) => i.acceptance)) expect(accepted).toContain(a);
      if (mode !== 'direct') {
        const access = plan.increments.filter((i) => /login/i.test(i.title));
        const joined = access.filter((i) => i.steps);
        expect(joined, 'login is reviewed alone').toEqual([]);
      }
    }
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    expect(sizes[0]).toBe(1);
  });
});

describe('the router', () => {
  it('does not take a default scope for a wide task', () => {
    const scope = Array.from({ length: 16 }, (_, i) => `part${i}/**`);
    const item = { title: 'Move the code', kind: 'feature', scope, deps: [], escalations: 0 } as never as Parameters<
      typeof classifyTask
    >[0];
    const wide = classifyTask(item);
    const usual = classifyTask({ ...item, scope_default: true });
    expect(wide.scopeSize).toBe(16);
    expect(usual.scopeSize).toBe(0);
    expect(requiredTier(usual)).not.toEqual(requiredTier(wide));
  });
});

describe('files that nobody has to claim', () => {
  it('leaves out what Foker, the lock files and the tests bring, and keeps the code', () => {
    for (const f of [
      'AGENTS.md',
      'foker/migrations/MIG-0001/PLAN.md',
      '.claude/agents/foker-qa.md',
      'composer.lock',
      'package-lock.json',
      'phpunit.xml',
      'storage/logs/.gitignore',
      'tests/Feature/AppTest.php',
      'src/a.spec.ts',
      '.env.example',
    ])
      expect(isSupportFile(f), f).toBe(true);
    for (const f of [
      'app/Shop.php',
      'config/shop.php',
      'config/packages/security.yaml',
      '.env',
      'server.php',
      'public/robots.txt',
      'data/prices.json',
      'src/contest.ts',
      'package.json',
      'config/security.xml',
      'settings.toml',
      'app/test/page.tsx',
    ])
      expect(isSupportFile(f), f).toBe(false);
    // A hostile name costs no more than its length.
    const start = performance.now();
    expect(isSupportFile(`a-test.${'-spec.'.repeat(50_000)}/`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('the cost of a session', () => {
  const usage = (input: number, read: number, write: number, output: number) => ({
    input_tokens: input,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
    cache_creation: { ephemeral_1h_input_tokens: 0 },
    output_tokens: output,
    output_tokens_details: { thinking_tokens: 0 },
  });
  const line = (o: object) => `${JSON.stringify(o)}\n`;
  const SECRET = 'text-of-the-person';
  const call = (id: string, model: string, u: object, content: object[]) =>
    line({ type: 'assistant', message: { id, model, usage: u, content } });
  const transcript = () => {
    const root = folder({
      's.jsonl':
        line({ type: 'user', message: { content: SECRET } }) +
        call('a', 'claude-opus-5-6', usage(0, 0, 1000, 10), []) +
        // The same message, longer: one call, with the last usage.
        call('a', 'claude-opus-5-6', usage(0, 0, 1000, 100), [
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npx foker autofoker next' } },
          { type: 'tool_use', id: 't2', name: 'Agent', input: { subagent_type: 'foker-qa', model: 'haiku' } },
        ]) +
        line({
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(300), is_error: true },
              { type: 'tool_result', tool_use_id: 't2', content: 'y'.repeat(100) },
            ],
          },
        }) +
        call('b', 'claude-opus-5-6', usage(0, 1000, 500, 50), [{ type: 'text', text: SECRET }]) +
        'not json\n',
      's/subagents/agent-1.jsonl': call('c', 'claude-sonnet-5-6', usage(100, 0, 0, 10), [{ type: 'text', text: 'ok' }]),
      's/subagents/agent-1.meta.json': JSON.stringify({ agentType: 'foker-qa', toolUseId: 't2' }),
    });
    return join(root, 's.jsonl');
  };
  it('adds up to the usage of the provider, finds the changed model and returns no text', async () => {
    const report = await diagnoseCost(transcript());
    const expected = (1000 * 5 + 100 * 20 + 1000 * 0.2 + 500 * 5 + 50 * 20) / 1e6 + (100 * 2 + 10 * 10) / 1e6;
    expect(report.usd).toBeCloseTo(expected, 9);
    const parts = Object.values(report.by_category).reduce((s, c) => s + (c?.usd ?? 0), 0);
    expect(parts).toBeCloseTo(expected, 9);
    const groups = Object.values(report.by_group).reduce((n, g) => n + g.usd, 0);
    expect(groups).toBeCloseTo(expected, 9);
    expect(report.tokens.total).toBeGreaterThan(report.tokens.cache_read);
    expect(report.sessions).toHaveLength(2);
    expect(report.sessions[0]).toMatchObject({ agent: 'main', calls: 2, output: 150, requested: null });
    expect(report.sessions[1]).toMatchObject({ agent: 'foker-qa', requested: 'haiku', substituted: true });
    expect(report).toMatchObject({ delegations: 1, failed_calls: 1 });
    expect(report.administrative_percent).toBeGreaterThan(0);
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });
  it('does not invent a price for a model it does not know', async () => {
    const root = folder({ 's.jsonl': call('a', 'other-model', usage(10, 0, 0, 10), []) });
    const report = await diagnoseCost(join(root, 's.jsonl'));
    expect(report).toMatchObject({ usd: null, administrative_percent: null });
    expect(report.by_model['other-model']).toMatchObject({ usd: null, output: 10 });
  });
});
