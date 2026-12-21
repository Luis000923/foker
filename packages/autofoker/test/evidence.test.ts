/**
 * ADF-036 · integrity of historical evidence vs currency of its result on the current tree.
 * Unit tests classify paths; stubs derive from a real verify record; integration tests use real git + gates.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { submitTask, TaskStore, verifyTask } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { assessEvidence, classifyChanges, type VerifyOutcome } from '../src/evidence.js';
import { commitAll, project } from './helpers.js';

const authz = vi.hoisted(() => ({ mode: 'legacy' as 'legacy' | 'enforced' | 'throw' }));
vi.mock('@foker/engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('@foker/engine')>();
  return {
    ...real,
    resolveAuthz: async (...args: Parameters<typeof real.resolveAuthz>) => {
      if (authz.mode === 'throw') throw new Error('registry unreadable');
      if (authz.mode === 'enforced') return { mode: 'enforced' } as Awaited<ReturnType<typeof real.resolveAuthz>>;
      return real.resolveAuthz(...args);
    },
  };
});

const cls = (changed: string[], itemScope: string[] = ['src/**'], taskScope: string[] = []) =>
  classifyChanges({ changed, itemScope, taskScope });

describe('classifyChanges', () => {
  it('splits every category, including nested paths', () => {
    expect(
      cls([
        'src/a.ts',
        'pnpm-lock.yaml',
        'packages/x/package.json',
        'foker.config.yaml',
        'tsconfig.json',
        'apps/web/vite.config.ts',
        '.github/workflows/ci.yml',
        '.foker/policy.yaml',
        'other/a.ts',
        'docs/deep/readme.md',
        'LICENSE',
      ]),
    ).toEqual({
      related: ['src/a.ts'],
      dependency: ['packages/x/package.json', 'pnpm-lock.yaml'],
      policy: ['foker.config.yaml'],
      config: ['.foker/policy.yaml', '.github/workflows/ci.yml', 'apps/web/vite.config.ts', 'tsconfig.json'],
      unknown: ['other/a.ts'],
      independent: ['LICENSE', 'docs/deep/readme.md'],
    });
  });

  it('scope wins over the doc extension, from item or task scope', () => {
    expect(cls(['src/notes.md']).related).toEqual(['src/notes.md']);
    expect(cls(['docs/a.md'], [], ['docs/**']).related).toEqual(['docs/a.md']);
  });

  it('only exact documentation names are inert, never code that starts with them', () => {
    expect(cls(['LICENSE', 'NOTICE.txt', 'CHANGELOG.md']).independent).toEqual([
      'CHANGELOG.md',
      'LICENSE',
      'NOTICE.txt',
    ]);
    expect(cls(['LICENSE-handler.js', 'lib/CHANGELOG.ts', 'AUTHORS.json'])).toMatchObject({
      independent: [],
      unknown: ['AUTHORS.json', 'LICENSE-handler.js', 'lib/CHANGELOG.ts'],
    });
  });

  it('ignores .foker runtime dirs', () => {
    const out = cls(['.foker/autofoker/state.json', '.foker/tasks/t.json', '.foker/runs/x', '.foker/objects/ab']);
    expect(Object.values(out).flat()).toEqual([]);
  });

  it('treats code outside the scope as unknown, never independent', () => {
    expect(cls(['lib/x.ts', 'script.sh'])).toMatchObject({ unknown: ['lib/x.ts', 'script.sh'], independent: [] });
  });

  it('never trusts .txt nor docs under test/fixture directories', () => {
    const out = cls(['test/inputs.txt', 'notes.txt', 'test/fixtures/a.md', 'pkg/__snapshots__/x.md', 'e2e/readme.md']);
    expect(out.independent).toEqual([]);
    expect(out.unknown).toHaveLength(5);
  });

  it('normalizes backslashes, ./ and duplicate slashes in paths and scope globs', () => {
    const out = cls(['src\\a.md', './src//b.md', '.\\docs\\c.md'], ['.\\src\\**']);
    expect(out.related).toEqual(['src/a.md', 'src/b.md']);
    expect(out.independent).toEqual(['docs/c.md']);
    expect(cls(['src\\a.md'], ['.//src/**']).independent).toEqual([]);
    expect(cls(['docs\\x.md'], ['./docs/**']).related).toEqual(['docs/x.md']);
  });

  it('honours a custom config path as policy', () => {
    expect(
      classifyChanges({ changed: ['conf/f.yaml'], itemScope: [], taskScope: [], configPath: 'conf/f.yaml' }).policy,
    ).toEqual(['conf/f.yaml']);
  });
});

type Env = Awaited<ReturnType<typeof project>> & { item: AutofokerItem; record: VerifyOutcome; taskId: string };

async function done(): Promise<Env> {
  const env = await project();
  const task = await new TaskStore(env.root, { authzBaseDir: env.trustBaseDir }).begin({
    description: 'work',
    scope: { paths: ['src/**'] },
  });
  env.write('src/a.ts', 'export const a = 1;\n');
  const out = await submitTask(env.root, task.task_id, { trustBaseDir: env.trustBaseDir });
  expect(out.state).toBe('COMPLETED');
  commitAll(env.root, 'work');
  const item = { id: 'U01', scope: ['src/**'], task_id: task.task_id, status: 'done' } as unknown as AutofokerItem;
  const record = (await verifyTask(env.root, task.task_id, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
  return { ...env, item, record, taskId: task.task_id };
}

const OTHER_TREE = '0123456789abcdef0123456789abcdef01234567';
const withCandidate = (r: VerifyOutcome, equal: boolean | null, changed: string[]): VerifyOutcome => ({
  ...r,
  candidate: { ...r.candidate, equal, changed, tree: equal ? r.candidate.tree : OTHER_TREE },
});

describe('assessEvidence (stubs over a real record)', () => {
  let env: Env;
  beforeAll(async () => {
    env = await done();
    authz.mode = 'legacy';
  }, 120_000);
  const run = (record: VerifyOutcome, opts: { configPath?: string } = {}) =>
    assessEvidence(env.root, env.item, record, { trustBaseDir: env.trustBaseDir, ...opts });

  it('exact candidate match is current with integrity ok', async () => {
    const a = await run(withCandidate(env.record, true, []));
    expect(a).toMatchObject({ integrity: 'ok', currency: 'current', reasons: [], scope_changed: false });
    expect([a.policy_changed, a.config_changed, a.commands_changed]).toEqual([false, false, false]);
  });

  it('a later commit with the same content tree is current (HEAD alone never invalidates)', async () => {
    expect(env.record.candidate.equal).toBe(false); // manifest header carries HEAD
    expect(env.record.candidate.changed).toEqual([]);
    const a = await run(env.record);
    expect(a).toMatchObject({ integrity: 'ok', currency: 'current', reasons: [] });
  });

  it('later docs-only change is current_independent', async () => {
    const a = await run(withCandidate(env.record, false, ['docs/readme.md', 'CHANGELOG.md']));
    expect(a).toMatchObject({ integrity: 'ok', currency: 'current_independent', reasons: [] });
    expect(a.changes.independent).toEqual(['CHANGELOG.md', 'docs/readme.md']);
  });

  it.each([
    ['related file', ['src/b.ts'], 'related_files_changed'],
    ['unrelated code', ['lib/x.ts'], 'unknown_files_changed'],
    ['lockfile', ['pnpm-lock.yaml'], 'dependency_files_changed'],
    ['policy file', ['foker.config.yaml'], 'policy_files_changed'],
    ['config file', ['tsconfig.json'], 'config_files_changed'],
  ])('%s requires revalidation', async (_n, changed, reason) => {
    const a = await run(withCandidate(env.record, false, [...changed, 'docs/a.md']));
    expect(a.currency).toBe('revalidation_required');
    expect(a.integrity).toBe('ok');
    expect(a.reasons).toContain(reason);
  });

  it('unavailable change list requires revalidation', async () => {
    const a = await run(withCandidate(env.record, false, []));
    expect(a.currency).toBe('revalidation_required');
    expect(a.reasons).toContain('changes_unknown');
  });

  it('scope changed on the item requires revalidation', async () => {
    const a = await assessEvidence(env.root, { ...env.item, scope: ['src/**', 'extra/**'] }, env.record, {
      trustBaseDir: env.trustBaseDir,
    });
    expect(a.currency).toBe('revalidation_required');
    expect(a.scope_changed).toBe(true);
    expect(a.reasons).toContain('scope_changed');
  });

  it('unknown policy digest (unreadable config) requires revalidation', async () => {
    const a = await run(env.record, { configPath: 'missing.yaml' });
    expect(a.currency).toBe('revalidation_required');
    expect(a.policy_changed).toBeNull();
    expect(a.reasons).toContain('policy_unknown');
  });

  it('tampered evidence is invalid', async () => {
    const a = await run({ ...env.record, evidence: { ok: false, problems: ['hash mismatch'] }, matches: false });
    expect(a).toMatchObject({ integrity: 'failed', currency: 'invalid' });
  });

  it.each(['legacy', 'missing'] as const)('%s evidence never counts as current', async (integrity) => {
    const a = await run({ ...env.record, integrity, evidence: { ok: null, problems: [] } });
    expect(a.integrity).toBe(integrity);
    expect(a.currency).toBe('revalidation_required');
  });

  it('differing rerun results require revalidation', async () => {
    const a = await run({ ...env.record, results: { ...env.record.results, rerun: true, equal: false } });
    expect(a.currency).toBe('revalidation_required');
    expect(a.reasons).toContain('results_changed');
  });

  it('enforced mode downgrades independent changes; unreadable mode too', async () => {
    const record = withCandidate(env.record, false, ['docs/readme.md']);
    authz.mode = 'enforced';
    expect(await run(record)).toMatchObject({ currency: 'revalidation_required' });
    expect((await run(record)).reasons).toContain('enforced_requires_exact_match');
    expect((await run(withCandidate(env.record, true, []))).currency).toBe('current');
    authz.mode = 'throw';
    expect((await run(record)).reasons).toContain('authority_unknown');
    authz.mode = 'legacy';
  });
});

describe('assessEvidence (real repo)', () => {
  it('commit of an unrelated docs file after done keeps the evidence current_independent', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('docs/notes.md', '# later\n');
    commitAll(env.root, 'docs');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    expect(record.matches).toBe(false); // engine semantics untouched
    const a = await assessEvidence(env.root, env.item, record, { trustBaseDir: env.trustBaseDir });
    expect(a).toMatchObject({ integrity: 'ok', currency: 'current_independent', reasons: [] });
    expect(a.changes.independent).toEqual(['docs/notes.md']);
  }, 120_000);

  it('commit of a change inside the scope requires revalidation', async () => {
    authz.mode = 'legacy';
    const env = await done();
    writeFileSync(join(env.root, 'src/a.ts'), 'export const a = 2;\n');
    commitAll(env.root, 'edit');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    const a = await assessEvidence(env.root, env.item, record, { trustBaseDir: env.trustBaseDir });
    expect(a).toMatchObject({ integrity: 'ok', currency: 'revalidation_required' });
    expect(a.reasons).toContain('related_files_changed');
  }, 120_000);

  it('a changed policy file requires revalidation through the sealed digests', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write(
      'foker.config.yaml',
      'version: 1\nvalidation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\npolicy:\n  protected_paths: [secrets/**]\n',
    );
    commitAll(env.root, 'policy');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    const a = await assessEvidence(env.root, env.item, record, { trustBaseDir: env.trustBaseDir });
    expect(a.currency).toBe('revalidation_required');
    expect(a.reasons).toContain('policy_files_changed');
    expect(a.policy_changed).toBe(true);
  }, 120_000);
});

describe('assessEvidence independence proof', () => {
  it('a doc referenced by a tracked test file is unproven: revalidation required', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('test/reads.test.ts', "readFileSync('docs/inputs.md');\n");
    env.write('docs/inputs.md', '# input\n');
    commitAll(env.root, 'doc used by a test');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    const a = await assessEvidence(
      env.root,
      env.item,
      { ...record, candidate: { ...record.candidate, changed: ['docs/inputs.md'] } },
      { trustBaseDir: env.trustBaseDir },
    );
    expect(a.currency).toBe('revalidation_required');
    expect(a.reasons).toContain('independence_unproven');
    expect(a.changes.independent).toEqual([]);
    expect(a.changes.unknown).toEqual(['docs/inputs.md']);
  }, 120_000);

  it('a doc referenced only by basename also counts', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('scripts/build.sh', 'cat guide.md\n');
    env.write('docs/guide.md', '# g\n');
    commitAll(env.root, 'guide');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    const a = await assessEvidence(
      env.root,
      env.item,
      { ...record, candidate: { ...record.candidate, changed: ['docs/guide.md'] } },
      { trustBaseDir: env.trustBaseDir },
    );
    expect(a.reasons).toContain('independence_unproven');
  }, 120_000);

  it('a reference past the first megabyte of a large text file still counts', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('scripts/big.js', `${'// pad\n'.repeat(200_000)}readFileSync('docs/late.md');\n`);
    env.write('docs/late.md', '# late\n');
    commitAll(env.root, 'late');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    const a = await assessEvidence(
      env.root,
      env.item,
      { ...record, candidate: { ...record.candidate, changed: ['docs/late.md'] } },
      { trustBaseDir: env.trustBaseDir },
    );
    expect(a.reasons).toContain('independence_unproven');
    expect(a.currency).toBe('revalidation_required');
  }, 120_000);

  it('a doc read through its directory or an extension glob counts as referenced', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('scripts/list.js', "readdirSync('notes');\n");
    env.write('scripts/walk.js', "walk('guides');\n");
    env.write('guides/deep/b.md', '# b\n');
    env.write('scripts/glob.js', "glob('**/*.rst');\n");
    env.write('notes/a.md', '# a\n');
    env.write('manual.rst', 'x\n');
    commitAll(env.root, 'globs');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    for (const doc of ['notes/a.md', 'manual.rst', 'guides/deep/b.md']) {
      const a = await assessEvidence(
        env.root,
        env.item,
        { ...record, candidate: { ...record.candidate, changed: [doc] } },
        { trustBaseDir: env.trustBaseDir },
      );
      expect(a.reasons).toContain('independence_unproven');
    }
  }, 120_000);

  it('an untracked script that reads the doc counts as a reference', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('docs/untracked-ref.md', '# u\n');
    commitAll(env.root, 'doc');
    env.write('tools/local.js', "readFileSync('untracked-ref.md');\n"); // never committed
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    const a = await assessEvidence(
      env.root,
      env.item,
      { ...record, candidate: { ...record.candidate, changed: ['docs/untracked-ref.md'] } },
      { trustBaseDir: env.trustBaseDir },
    );
    expect(a.reasons).toContain('independence_unproven');
  }, 120_000);

  it('a document run as a program is searched, and is never inert itself', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('runner.md', '#!/bin/sh\ncat guide-x.md\n');
    env.write('guide-x.md', '# g\n');
    commitAll(env.root, 'docs as programs');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    for (const doc of ['guide-x.md', 'runner.md']) {
      const a = await assessEvidence(
        env.root,
        env.item,
        { ...record, candidate: { ...record.candidate, changed: [doc] } },
        { trustBaseDir: env.trustBaseDir },
      );
      expect(a.reasons).toContain('independence_unproven');
    }
  }, 120_000);

  it('Foker run data mentioning a doc is not a reference', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('.foker/autofoker/state.json', '{"title":"documentar docs/solo.md"}\n');
    env.write('docs/solo.md', '# s\n');
    commitAll(env.root, 'run data');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    const a = await assessEvidence(
      env.root,
      env.item,
      { ...record, candidate: { ...record.candidate, changed: ['docs/solo.md'] } },
      { trustBaseDir: env.trustBaseDir },
    );
    expect(a.reasons).not.toContain('independence_unproven');
  }, 120_000);

  it('an unreferenced doc stays independent', async () => {
    authz.mode = 'legacy';
    const env = await done();
    env.write('docs/lonely.md', '# l\n');
    commitAll(env.root, 'lonely');
    const record = (await verifyTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir })) as VerifyOutcome;
    const a = await assessEvidence(
      env.root,
      env.item,
      { ...record, candidate: { ...record.candidate, changed: ['docs/lonely.md'] } },
      { trustBaseDir: env.trustBaseDir },
    );
    expect(a).toMatchObject({ currency: 'current_independent', reasons: [] });
  }, 120_000);

  it('an in-scope doc with backslash paths and a .\\src\\** scope is related, never independent', async () => {
    authz.mode = 'legacy';
    const env = await done();
    const a = await assessEvidence(
      env.root,
      { ...env.item, scope: ['.\\src\\**'] },
      withCandidate(env.record, false, ['src\\a.md']),
      { trustBaseDir: env.trustBaseDir },
    );
    expect(a.changes.independent).toEqual([]);
    expect(a.changes.related).toEqual(['src/a.md']);
    expect(a.currency).toBe('revalidation_required');
  }, 120_000);
});
