import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { approveLegacyTrust, submitTask, TaskStore } from '@foker/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { claimItem, nextItems, reconcile, StateStore } from '../src/index.js';
import { commitAll, planned, project } from './helpers.js';
import { personResumes } from './person.js';

const bases: string[] = [];
afterEach(() => {
  for (const d of bases.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A project whose default profile runs a command, with no trust granted. */
async function untrusted() {
  const env = await project();
  const base = mkdtempSync(join(tmpdir(), 'autofoker-empty-trust-'));
  bases.push(base);
  env.write('package.json', JSON.stringify({ name: 'tarea-app', private: true, scripts: { test: 'node a.js' } }));
  env.write(
    'foker.config.yaml',
    'version: 1\nvalidation:\n  profiles:\n    default: {checks: [t]}\n  checks:\n    t: {run: [npm, test]}\n',
  );
  await planned(env.root);
  commitAll(env.root, 'commands');
  return { ...env, base };
}

describe('claim trust preflight (FKR-POL-010)', () => {
  it('claims without trust, warns on every claim, never touches the store and names a stale cause', async () => {
    const env = await untrusted();
    const first = nextItems(await new StateStore(env.root).load()).ready[0]?.id as string;
    const brief = await claimItem(env.root, first, { trustBaseDir: env.base });
    expect(brief.task_id).toBeTruthy();
    expect(brief.trust_preflight).toMatchObject({ state: 'missing', human_required: true, fix: 'foker trust' });
    expect(brief.trust_preflight?.notice).toContain('foker trust');
    expect(brief.steps.at(-1)).toBe(brief.trust_preflight?.notice);
    expect(() => readFileSync(join(env.base, 'foker', 'trust.json'))).toThrow();

    // Same item again (cancel, reconcile, unpause), as another session would: the warning is repeated.
    await new TaskStore(env.root, { actor: 'foker' }).cancel(brief.task_id as string);
    await reconcile(env.root);
    await personResumes(env.root, first);
    const second = await claimItem(env.root, first, { trustBaseDir: env.base });
    expect(second.trust_preflight?.state).toBe('missing');
    expect(second.trust_preflight?.notice).toBe(brief.trust_preflight?.notice);
    expect(second.steps.at(-1)).toBe(brief.trust_preflight?.notice);

    // A changed command definition makes an existing trust record stale: the warning names it.
    await approveLegacyTrust(env.root, { trustBaseDir: env.base, approvedBy: 'test' });
    env.write('package.json', JSON.stringify({ name: 'tarea-app', private: true, scripts: { test: 'node b.js' } }));
    commitAll(env.root, 'script change');
    await new TaskStore(env.root, { actor: 'foker' }).cancel(second.task_id as string);
    await reconcile(env.root);
    await personResumes(env.root, first);
    const again = await claimItem(env.root, first, { trustBaseDir: env.base });
    expect(again.trust_preflight).toMatchObject({ state: 'stale' });
    expect(again.trust_preflight?.notice).toMatch(/Trust|Confianza/);
  });

  it('submit with missing trust is still BLOCKED (FKR-POL-010) and the claim did not grant anything', async () => {
    const env = await untrusted();
    const first = nextItems(await new StateStore(env.root).load()).ready[0]?.id as string;
    const brief = await claimItem(env.root, first, { trustBaseDir: env.base });
    const taskId = brief.task_id as string;
    // In scope: only the missing trust stops the task, and a person must act.
    const glob = brief.scope.find((g) => g.endsWith('/**')) as string;
    const inScope = join(env.root, glob.slice(0, -3), 'work.txt');
    mkdirSync(dirname(inScope), { recursive: true });
    writeFileSync(inScope, 'x\n');
    const out = await submitTask(env.root, taskId, { trustBaseDir: env.base });
    expect(out.state).toBe('BLOCKED');
    expect(JSON.stringify(out)).toContain('FKR-POL-010');
  });
});
