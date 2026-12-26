import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertUnprotectedScope, requiredChecks } from '@foker/engine';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addTasks,
  buildRequest,
  confirmPersonStep,
  createPlan,
  migrationStatus,
  StateStore,
  startMigration,
} from '../src/index.js';
import { findEntries } from '../src/migration/entries.js';

// What an independent review of this change found: each case failed before its fix.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
function write(root: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
function project(files: Record<string, string>): string {
  const base = mkdtempSync(join(tmpdir(), 'foker-review-'));
  dirs.push(base);
  const root = write(join(base, 'app'), { 'foker.config.yaml': 'version: 1\n', ...files });
  const git = (...a: string[]) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-q', '--no-verify', '-m', 'Original');
  return root;
}
const TERMINAL = { origin: { kind: 'terminal' } as const, actor: 'cli:person' };

describe('entries that need a component', () => {
  it.each([
    ['server.cjs', { 'package.json': '{"scripts":{"start":"node server.cjs"}}', 'server.cjs': 'x.createServer(f)' }],
    ['src/main.mts', { 'package.json': '{"scripts":{"start":"tsx src/main.mts"}}', 'src/main.mts': 'export {};' }],
    [
      'arranque.sh',
      { Dockerfile: 'ENTRYPOINT ["./arranque.sh"]\n', 'arranque.sh': 'node app.js\n', 'app.js': 'x.createServer(f)' },
    ],
  ])('%s', async (entry, files) => {
    const { inventory, plan } = await createPlan(project(files), buildRequest('Node a NestJS', {}), { dryRun: true });
    expect(inventory.components.flatMap((c) => c.sources)).toContain(entry);
    expect(plan.issues.map((i) => i.id)).not.toContain('entry-not-covered');
  });
  it('reads a compose file with anchors', () => {
    const files = {
      'compose.yaml': 'x: &a\n  command: node uno.js\nservices:\n  web:\n    <<: *a\n',
      'uno.js': '1',
    };
    expect(findEntries(Object.keys(files), new Map(Object.entries(files))).entries.map((e) => e.file)).toEqual([
      'uno.js',
    ]);
  });
  it('takes time in proportion to the size of the file', () => {
    const lines = '\n'.repeat(250_000);
    const cases: Record<string, string> = {
      'a.rs': lines,
      Dockerfile: lines,
      'pyproject.toml': lines,
      'fly.toml': lines,
      Makefile: `run:\n${'\t'.repeat(100_000)}\n`,
      'package.json': JSON.stringify({ scripts: { start: 'a '.repeat(60_000) } }),
      'b.js': `${'a '.repeat(60_000)}listen`,
    };
    const start = performance.now();
    findEntries(Object.keys(cases), new Map(Object.entries(cases)));
    // Before the fix one of these files took half a minute.
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe('steps of a person', () => {
  const list = [
    { title: 'base work', scope: ['src/**'], deps: [] },
    { title: 'edit settings', scope: ['app/**', 'foker.config.yaml'], deps: ['base work'] },
    { title: 'only protected', scope: ['foker.config.yaml'], deps: ['base work'] },
  ];
  it('a step of a person waits for the same work as its task', async () => {
    const root = project({});
    const first = await addTasks(root, list, { defaultScope: ['src/**'] });
    expect(Object.fromEntries(first.added.map((a) => [a.id, a.deps]))).toEqual({
      U01: [],
      U02: ['U01'],
      U03: ['U01'],
      U04: ['U01'],
    });
    for (const id of ['U03', 'U04'])
      await expect(confirmPersonStep(root, id, TERMINAL)).rejects.toMatchObject({ code: 'FKR-TSK-002' });
    // Whoever comes later waits for the task and for its step too.
    const later = await addTasks(root, [{ title: 'afterwards', scope: ['x/**'], deps: ['edit settings'] }], {
      defaultScope: ['src/**'],
    });
    expect(later.added[0]?.deps).toEqual(['U02', 'U03']);
    const store = new StateStore(root);
    await store.update(async (state) => {
      for (const i of state.items) if (i.id === 'U01') i.status = 'done';
    });
    expect((await confirmPersonStep(root, 'U03', TERMINAL)).status).toBe('done');
  });
  it('a scope that only takes paths out is refused', async () => {
    const root = project({});
    await expect(
      addTasks(root, [{ title: 'nothing', scope: ['!src/**'] }], { defaultScope: ['src/**'] }),
    ).rejects.toMatchObject({
      code: 'FKR-INP-001',
    });
  });
});

describe('controls that stay as strict as before', () => {
  it('an exclusion at the root does not cover the same name in a folder', () => {
    expect(() => assertUnprotectedScope(['**', '!{secret.json,a/b}'], ['secret.json'])).toThrow(
      /FKR-POL-002|protegido/,
    );
    expect(() => assertUnprotectedScope(['**', '!secret.json'], ['secret.json'])).not.toThrow();
    expect(() => assertUnprotectedScope(['**', '!**/secret.json'], ['secret.json'])).not.toThrow();
  });
  it('only the policy says that another check is enough', async () => {
    const checks = { 'test-fixtures': { run: ['a'] }, 'build-docs': { run: ['b'] } };
    const { run, absent } = await requiredChecks(project({ 'a.js': '1' }), { checks }, ['test', 'build']);
    expect(run).toEqual([]);
    expect(absent.map((c) => c.alternatives)).toEqual([[], []]);
  });
  it('the evaluator names a file that appears while Foker is installed', () => {
    const script = fileURLToPath(new URL('../../../scripts/eval-migration.mjs', import.meta.url));
    const base = mkdtempSync(join(tmpdir(), 'foker-review-'));
    dirs.push(base);
    const folder = join(base, 'case');
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    expect(run('prepare', 'node-polls', folder).status).toBe(0);
    write(join(folder, 'project'), { 'evil.js': '1', '.claude/agents/a.md': 'x', 'foker.config.yaml': 'version: 1\n' });
    expect(run('installed', 'node-polls', folder).status).toBe(0);
    const graded = JSON.parse(run('grade', 'node-polls', folder).stdout);
    expect(graded).toMatchObject({
      original_intact: false,
      unexpected: { added: ['evil.js'], changed: [], removed: [] },
    });
  });
});

describe('a closed task is not a proof', () => {
  it('the migration is not finished, nor implemented, while nothing proves it', async () => {
    const root = project({
      'package.json': '{"scripts":{"start":"node server.js"}}',
      'server.js': "require('http').createServer((q, r) => r.end('x')).listen(1);",
    });
    const plan = await createPlan(root, buildRequest('Node a NestJS', {}));
    const { migration } = await startMigration(root, plan.id);
    const place = migration.workspace?.path ?? '';
    await new StateStore(place).update(async (state) => {
      for (const i of state.items) i.status = 'done';
    });
    const status = await migrationStatus(place);
    const withParts = status.increments.filter((i) =>
      status.migration.plan.increments.some((p) => p.id === i.id && p.components.length),
    );
    expect(withParts.length).toBeGreaterThan(0);
    for (const i of withParts) expect(i.state, i.title).toBe('in_progress');
    expect(status.state).toBe('in_progress');
    expect(status.pending.map((p) => p.reason).join()).toMatch(/is missing/);
  });
});
