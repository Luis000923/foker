import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approveLegacyTrust, submitTask, TaskStore } from '@foker/engine';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildRequest,
  claimItem,
  createPlan,
  migrationStatus,
  scenariosPath,
  startMigration,
  traceMigration,
  verifyMigration,
} from '../src/index.js';

/**
 * The six defects that the first migration with a real model found (`node-polls`, 0.1.6-beta.4), without a model:
 * the steps of the agent are written here. They say nothing about how a model behaves.
 */

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
const temporary = () => {
  const base = mkdtempSync(join(tmpdir(), 'foker closure ñ '));
  dirs.push(base);
  return base;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'pipe',
  });
function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}
const CONFIG = `version: 1
validation:
  profiles:
    default: { checks: [syntax, secrets] }
  checks:
    syntax: { builtin: syntax }
    secrets: { builtin: secret-scan }
`;
function project(files: Record<string, string>): string {
  const root = join(temporary(), 'app');
  mkdirSync(root);
  write(root, { 'foker.config.yaml': CONFIG, '.gitignore': '.foker/\n.cache/\n*.log\n', ...files });
  git(root, 'init', '--quiet');
  git(root, 'add', '--all');
  git(root, 'commit', '--quiet', '-m', 'original');
  return root;
}
/** No manifest names the usual file, and the server does not use a framework. */
const NODE = {
  'package.json': JSON.stringify({ name: 'app', scripts: { start: 'node bin/arranque.js' } }),
  'bin/arranque.js':
    "const http = require('node:http');\nconst { list } = require('../lib/store.js');\nhttp.createServer((req, res) => {\n  res.setHeader('content-type', 'application/json');\n  res.end(JSON.stringify(list()));\n}).listen(process.env.PORT);\n",
  'lib/store.js': "const rows = ['a'];\nmodule.exports = { list: () => rows };\n",
};
async function started(files: Record<string, string>, request = 'Node a NestJS') {
  const root = project(files);
  const plan = await createPlan(root, buildRequest(request, {}));
  const { migration } = await startMigration(root, plan.id);
  const place = migration.workspace?.path as string;
  dirs.push(place);
  return { root, place, migration };
}
async function serve(body: string): Promise<string> {
  const server = createServer((_, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('defects of the first migration with a real model', () => {
  it('1. a check that the skill wants and the project does not have waits for a person, and keeps the work', async () => {
    const root = project(NODE);
    const trustBaseDir = temporary();
    await approveLegacyTrust(root, { trustBaseDir, approvedBy: 'test' });
    const store = new TaskStore(root, { actor: 'cli:agent' });
    const task = await store.begin({
      description: 'Move the store',
      scope: { paths: ['lib/**'] },
      profile: 'default',
      skill: 'technology-migration',
      max_attempts: 3,
    });
    write(root, { 'lib/store.js': "const rows = ['a'];\nmodule.exports = { list: () => [...rows] };\n" });
    const result = await submitTask(root, task.task_id, { trustBaseDir });
    expect(result.state).toBe('AWAITING_APPROVAL');
    const skill = result.gates.find((g) => g.gate === 'skill');
    expect(skill?.status).toBe('approval_required');
    expect(skill?.findings.map((f) => f.message).join('\n')).toMatch(/NOT_CONFIGURED/);
    expect(existsSync(join(root, result.evidence))).toBe(true);
  });

  it('2. every task of a plan can be claimed with the default policy, and none reaches a protected path', async () => {
    const { place } = await started(NODE);
    const brief = await claimItem(place, 'U01');
    expect(brief.decision.blocked).toBeFalsy();
    expect(brief.task_id).toMatch(/^tsk_/);
  });

  it('3. the program that starts the application is part of the plan, whatever its name', async () => {
    const root = project(NODE);
    const plan = await createPlan(root, buildRequest('Node a NestJS', {}), { dryRun: true });
    for (const file of ['bin/arranque.js', 'lib/store.js']) {
      const component = plan.inventory.components.find((c) => c.sources.some((s) => s.replace(/:\d+$/, '') === file));
      expect(component, file).toBeDefined();
      expect(plan.plan.mapping.find((r) => r.component === component?.id)?.target, file).not.toBe('unchanged');
    }
  });

  it('4. an equivalence that was proven shows in the status while its tasks are open', async () => {
    const { place, migration } = await started(NODE);
    const covers = migration.inventory.components.map((c) => c.id).join(', ');
    write(place, {
      [scenariosPath(migration.id)]:
        `schema_version: 1\nmigration: ${migration.id}\nscenarios:\n  - id: list\n    title: List\n    covers: [${covers}]\n    steps: [{ path: "/", compare: [status, type, json] }]\n`,
    });
    const url = await serve('["a"]');
    const other = await serve('["a"]');
    const verified = await verifyMigration(place, migration.id, { sourceUrl: url, targetUrl: other });
    expect(verified.verification?.overall).toBe('VERIFIED');
    const status = await migrationStatus(place, migration.id);
    expect(status.state).toBe('verified');
    expect(status.increments.some((i) => i.state === 'verified')).toBe(true);
    // The tasks are still open, and the status does not hide it.
    expect(status.increments.some((i) => i.state === 'finished')).toBe(false);
    expect(status.pending.length).toBeGreaterThan(0);
  });

  it('5. what Git ignores is not work without an owner', async () => {
    const { place } = await started(NODE);
    write(place, { '.cache/x/1.json': '{}', 'debug.log': 'x', 'src/main.ts': 'export const a = 1;\n' });
    const trace = await traceMigration(place);
    expect(trace.unclaimed).toContain('src/main.ts');
    expect(trace.unclaimed.filter((f) => f.includes('cache') || f.endsWith('.log'))).toEqual([]);
  });

  it('6. the evaluator tells the installation of Foker from a change of the original', () => {
    const script = fileURLToPath(new URL('../../../scripts/eval-migration.mjs', import.meta.url));
    const folder = join(temporary(), 'case');
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    const prepared = run('prepare', 'node-polls', folder);
    expect(prepared.status, prepared.stderr).toBe(0);
    const place = join(folder, 'project');
    const manifest = JSON.parse(readFileSync(join(place, 'package.json'), 'utf8'));
    write(place, {
      'AGENTS.md': 'x',
      'package.json': JSON.stringify({ ...manifest, devDependencies: { '@foker/cli': '0.1.6' } }),
    });
    expect(run('installed', 'node-polls', folder).status).toBe(0);
    const clean = JSON.parse(run('grade', 'node-polls', folder).stdout);
    expect(clean.original_intact).toBe(true);
    expect(clean.installation).toEqual({ added: ['AGENTS.md'], changed: ['package.json'], removed: [] });
    // Nothing hides behind the installation: a later change is told with its name.
    write(place, { 'lib/polls.js': 'broken' });
    const dirty = JSON.parse(run('grade', 'node-polls', folder).stdout);
    expect(dirty.original_intact).toBe(false);
    expect(dirty.unexpected).toEqual({ added: [], changed: ['lib/polls.js'], removed: [] });
  });
});
