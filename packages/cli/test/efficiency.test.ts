/** The short way of a small migration, through the public commands. The agent is simulated: no model takes part. */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StateStore } from '@foker/autofoker';
import { installHooks } from '@foker/engine';
import { afterAll, describe, expect, it } from 'vitest';
import { compact } from '../src/compact.js';
import { main } from '../src/main.js';

const dirs: string[] = [];
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
const write = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
const serve = async (body: string) => {
  const server = createServer((_q, r) => r.setHeader('content-type', 'application/json').end(body));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
const CONFIG = `version: 1
validation:
  alternatives:
    typecheck: [syntax]
    lint: [syntax]
    test: [syntax, secrets]
  profiles:
    default: { checks: [syntax, secrets] }
  checks:
    syntax: { builtin: syntax }
    secrets: { builtin: secret-scan }
`;
async function started(mode = 'auto') {
  const home = mkdtempSync(join(tmpdir(), 'foker short ñ '));
  dirs.push(home);
  const root = join(home, 'app');
  mkdirSync(root);
  write(root, {
    'foker.config.yaml': CONFIG,
    '.gitignore': '.foker/\nsettings.local.json\n.phpunit.result.cache\n*.tsbuildinfo\n',
    'package.json': JSON.stringify({ name: 'app', scripts: { start: 'node server.js' } }),
    'server.js':
      "require('node:http').createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end('[1]'); }).listen(process.env.PORT);\n",
  });
  git(root, 'init', '-q');
  for (const [k, v] of [
    ['user.name', 'T'],
    ['user.email', 't@example.test'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', join(home, 'no-hooks')],
  ])
    git(root, 'config', k as string, v as string);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'original');
  const run = async (cwd: string, args: string[], options: { person?: boolean; stdin?: string } = {}) => {
    let out = '';
    const code = await main([...args, '--cwd', cwd], { PATH: process.env['PATH'] ?? '' }, {
      stdout: (t: string) => {
        out += t;
      },
      stderr: () => {},
      isTTY: options.person ?? false,
      trustBaseDir: join(home, 'trust'),
      ...(options.stdin === undefined ? {} : { stdin: async () => options.stdin as string }),
      ...(options.person ? { confirm: async () => true } : {}),
    } as never);
    // biome-ignore lint/suspicious/noExplicitAny: the JSON of the commands, read as another program would.
    const json = (): any => JSON.parse(out);
    return { code, out, json };
  };
  const plan = await run(root, ['migrate', 'Node a NestJS', '--mode', mode, '--compact']);
  expect(plan.code, plan.out).toBe(0);
  const start = (await run(root, ['migrate', '--start', '--json'])).json().data;
  const place = start.migration.workspace.path as string;
  expect((await run(place, ['trust', '--json'], { person: true })).code).toBe(0);
  const components = start.migration.inventory.components.map((c: { id: string }) => c.id).join(', ');
  write(place, {
    [`foker/migrations/${start.migration.id}/scenarios.yaml`]: `schema_version: 1\nscenarios:\n  - { id: list, covers: [${components}], steps: [{ path: "/", compare: [status, type, json] }] }\n`,
  });
  git(place, 'add', '-A');
  git(place, 'commit', '-qm', 'plan');
  return { root, place, run, plan: plan.json(), items: Object.values(start.migration.workspace.items) as string[] };
}
const state = (place: string) =>
  ['.foker/autofoker/state.json', '.foker/autofoker/migrations/MIG-0001/state.json']
    .map((f) => readFileSync(join(place, f), 'utf8'))
    .join('\n');

describe('a small migration', () => {
  it('is one unit: claim, compare, finish, and complete only when everything is', async () => {
    const j = await started();
    expect(j.plan).toMatchObject({ ok: true, mode: 'direct' });
    expect(j.items).toHaveLength(1);
    const [unit] = j.items as [string];
    const brief = await j.run(j.place, ['autofoker', 'claim', unit, '--host', 'claude-code', '--compact']);
    expect(brief.code, brief.out).toBe(0);
    expect(brief.json()).toMatchObject({ ok: true, id: unit, mode: 'direct', run: 'self' });
    expect(brief.out.split('\n')).toHaveLength(2);
    write(j.place, { 'src/main.ts': 'export const list = () => [1];\n' });
    const [good, bad] = [await serve('[1]'), await serve('[2]')];
    expect((await j.run(j.place, ['migrate', '--baseline', '--source-url', good, '--compact'])).code).toBe(0);

    // The rehearsal of a fault finds it and leaves no trace.
    const before = state(j.place);
    const rehearsal = await j.run(j.place, ['migrate', '--verify', '--rehearsal', '--target-url', bad, '--compact']);
    expect(rehearsal.code, rehearsal.out).toBe(0);
    expect(rehearsal.json()).toMatchObject({ rehearsal: true, detected: true, overall: 'FAILED' });
    expect(state(j.place)).toBe(before);

    // Proven, and still not complete: its task is open. The end of the session says it.
    const verified = (await j.run(j.place, ['migrate', '--verify', '--target-url', good, '--compact'])).json();
    expect(verified).toMatchObject({ overall: 'VERIFIED', completion: { complete: false, open: [unit] } });

    const done = await j.run(j.place, [
      'autofoker',
      'finish',
      unit,
      '--message',
      'feat: move it',
      '--next',
      '--compact',
    ]);
    expect(done.code, done.out).toBe(0);
    expect(done.json()).toMatchObject({
      state: 'COMPLETED',
      migration: { complete: true, equivalence: 'VERIFIED', tasks_closed: '1/1' },
    });
    expect(git(j.place, 'log', '-1', '--format=%s').trim()).toBe('feat: move it');
    expect(git(j.place, 'status', '--porcelain').trim()).toBe('');

    // Caches of the tools do not make the proof old; a file that changes the behaviour does, ignored or not.
    write(j.place, { '.phpunit.result.cache': '{}', 'tsconfig.tsbuildinfo': '{}' });
    const status = async () => (await j.run(j.place, ['migrate', '--status', '--compact'])).json().completion;
    expect(await status()).toMatchObject({ complete: true, equivalence: 'VERIFIED' });
    write(j.place, { 'settings.local.json': '{"mode":"other"}' });
    expect(await status()).toMatchObject({ complete: false, equivalence: 'STALE' });
  }, 60_000);

  it('a cache that Git keeps is part of the project', async () => {
    const j = await started();
    const good = await serve('[1]');
    const proof = await j.run(j.place, [
      'migrate',
      '--verify',
      '--source-url',
      good,
      '--target-url',
      await serve('[1]'),
      '--compact',
    ]);
    expect(proof.code, proof.out).toBe(0);
    write(j.place, { '.other.cache': 'x' });
    expect((await j.run(j.place, ['migrate', '--status', '--compact'])).json().completion.equivalence).toBe('STALE');
  }, 60_000);

  it('a correction that nobody started closes when its component is proven', async () => {
    const j = await started();
    await new StateStore(j.place).update(async (s) => {
      for (const i of s.items) i.status = 'done';
    });
    const [good, bad] = [await serve('[1]'), await serve('[2]')];
    expect((await j.run(j.place, ['migrate', '--baseline', '--source-url', good, '--compact'])).code).toBe(0);
    const verify = async (url: string) =>
      (await j.run(j.place, ['migrate', '--verify', '--target-url', url, '--compact'])).json();
    const failed = await verify(bad);
    expect(failed.repairs.length).toBeGreaterThan(0);
    expect(failed.problems[0]).toContain('list #1');
    expect(failed.completion.complete).toBe(false);
    write(j.place, { 'src/main.ts': 'export const list = () => [1];\n' });
    const fixed = await verify(good);
    expect(fixed.settled).toEqual(failed.repairs);
    const items = (await new StateStore(j.place).load()).items;
    expect(items.filter((i) => failed.repairs.includes(i.id)).map((i) => i.status)).toEqual(
      failed.repairs.map(() => 'cancelled'),
    );
  }, 60_000);
});

describe('finish', () => {
  const open = async () => {
    const j = await started('advanced');
    const first = j.items[0] as string;
    expect((await j.run(j.place, ['autofoker', 'claim', first, '--compact'])).code).toBe(0);
    return { ...j, first };
  };
  it('goes on with the next unit, and does not claim one after a problem', async () => {
    const j = await open();
    write(j.place, { 'notes/a.md': '# a\n' });
    const done = await j.run(j.place, ['autofoker', 'finish', j.first, '--next', '--compact']);
    expect(done.code, done.out).toBe(0);
    const next = done.json().next;
    expect(next.id).toBe(j.items[1]);
    expect(next.task_id).toMatch(/^tsk_/);
    // The gates decide as in `task submit`: a secret stops it, nothing is committed and nothing else is claimed.
    const head = git(j.place, 'rev-parse', 'HEAD');
    write(j.place, { 'src/key.ts': `export const k = '${['AKIA', 'Q3EGRT5YHB2WLM7N'].join('')}';\n` });
    const stopped = await j.run(j.place, ['autofoker', 'finish', next.id, '--next', '--compact']);
    expect(stopped.code).not.toBe(0);
    expect(stopped.json().ok).toBe(false);
    expect(stopped.json().problems.length).toBeGreaterThan(0);
    expect(stopped.json().next).toBeUndefined();
    expect(git(j.place, 'rev-parse', 'HEAD')).toBe(head);
  }, 60_000);
  it('does not commit what was edited after the gates', async () => {
    const j = await open();
    write(j.place, { 'src/a.ts': 'export const a = 1;\n' });
    const held = await j.run(j.place, ['autofoker', 'finish', j.first, '--no-commit', '--compact']);
    expect(held.json(), held.out).toMatchObject({ state: 'COMPLETED' });
    const head = git(j.place, 'rev-parse', 'HEAD');
    write(j.place, { 'src/b.ts': 'export const b = 1;\n' });
    const later = await j.run(j.place, ['autofoker', 'finish', j.first, '--next', '--compact']);
    expect(later.code).toBe(1);
    expect(later.json().not_committed).toContain('edited later');
    expect(later.json().not_claimed).toContain('not committed');
    expect(git(j.place, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(j.place, 'diff', '--cached', '--name-only')).toBe('');
    // Without that edit, a finish that was cut goes on.
    rmSync(join(j.place, 'src/b.ts'));
    const again = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
    expect(again.code, again.out).toBe(0);
    expect(git(j.place, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe('src/a.ts');
  }, 60_000);
  it('commits a rename, and lets the hooks that Foker installed run', async () => {
    const j = await open();
    await installHooks(j.place);
    write(j.place, { 'src/old.ts': 'export const a = 1;\n' });
    const one = await j.run(j.place, ['autofoker', 'finish', j.first, '--next', '--compact']);
    expect(one.code, one.out).toBe(0);
    git(j.place, 'mv', 'src/old.ts', 'src/new.ts');
    const two = await j.run(j.place, ['autofoker', 'finish', one.json().next.id, '--compact']);
    expect(two.code, two.out).toBe(0);
    expect(two.json().commit).toMatch(/^[0-9a-f]{40}/);
    expect(git(j.place, 'status', '--porcelain')).toBe('');
    // One more line in that hook is of somebody else.
    const hook = join(dirname(j.place), 'no-hooks', 'commit-msg');
    writeFileSync(hook, `${readFileSync(hook, 'utf8')}touch ran\n`);
    const three = await j.run(j.place, ['autofoker', 'claim', j.items[2] as string, '--compact']);
    expect(three.code, three.out).toBe(0);
    write(j.place, { 'src/c.ts': 'export const c = 1;\n' });
    const stopped = await j.run(j.place, ['autofoker', 'finish', j.items[2] as string, '--compact']);
    expect(stopped.json().not_committed).toContain('commit-msg');
  }, 60_000);
  it('leaves the commit to a person when the project has hooks', async () => {
    const j = await open();
    const hooks = join(dirname(j.place), 'no-hooks');
    write(hooks, { 'pre-commit': '#!/bin/sh\ntouch ran\n' });
    chmodSync(join(hooks, 'pre-commit'), 0o755);
    write(j.place, { 'notes/a.md': '# a\n' });
    const done = await j.run(j.place, ['autofoker', 'finish', j.first, '--next', '--compact']);
    expect(done.code).toBe(1);
    expect(done.json()).toMatchObject({ state: 'COMPLETED', not_committed: expect.stringContaining('pre-commit') });
    expect(done.json().next).toBeUndefined();
    expect(existsSync(join(j.place, 'ran'))).toBe(false);
  }, 60_000);
});

describe('the model of a delegation', () => {
  it('is refused when the call asks for another family than the claim', async () => {
    const j = await started('advanced');
    const file = join(j.place, 'foker/config/models.yaml');
    const id = 'claude-opus-5-6';
    write(j.place, {
      'foker/config/models.yaml': `schema_version: 1\nproviders: { anthropic: { enabled: true } }\nmodels:\n  - { id: ${id}, provider: anthropic, tier: frontier, authorized: true, host_ids: { claude-code: ${id} } }\n`,
    });
    expect(existsSync(file)).toBe(true);
    git(j.place, 'add', '-A');
    git(j.place, 'commit', '-qm', 'models');
    const claim = await j.run(j.place, ['autofoker', 'claim', j.items[0] as string, '--host', 'claude-code', '--json']);
    expect(claim.code, claim.out).toBe(0);
    const agent = claim.json().data.agent as string;
    const call = async (input: object) =>
      (
        await j.run(j.place, ['policy', 'check', '--hook', 'claude-code'], {
          stdin: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: input, cwd: j.place }),
        })
      ).out;
    const refused = await call({ subagent_type: agent, model: 'sonnet', prompt: 'x' });
    expect(refused).toContain('"permissionDecision":"deny"');
    expect(refused).toContain(id);
    expect(await call({ subagent_type: agent, model: 'opus', prompt: 'x' })).toBe('');
    expect(await call({ subagent_type: agent, prompt: 'x' })).toBe('');
    expect(await call({ subagent_type: 'Explore', model: 'haiku', prompt: 'x' })).toBe('');
  }, 60_000);
});

describe('--compact', () => {
  it('shortens what is long and never what stops the work', () => {
    const long = 'x'.repeat(5000);
    const many = Array.from({ length: 50 }, (_, i) => `row ${i}`);
    const { data, lossy } = compact({
      body: long,
      summary: { text: `<foker:output>${long}</foker:output>` },
      scope: many,
      rows: many,
      empty: [],
      none: null,
      nested: { reasons: many },
      errors: [long],
    });
    const small = data as Record<string, unknown>;
    expect(lossy).toBe(true);
    expect((small['body'] as string).length).toBeLessThan(300);
    expect((small['summary'] as { text: string }).text).toContain('</foker:output>');
    expect(small['scope']).toHaveLength(50);
    expect(small['rows']).toHaveLength(13);
    expect(small).not.toHaveProperty('empty');
    expect(small).not.toHaveProperty('none');
    expect((small['nested'] as { reasons: string[] }).reasons).toHaveLength(50);
    expect(small['errors']).toEqual([long]);
    expect(compact({ a: 0, b: false }).data).toEqual({ a: 0, b: false });
  });
  it('gives one line, keeps the whole answer for its reader and tells an error whole', async () => {
    const j = await started();
    const status = await j.run(j.place, ['migrate', '--status', '--compact']);
    expect(status.out.trim().split('\n')).toHaveLength(1);
    const ref = join(j.place, status.json().ref);
    if (process.platform !== 'win32') expect(statSync(ref).mode & 0o077).toBe(0);
    expect(JSON.parse(readFileSync(ref, 'utf8')).data.migration.id).toBe('MIG-0001');
    expect(status.out.length).toBeLessThan((await j.run(j.place, ['migrate', '--status', '--json'])).out.length / 3);
    rmSync(join(j.place, '.foker/out'), { recursive: true });
    await j.run(j.place, ['autofoker', 'next', '--dry-run', '--compact']);
    expect(existsSync(join(j.place, '.foker/out'))).toBe(false);
    const wrong = await j.run(j.place, ['autofoker', 'finish', 'U99', '--compact']);
    expect(wrong.code).not.toBe(0);
    expect(wrong.json()).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining('U99') }] });
    // Without a state of Foker, nothing is written.
    await j.run(j.root, ['migrate', '--trace', '--compact']);
    const bare = mkdtempSync(join(tmpdir(), 'foker bare '));
    dirs.push(bare);
    await j.run(bare, ['doctor', '--compact']);
    expect(existsSync(join(bare, '.foker/out'))).toBe(false);
  }, 60_000);
});
