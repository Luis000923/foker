import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetLedger, planForOperation } from '@foker/autofoker';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// `foker exec` loads @foker/autofoker only when .foker/budget/state.json exists (start-up cost). That is sound
// only while planForOperation returns null for a project without that file: these tests pin the contract.
let root: string;
const human = { human: true, actor: 'person' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-exec-budget-gate-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('exec budget gate contract', () => {
  it('no budget state file: no adaptive plan', async () => {
    expect(await planForOperation(root)).toBeNull();
  });

  it('no budget state file but a legacy models.yaml budget: still no adaptive plan', async () => {
    mkdirSync(join(root, 'foker', 'config'), { recursive: true });
    writeFileSync(
      join(root, 'foker', 'config', 'models.yaml'),
      [
        'schema_version: 1',
        'models:',
        '  - { id: eco, provider: alpha, tier: economy, authorized: true }',
        'budget: { per_task_tokens: 1000, max_tokens: 2000 }',
        '',
      ].join('\n'),
    );
    expect(await planForOperation(root)).toBeNull();
  });

  it('with a state file in adaptive mode the plan exists (the gate must then load the full path)', async () => {
    const ledger = new BudgetLedger(root);
    await ledger.configure({ mode: 'adaptive' }, human);
    await ledger.setLimit('project', { tokens: 1000 }, human);
    await ledger.record({ event_id: 'seed', agent: 'test', usage: { input: 950, output: 0 } });
    expect(await planForOperation(root)).not.toBeNull();
  });
});
