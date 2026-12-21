import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetLedger, type BudgetMode, buildReport, readActivity } from '@foker/autofoker';
import { approveLegacyTrust } from '@foker/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/main.js';

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
type Payload = Record<string, any>;

let root: string;
let trustBaseDir: string;
const human = { human: true, actor: 'person' };

async function foker(...argv: string[]): Promise<{ code: number; stdout: string; json: Payload }> {
  let stdout = '';
  const env = { ...process.env };
  delete env['CI'];
  const code = await main([...argv, '--cwd', root], env, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: () => undefined,
    isTTY: false,
    trustBaseDir,
  });
  return { code, stdout, json: argv.includes('--json') ? JSON.parse(stdout) : {} };
}

/** 100k project limit already `pct`% used, in the given mode (no budget at all when pct is null). */
async function seed(mode: BudgetMode, pct: number) {
  const ledger = new BudgetLedger(root);
  await ledger.configure({ mode }, human);
  await ledger.setLimit('project', { tokens: 100000 }, human);
  await ledger.record({ event_id: 'seed', agent: 'foker-dev', usage: { input: pct * 1000, output: 0 } });
}

const adaptiveEvents = async () => (await readActivity(root)).filter((e) => e.kind === 'adaptive_applied');
const effect = (data: Payload, id: string) =>
  (data['adaptive']?.effects as Payload[] | undefined)?.find((e) => e['effect'] === id);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'foker-adaptive-'));
  trustBaseDir = mkdtempSync(join(tmpdir(), 'foker-adaptive-trust-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('mkdir', ['-p', join(root, 'src')]);
  writeFileSync(join(root, 'src/a.ts'), 'export function a() { return 1; }\n');
  writeFileSync(join(root, 'src/b.ts'), 'import { a } from "./a"; export const b = a();\n');
  writeFileSync(
    join(root, 's.js'),
    'for (let i = 0; i < 400; i++) console.log(`src/f${i}.ts(1,1): error TS${1000 + i}: failure ${i}`);\nprocess.exitCode = 2;\n',
  );
  writeFileSync(
    join(root, 'p.js'),
    'for (let i = 0; i < 400; i++) console.log(`src/f${i}.ts(1,1): error TS${1000 + i}: failure ${i}`);\n',
  );
  const node = JSON.stringify(process.execPath);
  writeFileSync(
    join(root, 'foker.config.yaml'),
    `version: 1\nvalidation:\n  profiles:\n    default: { checks: [audit, audit-pass] }\n  checks:\n    audit: { run: [${node}, "s.js"] }\n    audit-pass: { run: [${node}, "p.js"] }\n`,
  );
  await approveLegacyTrust(root, { trustBaseDir, approvedBy: 'test' });
  await foker('map');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(trustBaseDir, { recursive: true, force: true });
});

describe('no budget: behavior and files are unchanged', () => {
  it('context and exec create nothing under .foker/budget and carry no adaptive section', async () => {
    const c = await foker('context', 'fix a', '--json');
    expect(c.json['data']['adaptive']).toBeUndefined();
    const e = await foker('exec', 'audit', '--json');
    expect(e.json['data']['adaptive']).toBeUndefined();
    expect(e.json['data']['summary']['budget_uncapped_tokens']).toBeUndefined();
    expect(e.json['data']['summary']['budget_tokens']).toBe(2000);
    expect(existsSync(join(root, '.foker/budget'))).toBe(false);
  }, 60_000);
});

describe('foker context at 92% utilization', () => {
  const budgetOf = async (...extra: string[]) => (await foker('context', 'fix a', '--json', ...extra)).json['data'];

  it('uses a different default budget in each mode', async () => {
    const used: Record<string, number> = {};
    for (const mode of ['observe', 'advisory', 'adaptive', 'strict'] as const) {
      rmSync(join(root, '.foker/budget'), { recursive: true, force: true });
      await seed(mode, 92);
      const data = await budgetOf();
      used[mode] = data['budget'].limit;
      if (mode === 'adaptive') {
        expect(effect(data, 'context_budget')).toMatchObject({
          status: 'APPLIED',
          evidence: { before: 8000, after: 4000, unit: 'tokens', kind: 'limit', observed: data['budget'].used },
        });
        expect((await adaptiveEvents()).map((e) => e.effect)).toEqual(['context_budget']);
      } else {
        expect(data['adaptive']?.effects?.some((e: Payload) => e['status'] === 'APPLIED') ?? false).toBe(false);
        expect(await adaptiveEvents()).toEqual([]);
      }
      if (mode === 'advisory') expect(effect(data, 'context_budget')?.['status']).toBe('ADVISORY_ONLY');
      if (mode === 'observe' || mode === 'strict') expect(data['adaptive']).toBeUndefined();
    }
    expect(used).toEqual({ observe: 8000, advisory: 8000, adaptive: 4000, strict: 8000 });
  }, 120_000);

  it('an explicit --budget wins over the plan', async () => {
    await seed('adaptive', 92);
    const data = await budgetOf('--budget', '8000');
    expect(effect(data, 'context_budget')).toMatchObject({ status: 'PLANNED', evidence: null });
    expect(effect(data, 'context_budget')?.['note']).toMatch(/--budget/);
    expect(await adaptiveEvents()).toEqual([]);
  }, 60_000);

  it('never reduces the budget when anchors are given and keeps every anchor', async () => {
    await seed('adaptive', 92);
    const data = await budgetOf('--anchor', 'src/a.ts');
    expect(effect(data, 'context_budget')?.['status']).toBe('PLANNED');
    expect(data['files'].map((f: Payload) => f['id'])).toContain('src/a.ts');
    expect(await adaptiveEvents()).toEqual([]);
  }, 60_000);
});

describe('drop_redundant_refs (foker context --session)', () => {
  const pack = async (...extra: string[]) =>
    (await foker('context', 'fix a', '--anchor', 'src/a.ts', '--json', '--session', 's1', ...extra)).json['data'];

  it('is APPLIED with measured tokens only when a reference replaced something', async () => {
    await seed('adaptive', 92);
    const first = await pack();
    // Nothing was delivered before: nothing removed, nothing applied, no event.
    expect(effect(first, 'drop_redundant_refs')).toMatchObject({ status: 'PLANNED', evidence: null });
    expect((await adaptiveEvents()).filter((e) => e.effect === 'drop_redundant_refs')).toEqual([]);
    const second = await pack();
    const e = effect(second, 'drop_redundant_refs') ?? {};
    expect(e['status']).toBe('APPLIED');
    expect(e['evidence']).toMatchObject({ unit: 'tokens', kind: 'measured' });
    expect(e['evidence'].before).toBeGreaterThan(e['evidence'].after);
    expect(e['evidence'].before - e['evidence'].after).toBe(second['session_cache'].tokens_saved);
    expect((await adaptiveEvents()).filter((x) => x.effect === 'drop_redundant_refs')).toHaveLength(1);
  }, 120_000);

  it('is not applied outside adaptive mode', async () => {
    await seed('advisory', 92);
    await pack();
    const second = await pack();
    expect(effect(second, 'drop_redundant_refs')?.['status']).toBe('ADVISORY_ONLY');
    expect(second['session_cache'].tokens_saved).toBeGreaterThan(0);
    expect((await adaptiveEvents()).filter((x) => x.effect === 'drop_redundant_refs')).toEqual([]);
  }, 120_000);
});

describe('foker exec at 92% utilization', () => {
  // `audit-pass` exits 0 (cap allowed); `audit` exits 2 (failure summaries are never capped).
  const summary = async (check: string, ...extra: string[]) =>
    (await foker('exec', check, '--json', ...extra)).json['data'];

  it('caps a passing summary only in adaptive mode, with measured before/after tokens', async () => {
    const budgets: Record<string, number> = {};
    for (const mode of ['observe', 'advisory', 'adaptive', 'strict'] as const) {
      rmSync(join(root, '.foker/budget'), { recursive: true, force: true });
      await seed(mode, 92);
      const data = await summary('audit-pass');
      budgets[mode] = data['summary']['budget_tokens'];
      if (mode === 'adaptive') {
        const e = effect(data, 'command_output_cap') ?? {};
        expect(e['status']).toBe('APPLIED');
        expect(e['evidence']).toMatchObject({ unit: 'tokens', kind: 'measured', after: data['summary']['tokens'] });
        expect(e['evidence'].before).toBeGreaterThan(e['evidence'].after);
        expect(data['summary']['budget_uncapped_tokens']).toBe(2000);
        const events = await adaptiveEvents();
        expect(events.map((x) => x.effect)).toEqual(['command_output_cap']);
        expect(events[0]?.evidence_kind).toBe('measured');
      } else {
        expect(await adaptiveEvents()).toEqual([]);
      }
    }
    expect(budgets).toEqual({ observe: 2000, advisory: 2000, adaptive: 800, strict: 2000 });
  }, 120_000);

  it('a failing command keeps its full summary budget and is not counted', async () => {
    await seed('adaptive', 92);
    const data = await summary('audit');
    expect(data['summary']['budget_tokens']).toBe(2000);
    expect(data['summary']['cap_skipped']).toBe('command_not_passed');
    expect(effect(data, 'command_output_cap')).toMatchObject({ status: 'PLANNED', evidence: null });
    expect(effect(data, 'command_output_cap')?.['note']).toMatch(/no pasó|did not pass/);
    expect(await adaptiveEvents()).toEqual([]);
  }, 60_000);

  it('--mode full and an explicit --budget win over the cap', async () => {
    await seed('adaptive', 92);
    const full = await summary('audit-pass', '--mode', 'full');
    expect(full['summary']['budget_tokens']).toBe(2000);
    expect(effect(full, 'command_output_cap')).toMatchObject({ status: 'PLANNED', evidence: null });
    const explicit = await summary('audit-pass', '--budget', '1900');
    expect(explicit['summary']['budget_tokens']).toBe(1900);
    expect(effect(explicit, 'command_output_cap')?.['note']).toMatch(/--budget/);
    expect(await adaptiveEvents()).toEqual([]);
  }, 60_000);

  it('the report counts the measured cap as savings and keeps limits apart', async () => {
    await seed('adaptive', 92);
    const data = await summary('audit-pass');
    await foker('context', 'fix a', '--json');
    const report = await buildReport(root);
    expect(report.adaptive.by_effect).toEqual({ command_output_cap: 1, context_budget: 1 });
    // The context limit 8000 -> 4000 is a limit, never a saving.
    expect(report.adaptive.limits_applied['tokens']).toEqual({ before: 8000, after: 4000, events: 1 });
    expect(report.adaptive.holds_reduced).toEqual({});
    const measured = report.adaptive.measured['tokens'];
    expect(measured?.before).toBe(effect(data, 'command_output_cap')?.['evidence'].before);
    expect(report.adaptive.savings.tokens_saved).toBe((measured?.before ?? 0) - (measured?.after ?? 0));
    expect(report.adaptive.savings.tokens_saved).toBeGreaterThan(0);
  }, 60_000);
});
