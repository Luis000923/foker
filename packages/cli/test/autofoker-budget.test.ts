/** `foker autofoker --budget N` end to end through the real CLI (issue #26). */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BudgetLedger, runBudgetScope, StateStore } from '@foker/autofoker';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/main.js';

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
type Payload = Record<string, any>;

let root: string;
let trustBaseDir: string;

async function foker(...argv: string[]): Promise<{ code: number; json: Payload }> {
  let stdout = '';
  const env = { ...process.env };
  delete env['CI'];
  delete env['FOKER_SESSION'];
  const code = await main([...argv, '--json', '--cwd', root], env, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: () => undefined,
    isTTY: false,
    trustBaseDir,
  });
  return { code, json: JSON.parse(stdout) };
}

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'ignore' });

const runLimit = async () => {
  const scope = `session:${runBudgetScope(await new StateStore(root).load())}`;
  const state = await new BudgetLedger(root).loadState();
  return { mode: state.mode, tokens: state.limits[scope]?.tokens };
};
const budgetWarnings = (json: Payload) =>
  (json['warnings'] as Payload[]).filter((w) => w['code'] === 'BUDGET').map((w) => String(w['message']));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-run-budget-'));
  trustBaseDir = mkdtempSync(join(tmpdir(), 'foker-run-budget-trust-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, '.gitignore'), '.foker/\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
});
afterEach(() => {
  for (const dir of [root, trustBaseDir]) rmSync(dir, { recursive: true, force: true });
});

describe('foker autofoker --budget', () => {
  it('limits the run, turns observe into strict, lowers freely and refuses an unattended raise', async () => {
    const first = await foker('autofoker', '--tasks', 'Create authentication', '--budget', '50000');
    expect(first.code).toBe(0);
    expect(budgetWarnings(first.json).join('\n')).toMatch(/50000 tokens[\s\S]*observe → strict/);
    expect(await runLimit()).toEqual({ mode: 'strict', tokens: 50000 });

    expect((await foker('autofoker', '--status', '--budget', '40000')).code).toBe(0);
    expect((await runLimit()).tokens).toBe(40000);

    const raise = await foker('autofoker', '--status', '--budget', '90000');
    expect(raise.code).not.toBe(0);
    expect(JSON.stringify(raise.json)).toContain('FKR-BUD-003');
    expect((await runLimit()).tokens).toBe(40000);

    for (const bad of ['0', '-5', '1.5', 'many']) {
      const result = await foker('autofoker', '--status', `--budget=${bad}`);
      expect(result.code, bad).toBe(2);
      expect(result.json['errors'][0]['code'], bad).toBe('FKR-INP-001');
    }
    // The shipped binary answers the same (needs `pnpm build`).
    const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
    const run = spawnSync(process.execPath, [bin, 'autofoker', '--status', '--budget=many', '--json', '--cwd', root]);
    expect(run.status).toBe(2);
    expect(JSON.parse(run.stdout.toString())['errors'][0]['code']).toBe('FKR-INP-001');
    expect((await runLimit()).tokens).toBe(40000);
  }, 120_000);

  it('a run budget too small stops the claim', async () => {
    expect((await foker('autofoker', '--tasks', 'Create authentication', '--budget', '10')).code).toBe(0);
    git('add', '-A');
    git('commit', '-qm', 'plan', '--allow-empty');
    const state = await new StateStore(root).load();
    const id = state.items.find((i) => i.kind !== 'approval' && i.deps.length === 0)?.id as string;
    const claim = await foker('autofoker', 'claim', id);
    expect(claim.code).toBe(6);
    expect(claim.json['data']['decision']['blocked']).toBe('budget');
  }, 120_000);

  it('without a run there is nothing to limit', async () => {
    const result = await foker('autofoker', '--analyze', '--budget', '100');
    expect(result.code).toBe(0);
    expect(budgetWarnings(result.json).join()).toContain('no Autofoker run yet');
  }, 60_000);
});
