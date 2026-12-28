/**
 * Whole migrations through the public commands, from the plan to closed tasks. THE AGENT IS SIMULATED: its steps are
 * written here and no model takes part, so this proves what Foker lets an agent do, and nothing about how a model works.
 * The answers of a person (trust, approval) go through the interactive confirmation of the CLI.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { confirmPersonStep } from '@foker/autofoker';
import { afterAll, describe, expect, it } from 'vitest';
import { listenFetchable } from '../../../scripts/lib/listen.mjs';
import { policyCheckCommand } from '../src/commands/policy.js';
import { type IO, main } from '../src/main.js';

const dirs: string[] = [];
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
const temporary = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@example.test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  );
function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}
async function serve(body: string): Promise<string> {
  const create = () =>
    createServer((_, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(body);
    });
  const { server, port } = await listenFetchable(create);
  servers.push(server);
  return `http://127.0.0.1:${port}`;
}
/** Every file that is not of Git or of Foker, to prove that the original stays as it was. */
function fingerprint(root: string): string {
  const hash = createHash('sha256');
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }).sort((a, b) =>
    join(a.parentPath, a.name) < join(b.parentPath, b.name) ? -1 : 1,
  )) {
    const path = join(entry.parentPath, entry.name).slice(root.length + 1);
    if (!entry.isFile() || /^(\.git|\.foker|foker)[\\/]/.test(path)) continue;
    hash.update(`${path}\0`).update(readFileSync(join(root, path)));
  }
  return hash.digest('hex');
}

// biome-ignore lint/suspicious/noExplicitAny: the JSON of the commands, read as an external program would.
type Data = any;
interface Case {
  name: string;
  request: string;
  files: Record<string, string>;
  /** Files that the plan must hold. */
  held: string[];
  /** The new code: any component may name these files. */
  target: Record<string, string>;
  /** Lines under `validation:` that a person writes, or nothing to work without them. */
  policy?: string;
}

const NODE: Case = {
  name: 'Node without a framework to NestJS, no lint and no tests',
  request: 'Migra de Node a NestJS',
  files: {
    'package.json': '{ "name": "app", "private": true, "scripts": { "start": "node bin/arranque.js" } }\n',
    'bin/arranque.js':
      "const http = require('node:http');\nconst { list } = require('../lib/store.js');\nhttp.createServer((req, res) => {\n  if (req.url === '/items') return res.end(JSON.stringify(list()));\n  res.statusCode = 404;\n  res.end();\n}).listen(process.env.PORT);\n",
    'lib/store.js': "const rows = ['a'];\nmodule.exports = { list: () => rows };\n",
  },
  held: ['bin/arranque.js', 'lib/store.js'],
  target: { 'src/main.ts': 'export const items = (): string[] => ["a"];\n' },
};
const PHP: Case = {
  name: 'traditional PHP to Laravel, without manifests',
  request: 'Migra mi página PHP a Laravel',
  files: {
    'index.php': '<?php\nrequire "inc/db.php";\necho json_encode(todos());\n',
    'inc/db.php': '<?php\nfunction todos() { return ["a"]; }\n',
  },
  held: ['index.php', 'inc/db.php'],
  target: { 'app/Items.php': '<?php\nfunction items(): array { return ["a"]; }\n' },
};
const JQUERY: Case = {
  name: 'jQuery to React, and the server stays',
  request: 'Pasa de jQuery a React',
  files: {
    'package.json': '{ "name": "app", "private": true, "dependencies": { "jquery": "3.7.1" } }\n',
    'index.html': '<!doctype html><title>x</title><div id="app"></div><script src="js/panel.js"></script>\n',
    'js/panel.js': "$(function () { $('#app').text('a'); });\n",
  },
  held: ['js/panel.js'],
  target: { 'src/panel.js': 'export const text = () => "a";\n' },
};
const EXPRESS: Case = {
  name: 'Express to FastAPI, an entry with an unusual name',
  request: 'Migra de Express a FastAPI',
  files: {
    'package.json': '{ "name": "app", "private": true, "dependencies": { "express": "4.19.2" } }\n',
    Procfile: 'web: node servicio/nucleo.js\n',
    'servicio/nucleo.js':
      "const express = require('express');\nconst app = express();\napp.get('/items', (q, r) => r.json(require('./datos').all()));\napp.listen(process.env.PORT);\n",
    'servicio/datos.js': "exports.all = () => ['a'];\n",
  },
  held: ['servicio/nucleo.js', 'servicio/datos.js'],
  target: { 'api/main.py': 'def items():\n    return ["a"]\n' },
};

async function journey(c: Case, commit = true, mode = 'auto') {
  const home = temporary('foker journey ');
  const root = join(home, 'app ñ');
  const trustBaseDir = join(home, 'trust');
  mkdirSync(root);
  write(root, c.files);
  /** `person`: the command runs in a terminal and somebody answers yes. */
  const run = async (cwd: string, args: string[], person = false) => {
    const out: string[] = [];
    const io: IO = {
      stdout: (t) => out.push(t),
      stderr: () => {},
      isTTY: person,
      trustBaseDir,
      ...(person ? { confirm: async () => true } : {}),
    };
    const code = await main([...args, '--json', '--cwd', cwd], { PATH: process.env['PATH'] ?? '' }, io);
    const text = out.join('');
    return { code, body: JSON.parse(text.slice(text.indexOf('{'))) as { data: Data; errors: { code: string }[] } };
  };
  git(root, 'init', '--quiet');
  git(root, 'add', '--all');
  git(root, 'commit', '--quiet', '-m', 'original');
  expect((await run(root, ['init', '--ci', '--skip-spec', '--targets', 'codex'])).code).toBe(0);
  if (c.policy) {
    const path = join(root, 'foker.config.yaml');
    writeFileSync(path, readFileSync(path, 'utf8').replace(/^validation:\n/m, `validation:\n${c.policy}`));
  }
  if (commit) {
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '-m', 'foker');
  }
  const before = fingerprint(root);
  const plan = await run(root, ['migrate', c.request, '--mode', mode]);
  expect(plan.code, JSON.stringify(plan.body.errors)).toBe(0);
  const start = await run(root, ['migrate', '--start']);
  expect(start.code, JSON.stringify(start.body.errors)).toBe(0);
  const place = start.body.data.migration.workspace.path as string;
  return { root, place, run, before, plan: plan.body.data, start: start.body.data };
}
type Journey = Awaited<ReturnType<typeof journey>>;

/** The simulated agent: claims each task, writes its files, submits, and never answers for the person. */
async function work(j: Journey, c: Case, options: { approve: boolean; stopAfter?: number }): Promise<string[]> {
  const states: string[] = [];
  for (let n = 0; n < 40 && states.length < (options.stopAfter ?? 40); n++) {
    const next = (await j.run(j.place, ['autofoker', 'next'])).body.data;
    const item = next.ready?.[0]?.id ?? next.items?.[0]?.id ?? next[0]?.id;
    if (!item) break;
    const claim = await j.run(j.place, ['autofoker', 'claim', item]);
    expect(claim.code, `${item} ${JSON.stringify(claim.body.errors)}`).toBe(0);
    const task = claim.body.data.task_id as string;
    // The unit that moves the code: the only one of a small migration, or the one after the record of the original.
    if (n === Math.min(1, j.plan.plan.increments.length - 1)) write(j.place, c.target);
    else write(j.place, { [`notes/${item}.md`]: `# ${item}\n` });
    let sent = await j.run(j.place, ['task', 'submit', task]);
    if (sent.body.data.state === 'AWAITING_APPROVAL' && options.approve) {
      expect((await j.run(j.place, ['task', 'approve', task, '--reason', 'reviewed'], true)).code).toBe(0);
      sent = await j.run(j.place, ['task', 'status', task]);
    }
    states.push(sent.body.data.state);
    await j.run(j.place, ['autofoker', 'reconcile']);
    if (sent.body.data.state !== 'COMPLETED') break;
    git(j.place, 'add', '--all');
    git(j.place, 'commit', '--quiet', '-m', item);
  }
  return states;
}
async function verify(j: Journey): Promise<number> {
  const id = j.start.migration.id as string;
  const covers = j.plan.inventory.components.map((x: { id: string }) => x.id).join(', ');
  write(j.place, {
    [`foker/migrations/${id}/scenarios.yaml`]: `schema_version: 1\nmigration: ${id}\nscenarios:\n  - id: items\n    title: Items\n    covers: [${covers}]\n    steps: [{ path: "/items", compare: [status, type, json] }]\n`,
  });
  const [a, b] = [await serve('["a"]'), await serve('["a"]')];
  return (await j.run(j.place, ['migrate', '--verify', '--source-url', a, '--target-url', b])).code;
}
const hasPhp = spawnSync('php', ['--version']).status === 0;
const POLICY = '  alternatives:\n    typecheck: [syntax]\n    lint: [syntax, security]\n    test: [syntax, secrets]\n';

describe('a whole migration with public commands and a simulated agent', () => {
  for (const [c, mode] of [
    [NODE, 'auto'],
    [NODE, 'advanced'],
    [PHP, 'auto'],
    [JQUERY, 'auto'],
    [EXPRESS, 'advanced'],
  ] as const)
    it.concurrent(`${c.name}, ${mode}: every task closes with the policy that a person approved`, async () => {
      const j = await journey({ ...c, policy: POLICY }, true, mode);
      const held = j.plan.inventory.components.flatMap((x: { sources: string[] }) =>
        x.sources.map((s) => s.replace(/:\d+$/, '')),
      );
      for (const file of c.held) expect(held).toContain(file);
      expect(j.plan.inventory.unassigned).toEqual([]);
      expect((await j.run(j.place, ['trust'], true)).code).toBe(0);
      const states = await work(j, c, { approve: false });
      if (c === PHP && !hasPhp) {
        // The accepted alternative needs `php`: what could not run is not a pass, so the task waits for the person.
        expect(states).toEqual(['AWAITING_APPROVAL']);
        return;
      }
      expect(new Set(states)).toEqual(new Set(['COMPLETED']));
      expect(states).toHaveLength(j.plan.plan.increments.length);
      // Closed tasks do not prove that it works the same.
      expect((await j.run(j.place, ['migrate', '--status'])).body.data.state).not.toBe('finished');
      expect(await verify(j)).toBeLessThanOrEqual(6);
      const status = (await j.run(j.place, ['migrate', '--status'])).body.data;
      expect(status.pending).toEqual([]);
      if (c === NODE) expect(status.migration.verification.overall).toBe('VERIFIED');
      if (status.migration.verification.overall === 'VERIFIED') expect(status.state).toBe('finished');
      expect(fingerprint(j.root)).toBe(j.before);
    }, 120_000);

  it('no lint and no tests, and no policy: each task keeps its work and waits for the person', async () => {
    const j = await journey(NODE, true, 'advanced');
    expect(j.start.readiness.absent.map((x: { check: string }) => x.check)).toEqual(['lint', 'test']);
    await j.run(j.place, ['trust'], true);
    expect(await work(j, NODE, { approve: false })).toEqual(['AWAITING_APPROVAL']);
    const status = (await j.run(j.place, ['migrate', '--status'])).body.data;
    expect(status.increments[0]).toMatchObject({ state: 'blocked', evidence: { task_state: 'AWAITING_APPROVAL' } });
    // The agent cannot approve for the person.
    const task = status.increments[0].evidence.task;
    const own = await j.run(j.place, ['task', 'approve', task, '--reason', 'fine']);
    expect(own.code).not.toBe(0);
    expect((await j.run(j.place, ['task', 'status', task])).body.data.state).toBe('AWAITING_APPROVAL');
    expect((await j.run(j.place, ['task', 'approve', task, '--reason', 'reviewed'], true)).code).toBe(0);
    await j.run(j.place, ['autofoker', 'reconcile']);
    const after = (await j.run(j.place, ['migrate', '--status'])).body.data;
    expect(after.increments[0].state).toBe('finished');
  }, 60_000);

  it('an interrupted migration goes on from another session, and cancelling does not hide what was proven', async () => {
    const j = await journey({ ...NODE, policy: POLICY }, true, 'advanced');
    await j.run(j.place, ['trust'], true);
    expect(await work(j, NODE, { approve: false, stopAfter: 2 })).toEqual(['COMPLETED', 'COMPLETED']);
    // A session dies with a task in its hands. The next one sees it and closes it without another task.
    const third = j.start.migration.workspace.items['M03'];
    const claim = await j.run(j.place, ['autofoker', 'claim', third]);
    // At the end of a session the hook asks to submit, and offers to cancel only to abandon the work.
    const ended = { cwd: j.place, flags: { hook: 'claude-code', event: 'stop' }, args: [], env: {} };
    const stdin = async () => JSON.stringify({ hook_event_name: 'Stop', cwd: j.place });
    const answer = await policyCheckCommand.run({ ...ended, stdin } as never);
    expect(answer.human).toMatch(/"decision":"block".*foker task submit.*solo para abandonar/);
    expect((await j.run(j.place, ['autofoker', 'claim', third])).code).not.toBe(0);
    const brief = await j.run(j.place, ['autofoker', 'brief', third]);
    expect(brief.body.data.task_id).toBe(claim.body.data.task_id);
    expect(await verify(j)).toBe(0);
    const once = (await j.run(j.place, ['migrate', '--status'])).body.data;
    expect(once.state).toBe('verified');
    expect(once.increments.map((i: { state: string }) => i.state).slice(0, 2)).toEqual(['finished', 'finished']);
    await j.run(j.place, ['autofoker', 'cancel', third]);
    const twice = (await j.run(j.place, ['migrate', '--status'])).body.data;
    expect(twice.state).toBe('verified');
    expect(twice.increments[2].state).toBe('cancelled');
    expect(twice.increments[2].evidence.verdicts).toEqual(once.increments[2].evidence.verdicts);
    // Reading it again changes nothing.
    const { data } = (await j.run(j.place, ['migrate', '--status'])).body;
    expect(data).toEqual(twice);
    await j.run(j.place, ['autofoker', 'reconcile']);
    await j.run(j.place, ['autofoker', 'reconcile']);
    expect((await j.run(j.place, ['migrate', '--status'])).body.data.increments).toEqual(twice.increments);
  }, 120_000);

  it('a configuration that nobody committed is told before the work, with the way out', async () => {
    const j = await journey(NODE, false);
    expect(j.start.readiness.ready).toBe(false);
    expect(j.start.readiness.uncommitted).toContain('foker.config.yaml');
    expect(j.start.readiness.trust).toBe('foker trust');
  }, 60_000);

  it('a Node workspace without its dependencies cannot run Foker, and the start says how to install them', async () => {
    const manifest = '{ "name": "app", "private": true, "devDependencies": { "@foker/cli": "0.1.6" } }\n';
    const j = await journey({
      ...NODE,
      files: { ...NODE.files, 'package.json': manifest, 'package-lock.json': '{}\n' },
    });
    expect(j.start.readiness).toMatchObject({ install: 'npm ci', ready: false });
    await j.run(j.place, ['trust'], true);
    const again = async () => (await j.run(j.root, ['migrate', '--start'])).body.data.readiness;
    expect((await again()).install).toBe('npm ci');
    write(j.place, { 'node_modules/.bin/foker': '' });
    expect((await again()).install).toBeNull();
  }, 60_000);

  it('a task that asks for protected files leaves them to a person, and nobody else closes that step', async () => {
    const j = await journey({ ...NODE, policy: POLICY });
    await j.run(j.place, ['trust'], true);
    const added = await j.run(j.place, ['autofoker', '--tasks', 'Change the flow', '--scope', 'src/**,foker/rules.md']);
    expect(added.code, JSON.stringify(added.body.errors)).toBe(0);
    const state = JSON.parse(readFileSync(join(j.place, '.foker/autofoker/state.json'), 'utf8'));
    const step = state.items.find((i: { scope: string[] }) => i.scope.includes('foker/rules.md'));
    const task = state.items.find((i: { title: string }) => i.title === 'Change the flow');
    expect(step).toMatchObject({ status: 'blocked' });
    expect(task.scope).toEqual(expect.arrayContaining(['src/**']));
    expect((await j.run(j.place, ['autofoker', 'claim', step.id])).code).not.toBe(0);
    expect((await j.run(j.place, ['autofoker', 'confirm', step.id])).code).not.toBe(0);
    expect((await j.run(j.place, ['autofoker', 'confirm', task.id], true)).code).not.toBe(0);
    // The command looks at the processes above it, and this test may run under an agent: the answer of the person is
    // given to the function that the command calls.
    const origin = { kind: 'terminal' } as const;
    expect((await confirmPersonStep(j.place, step.id, { origin, actor: 'cli:person' })).status).toBe('done');
    const later = JSON.parse(readFileSync(join(j.place, '.foker/autofoker/state.json'), 'utf8'));
    expect(later.items.find((i: { id: string }) => i.id === step.id).status).toBe('done');
  }, 60_000);
});

describe('a small migration that one agent closes (ADR-080)', () => {
  const NODE: Case = {
    name: 'a small Node service to FastAPI',
    request: 'Migra este servicio a Python con FastAPI',
    files: {
      'package.json': '{ "name": "orders", "private": true, "scripts": { "start": "node core/up.js" } }\n',
      'core/up.js':
        "const { createServer } = require('node:http');\nconst rules = require('./rules');\ncreateServer((q, r) => {\n  if (q.url === '/api/products') return r.end(JSON.stringify(rules.all()));\n  r.statusCode = 404;\n  r.end();\n}).listen(process.env.PORT);\n",
      'core/rules.js': "exports.all = () => ['a'];\n// a rule of prices\n".repeat(160),
      'core/view.js': 'exports.page = () => "x";\n// a rule of the page\n'.repeat(160),
    },
    held: [],
    target: {},
  };
  it('is one unit, and its brief has the procedure, the files to read and the documents to edit', async () => {
    const j = await journey(NODE);
    const { plan } = j.plan;
    expect(plan.execution.mode).toBe('light');
    expect(plan.increments).toHaveLength(1);
    expect(plan.execution.units).toMatch(/^one unit: /);
    const claim = await j.run(j.place, ['autofoker', 'claim', 'U01', '--compact']);
    const brief = claim.body as unknown as Data;
    expect(brief['how'].length).toBeGreaterThan(5);
    expect(brief['read']).toMatchObject({ how: 'direct', files: expect.arrayContaining(['core/up.js']) });
    // Whole: a shortened document or step has to be read again, which costs another call.
    for (const [path, content] of Object.entries(brief['documents'] as Record<string, string>))
      expect(content, path).toBe(readFileSync(join(j.place, path), 'utf8'));
    expect(Object.keys(brief['documents'])).toContain('foker/migrations/MIG-0001/scenarios.yaml');
    expect(brief['how'].join(' ')).not.toContain('…');
    expect(brief['how'].join(' ')).toContain('autofoker finish U01 --source-url');
    // The skill is not read again while the brief holds it, and it can always be recovered.
    const again = await j.run(j.place, ['skill', 'show', 'technology-migration']);
    expect(again.code).toBe(0);
    expect(again.body.data['content']).toContain('autofoker brief U01 --compact');
    const whole = await j.run(j.place, ['skill', 'show', 'technology-migration', '--full']);
    expect(whole.body.data['markdown'].length).toBeGreaterThan(1000);
    const other = await j.run(j.place, ['skill', 'show', 'technology-migration', 'references/database.md']);
    expect(other.body.data['content'].length).toBeGreaterThan(500);
  }, 60_000);

  it('refuses the end while `npm start` names a file that the work removed', async () => {
    const j = await journey(NODE);
    expect((await j.run(j.place, ['autofoker', 'claim', 'U01'])).code).toBe(0);
    git(j.place, 'rm', '-q', 'core/up.js');
    write(j.place, { 'app/main.py': 'def items():\n    return ["a"]\n' });
    const { task_id } = (await j.run(j.place, ['autofoker', 'brief', 'U01'])).body.data;
    const attempt = async () => (await j.run(j.place, ['task', 'status', task_id])).body.data.attempt;
    const before = await attempt();
    const refused = await j.run(j.place, ['autofoker', 'finish', 'U01', '--message', 'feat: move', '--compact']);
    expect(refused.code).toBe(1);
    const said = refused.body as unknown as Data;
    expect(said['problems'][0]).toMatchObject({ gate: 'delivery', file: 'package.json' });
    expect(said['commit']).toBeUndefined();
    // Nothing was submitted: the correction is not a second attempt.
    expect(await attempt()).toBe(before);
  }, 60_000);

  it('does not submit when the comparison fails', async () => {
    const j = await journey(NODE);
    expect((await j.run(j.place, ['autofoker', 'claim', 'U01'])).code).toBe(0);
    const covers = j.plan.plan.mapping.map((row: { component: string }) => row.component);
    write(j.place, {
      'foker/migrations/MIG-0001/scenarios.yaml': `schema_version: 1\nmigration: MIG-0001\nscenarios:\n  - id: a\n    covers: ${JSON.stringify(covers)}\n    no_concurrency: it only reads\n    steps: [{ path: /api/products }]\n`,
    });
    const [a, b] = [await serve('{"total":25,"id":1}'), await serve('{"id":1,"total":30}')];
    const end = ['autofoker', 'finish', 'U01', '--source-url', a, '--target-url', b, '--compact'];
    const unknown = await j.run(j.place, end.with(2, 'U99'));
    expect(unknown.code).not.toBe(0);
    expect(existsSync(join(j.place, '.foker/autofoker/migrations/MIG-0001/baseline.json'))).toBe(false);
    const failed = await j.run(j.place, end);
    expect(failed.code).toBe(1);
    const said = failed.body as unknown as Data;
    expect(said).toMatchObject({ submitted: false, overall: 'FAILED' });
    expect(said['problems'][0]).toContain('json total: original 25, migrated 30 (value_mismatch)');
    const { task_id } = (await j.run(j.place, ['autofoker', 'brief', 'U01'])).body.data;
    expect((await j.run(j.place, ['task', 'status', task_id])).body.data.state).toBe('RUNNING');
  }, 60_000);
});
