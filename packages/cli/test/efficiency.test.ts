/** The short way of a small migration, through the public commands. The agent is simulated: no model takes part. */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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
/** The same answer everywhere, or one for each path. */
const serve = async (body: string | Record<string, string>) => {
  const server = createServer((q, r) =>
    r
      .setHeader('content-type', 'application/json')
      .end(typeof body === 'string' ? body : (body[q.url ?? ''] ?? 'null')),
  );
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
async function started(mode = 'auto', more: Record<string, string> = {}) {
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
    ...more,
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
    expect(failed.problems).toEqual([expect.stringContaining('list #1')]);
    expect(JSON.stringify(failed).length).toBeLessThan(500);
    // Every difference is one line of the whole answer, and `--status` does not write over it.
    await j.run(j.place, ['migrate', '--status', '--compact']);
    expect(JSON.parse(readFileSync(join(j.place, failed.ref), 'utf8')).data.problems[0]).toContain('list #1');
    expect(failed.complete).toBe(false);
    write(j.place, { 'src/main.ts': 'export const list = () => [1];\n' });
    const fixed = await verify(good);
    expect(fixed.settled).toEqual(failed.repairs);
    const items = (await new StateStore(j.place).load()).items;
    expect(items.filter((i) => failed.repairs.includes(i.id)).map((i) => i.status)).toEqual(
      failed.repairs.map(() => 'cancelled'),
    );
  }, 60_000);
});

describe('the procedure of a small migration', () => {
  it('comes once, from the skill, and nothing asks to read the skill again', async () => {
    const j = await started();
    const unit = j.items[0] as string;
    const status = (await j.run(j.place, ['migrate', '--status', '--compact'])).json();
    expect(status.next).toContain(`npx foker autofoker claim ${unit}`);
    expect(status.next).toContain('no abras antes la skill');
    // An agent knows the name of its program, not the one of Foker for it.
    const claim = await j.run(j.place, ['autofoker', 'claim', unit, '--host', 'claude', '--compact']);
    expect(claim.code, claim.out).toBe(0);
    const brief = claim.json();
    const dir = join(import.meta.dirname, '../../../skills/technology-migration');
    const version = /^version: (.+)$/m.exec(readFileSync(join(dir, 'foker.skill.yaml'), 'utf8'))?.[1];
    expect(brief.how_from).toBe(`technology-migration@${version}`);
    expect(brief.skills).toBeUndefined();
    const listed = readFileSync(join(dir, 'references/small.md'), 'utf8').match(/^\d+\. /gm);
    expect(brief.how).toHaveLength(listed?.length ?? 0);
    const said = brief.how.join(' ');
    expect(said).not.toMatch(/<migration>|<unit>|references\/(?!database)/);
    expect(said).toContain('foker/migrations/MIG-0001/PLAN.md');
    const human = await j.run(j.place, ['autofoker', 'brief', unit]);
    expect(human.out).not.toContain('Carga solo las skills');
    // Whoever cannot go on with it still finds the references.
    expect((await j.run(j.place, ['skill', 'show', 'technology-migration', 'references/units.md'])).code).toBe(0);
  }, 60_000);

  it('is the one of a project that changed its copy, with its version', async () => {
    const j = await started();
    const from = join(import.meta.dirname, '../../../skills/technology-migration');
    const to = join(j.place, 'foker/skills/technology-migration');
    cpSync(from, to, { recursive: true });
    write(to, {
      'foker.skill.yaml': readFileSync(join(from, 'foker.skill.yaml'), 'utf8').replace(
        /^version: .+$/m,
        'version: 9.0.0',
      ),
      'SKILL.md': readFileSync(join(from, 'SKILL.md'), 'utf8').replace(
        /foker-skill-version: ".+"/,
        'foker-skill-version: "9.0.0"',
      ),
      'references/small.md': '1. Do <unit>\r\n   of <migration>.\r\n2. End.\r\n',
    });
    git(j.place, 'add', '-A');
    git(j.place, 'commit', '-qm', 'own skill');
    const brief = (await j.run(j.place, ['autofoker', 'claim', j.items[0] as string, '--compact'])).json();
    expect(brief.how).toEqual([`Do ${j.items[0]} of MIG-0001.`, 'End.']);
    expect(brief.how_from).toBe('technology-migration@9.0.0');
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
  it('does not commit what was edited after the gates until they accept it', async () => {
    const j = await open();
    write(j.place, { 'src/a.ts': 'export const a = 1;\n' });
    const held = await j.run(j.place, ['autofoker', 'finish', j.first, '--no-commit', '--compact']);
    expect(held.json(), held.out).toMatchObject({ state: 'COMPLETED', validation: 'passed' });
    const task = held.json().task_id;
    const head = git(j.place, 'rev-parse', 'HEAD');
    // What the gates accepted before says nothing of this edit: they refuse it, and nothing is committed.
    write(j.place, { 'src/b.ts': 'export const b = ;\n' });
    const later = await j.run(j.place, ['autofoker', 'finish', j.first, '--next', '--compact']);
    expect(later.code).toBe(1);
    expect(later.json()).toMatchObject({ state: 'RUNNING', validation: 'not_passed' });
    expect(later.json().problems[0].file).toBe('src/b.ts');
    expect(later.json().task_id).not.toBe(task);
    expect(later.json().next).toBeUndefined();
    expect(git(j.place, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(j.place, 'diff', '--cached', '--name-only')).toBe('');
    // Corrected, the same command goes on to the end.
    write(j.place, { 'src/b.ts': 'export const b = 1;\n' });
    const again = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
    expect(again.code, again.out).toBe(0);
    expect(git(j.place, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe('src/a.ts\nsrc/b.ts');
    const events = readFileSync(join(j.place, '.foker/autofoker/events.jsonl'), 'utf8');
    expect(events).toContain('"reason":"edited"');
    expect(events).toContain(git(j.place, 'rev-parse', 'HEAD').trim());
    // Committed work is closed: a later edit is another unit, and this command does not take it.
    write(j.place, { 'src/c.ts': 'export const c = 1;\n' });
    const closed = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
    expect(closed.code).toBe(1);
    expect(closed.json().commit).toBeUndefined();
    expect(git(j.place, 'status', '--porcelain').trim()).toBe('?? src/c.ts');
  }, 60_000);
  it('does not take the work of another unit for a unit that left nothing to commit', async () => {
    const j = await open();
    expect((await j.run(j.place, ['autofoker', 'finish', j.first, '--compact'])).code).toBe(0);
    const second = j.items[1] as string;
    const claimed = await j.run(j.place, ['autofoker', 'claim', second, '--compact']);
    expect(claimed.code, claimed.out).toBe(0);
    write(j.place, { 'src/b.ts': 'export const b = 1;\n' });
    const held = await j.run(j.place, ['autofoker', 'finish', second, '--no-commit', '--compact']);
    expect(held.json(), held.out).toMatchObject({ state: 'COMPLETED' });
    const head = git(j.place, 'rev-parse', 'HEAD');
    // Twice: the answer of the first one leaves nothing that the second could take as its own.
    for (let n = 0; n < 2; n++) {
      const wrong = await j.run(j.place, ['autofoker', 'finish', j.first, '--message', 'AAA', '--compact']);
      expect(wrong.code).toBe(1);
      expect(wrong.json().not_committed).toContain('not the ones that were accepted');
      expect(git(j.place, 'rev-parse', 'HEAD')).toBe(head);
      // Without a commit it does not become its work either.
      const kept = await j.run(j.place, ['autofoker', 'finish', j.first, '--no-commit', '--compact']);
      expect(kept.json()).toMatchObject({ validation: 'not_passed' });
    }
    const right = await j.run(j.place, ['autofoker', 'finish', second, '--message', 'BBB', '--compact']);
    expect(right.code, right.out).toBe(0);
    expect(git(j.place, 'log', '-1', '--format=%s').trim()).toBe('BBB');
  }, 60_000);
  it('commits a template of the environment that holds no value, and says that it looked', async () => {
    const j = await open();
    const values = 'APP_NAME=Laravel\nAPP_KEY=\nAPP_URL=http://localhost\nDB_PASSWORD=<password>\n';
    write(j.place, { 'src/a.ts': 'export const a = 1;\n', '.env.example': values });
    const done = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
    expect(done.code, done.out).toBe(0);
    expect(done.json()).toMatchObject({ state: 'COMPLETED', validation: 'passed', templates: ['.env.example'] });
    expect(git(j.place, 'show', 'HEAD:.env.example')).toBe(values);
    expect(git(j.place, 'status', '--porcelain')).toBe('');
    const blob = git(j.place, 'rev-parse', 'HEAD:.env.example').trim();
    expect(readFileSync(join(j.place, '.foker/autofoker/events.jsonl'), 'utf8')).toContain(blob);
  }, 60_000);
  it('refuses a template with a value that may be real, and recovers when it is corrected or deleted', async () => {
    for (const correct of [
      (place: string) => write(place, { '.env.example': 'DB_PASSWORD=\n' }),
      (place: string) => rmSync(join(place, '.env.example')),
    ]) {
      const j = await open();
      const head = git(j.place, 'rev-parse', 'HEAD');
      write(j.place, { 'src/a.ts': 'export const a = 1;\n', '.env.example': 'DB_PASSWORD=Tr0ub4dor\n' });
      const no = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
      expect(no.code).toBe(1);
      expect(no.json()).toMatchObject({ state: 'COMPLETED', validation: 'passed' });
      expect(no.json().not_committed).toContain('DB_PASSWORD (line 1)');
      expect(no.out).not.toContain('Tr0ub4dor');
      expect(git(j.place, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(j.place, 'diff', '--cached', '--name-only')).toBe('');
      correct(j.place);
      const yes = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
      expect(yes.code, yes.out).toBe(0);
      expect(yes.json().commit).toMatch(/^[0-9a-f]{40}/);
      expect(git(j.place, 'status', '--porcelain')).toBe('');
    }
  }, 120_000);
  it('commits a template that was moved, and says when Git was told not to look at one', async () => {
    const j = await started('advanced', { '.env.sample': 'APP_KEY=\n' });
    const first = j.items[0] as string;
    expect((await j.run(j.place, ['autofoker', 'claim', first, '--compact'])).code).toBe(0);
    expect(existsSync(join(j.place, '.env.sample'))).toBe(true);
    git(j.place, 'mv', '.env.sample', '.env.example');
    const done = await j.run(j.place, ['autofoker', 'finish', first, '--compact']);
    expect(done.code, done.out).toBe(0);
    expect(git(j.place, 'ls-files', '.env*').trim()).toBe('.env.example');

    const k = await started('advanced', { '.env.example': 'DB_PASSWORD=Tr0ub4dor\n' });
    const unit = k.items[0] as string;
    expect(existsSync(join(k.place, '.env.example'))).toBe(false);
    expect((await k.run(k.place, ['autofoker', 'claim', unit, '--compact'])).code).toBe(0);
    write(k.place, { 'src/a.ts': 'export const a = 1;\n', '.env.example': 'DB_PASSWORD=\n' });
    const no = await k.run(k.place, ['autofoker', 'finish', unit, '--compact']);
    expect(no.code).toBe(1);
    expect(no.json().not_committed).toContain('Git was told not to look at .env.example');

    // A person hides a template from Git and nobody changes it: there is nothing to say about it.
    const m = await started('advanced', { '.env.sample': 'APP_KEY=\n' });
    const mine = m.items[0] as string;
    git(m.place, 'update-index', '--skip-worktree', '.env.sample');
    expect((await m.run(m.place, ['autofoker', 'claim', mine, '--compact'])).code).toBe(0);
    write(m.place, { 'src/a.ts': 'export const a = 1;\n' });
    const same = await m.run(m.place, ['autofoker', 'finish', mine, '--compact']);
    expect(same.code, same.out).toBe(0);
    expect(same.json().commit).toMatch(/^[0-9a-f]{40}/);
  }, 120_000);
  it('does not take a template that appears after its unit was closed', async () => {
    for (const work of [{}, { 'src/a.ts': 'export const a = 1;\n' }]) {
      const j = await open();
      write(j.place, work);
      const done = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
      expect(done.code, done.out).toBe(0);
      const head = git(j.place, 'rev-parse', 'HEAD');
      write(j.place, { '.env.example': 'APP_KEY=\n' });
      for (let i = 0; i < 2; i++) {
        const again = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
        expect(again.json().commit ?? null, again.out).toBeNull();
        expect(again.json().not_committed).toMatch(/claim (?:another|a) unit for (?:them|it)/);
      }
      expect(git(j.place, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(j.place, 'diff', '--cached', '--name-only')).toBe('');
    }
  }, 120_000);
  it('leaves a real environment file, and a template that the project protects, to a person', async () => {
    const j = await open();
    write(j.place, { 'src/a.ts': 'export const a = 1;\n', '.env.production': 'APP_NAME=x\n' });
    const real = await j.run(j.place, ['autofoker', 'finish', j.first, '--compact']);
    expect(real.json().not_committed).toContain('a person commits secret files: .env.production');
    const k = await started('advanced', {
      'foker.config.yaml': `${CONFIG}policy:\n  secret_globs: ['**/.env.example']\n`,
    });
    const first = k.items[0] as string;
    expect((await k.run(k.place, ['autofoker', 'claim', first, '--compact'])).code).toBe(0);
    write(k.place, { 'src/a.ts': 'export const a = 1;\n', '.env.example': 'APP_KEY=\n' });
    const own = await k.run(k.place, ['autofoker', 'finish', first, '--compact']);
    expect(own.json().not_committed).toContain('a person commits secret files: .env.example');
  }, 120_000);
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

describe('an interrupted small migration', () => {
  it('keeps the best proven state, says what is left and continues the files that exist', async () => {
    const j = await started('auto', { 'public/index.html': '<h1>Hi</h1>\n', 'public/app.css': 'h1 { color: red }\n' });
    const unit = j.items[0] as string;
    const ids = readFileSync(join(j.place, 'foker/migrations/MIG-0001/scenarios.yaml'), 'utf8').match(/C\d+/g) ?? [];
    expect(ids.length).toBeGreaterThan(1);
    const [first, ...rest] = ids as [string, ...string[]];
    write(j.place, {
      'foker/migrations/MIG-0001/scenarios.yaml': `schema_version: 1\nscenarios:\n  - { id: a, covers: [${first}], steps: [{ path: "/a", compare: [status, json] }] }\n  - { id: b, covers: [${rest.join(', ')}], steps: [{ path: "/b", compare: [status, json] }] }\n`,
    });
    git(j.place, 'commit', '-qam', 'scenarios');
    const claim = (await j.run(j.place, ['autofoker', 'claim', unit, '--compact'])).json();
    // Everything that the unit needs is in its brief, so the skill is not asked for.
    expect(claim.how.join(' ')).toContain('--baseline');
    expect(claim.how.join(' ')).toContain(`finish ${unit}`);
    expect(claim).not.toHaveProperty('skills');
    expect(claim).not.toHaveProperty('already');

    const source = await serve({ '/a': '[1]', '/b': '[2]' });
    expect((await j.run(j.place, ['migrate', '--baseline', '--source-url', source, '--compact'])).code).toBe(0);
    write(j.place, { 'src/a.ts': 'export const a = 1;\n' });
    const verify = async (body: Record<string, string>) =>
      (await j.run(j.place, ['migrate', '--verify', '--target-url', await serve(body), '--compact'])).json();
    expect(await verify({ '/a': '[9]', '/b': '[9]' })).not.toHaveProperty('checkpoint');
    const half = await verify({ '/a': '[1]', '/b': '[9]' });
    expect(half.overall).toBe('FAILED');
    expect(half.checkpoint).toMatch(/^CP-/);
    // No better than before: nothing new to save.
    expect(await verify({ '/a': '[1]', '/b': '[9]' })).not.toHaveProperty('checkpoint');

    const status = async () => (await j.run(j.place, ['migrate', '--status', '--compact'])).json();
    expect((await status()).progress).toEqual({ verified: [first], failing: rest, recoverable: half.checkpoint });
    // The next agent finds the work and not only the task.
    const again = (await j.run(j.place, ['autofoker', 'brief', unit, '--compact'])).json();
    expect(again.already.changed).toContain('src/a.ts');
    expect(again.mode).toBe('direct');

    // With other files the proof is of the past, and it is not called verified.
    write(j.place, { 'src/a.ts': 'broken\n' });
    const later = (await status()).progress;
    expect(later).not.toHaveProperty('verified');
    expect(later.verified_before_later_changes).toEqual([first]);
    // Going back brings the proven files, compared by their content.
    expect((await j.run(j.place, ['migrate', '--restore', half.checkpoint])).code).toBe(0);
    expect(readFileSync(join(j.place, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect((await status()).progress.verified).toEqual([first]);

    const done = await verify({ '/a': '[1]', '/b': '[2]' });
    expect(done.overall).toBe('VERIFIED');
    // What the trace lacks comes with the comparison, without another command.
    expect(done.trace_missing.join(' ')).toContain('src/a.ts');
    expect(done.checkpoint).toMatch(/^CP-/);
    // A record that cannot be read does not hide the result of the comparison.
    write(j.place, { 'foker/migrations/MIG-0001/trace.yaml': 'components: [' });
    const kept = await verify({ '/a': '[1]', '/b': '[2]' });
    expect(kept.overall).toBe('VERIFIED');
    expect(kept.trace_missing.join(' ')).toContain('trace.yaml');
  }, 60_000);

  it('goes up by what the unit wrote, not by the size of a file it touched', async () => {
    const big = `${'// a line of the original that nobody changes\\n'.repeat(5_000)}`;
    const j = await started('direct', { 'src/big.js': big });
    const unit = j.items[0] as string;
    write(j.place, { 'src/before.txt': 'x'.repeat(300_000) });
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(j.place, 'src/before.txt'), old, old);
    expect((await j.run(j.place, ['autofoker', 'claim', unit, '--compact'])).json().mode).toBe('direct');
    const mode = async () => (await j.run(j.place, ['autofoker', 'brief', unit, '--compact'])).json().mode;
    write(j.place, { 'src/big.js': `${big}// one more\n` });
    expect(await mode()).toBe('direct');
    write(j.place, { 'src/new.js': 'const value = 1;\n'.repeat(12_000) });
    expect(await mode()).toBe('standard');
  }, 60_000);
});

it('names the command that exists when Foker is outside the project', async () => {
  const j = await started('direct');
  const brief = async () => (await j.run(j.place, ['autofoker', 'brief', j.items[0] as string, '--compact'])).json();
  expect((await brief()).how.join(' ')).toContain('npx foker migrate');
  write(j.place, { 'foker/run.mjs': '' });
  const how = (await brief()).how.join(' ');
  expect(how).toContain('node foker/run.mjs migrate --baseline');
  expect(how).not.toContain('npx foker');
  for (const more of [
    [],
    ['--json'],
    ['--compact'],
    ['references/recovery.md'],
    ['references/recovery.md', '--json'],
  ]) {
    const shown = await j.run(j.place, ['skill', 'show', 'technology-migration', ...more]);
    expect(shown.out).toContain('node foker/run.mjs');
    expect(shown.out).not.toMatch(/npx (?:--no-install )?foker\b/);
  }
}, 60_000);

describe('what a session starts with', () => {
  const synced = async () => {
    const j = await started('auto', {
      'foker.config.yaml': `${CONFIG}integrations: { targets: [claude-code] }\n`,
    });
    const run = (args: string[]) => j.run(j.root, args);
    const done = await run(['sync']);
    return { root: j.root, run, done };
  };
  const settings = (root: string) => JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8'));
  const tools = (root: string, agent: string) =>
    /^tools: (.*)$/m.exec(readFileSync(join(root, `.claude/agents/${agent}.md`), 'utf8'))?.[1] ?? '';

  it('is small, and gives an agent that cannot write no more tools than before', async () => {
    const { root, done } = await synced();
    expect(done.code, done.out).toBe(0);
    const always = ['AGENTS.md', 'CLAUDE.md'].reduce((n, f) => n + readFileSync(join(root, f), 'utf8').length, 0);
    expect(always).toBeLessThan(1_200);
    const agents = readdirSync(join(root, '.claude/agents'));
    const listed = agents
      .flatMap((f) =>
        readFileSync(join(root, '.claude/agents', f), 'utf8')
          .split('\n---')[0]
          ?.match(/^(name|description|tools):.*$/gm),
      )
      .join('\n').length;
    expect(listed).toBeLessThan(3_800);
    for (const agent of agents.map((f) => f.replace('.md', '')))
      if (tools(root, agent).includes('mcp__foker__*')) expect(tools(root, agent), agent).toContain('Bash');
    expect(tools(root, 'foker-reader')).not.toContain('*');
  }, 60_000);

  it('lists most skills by name, and a person who wants another listing keeps it', async () => {
    const { root, run } = await synced();
    const listing = settings(root).skillOverrides as Record<string, string>;
    expect(listing['debugging']).toBe('name-only');
    for (const main of ['foker-workflow', 'autofoker', 'technology-migration'])
      expect(listing).not.toHaveProperty(main);
    const mine = settings(root);
    mine.skillOverrides.debugging = 'on';
    writeFileSync(join(root, '.claude/settings.json'), JSON.stringify(mine));
    const again = await run(['sync']);
    expect(again.code, again.out).toBe(0);
    expect(settings(root).skillOverrides.debugging).toBe('on');
    expect((await run(['sync', '--check'])).code).toBe(0);
    // What is not listed can be found.
    expect((await run(['skill', 'list', 'debug', '--compact'])).out).toContain('debugging');
  }, 60_000);

  it('never prints more with --compact than without it, and keeps what is wrong', async () => {
    const { run } = await synced();
    for (const args of [
      ['doctor'],
      ['context', 'change the server', '--anchor', 'server.js'],
      ['prompt', 'fix the server'],
    ]) {
      const [plain, small] = [await run(args), await run([...args, '--compact'])];
      expect(small.out.length, args[0]).toBeLessThanOrEqual(plain.out.length);
      expect(small.code).toBe(plain.code);
    }
    const doctor = (await run(['doctor', '--json'])).json().data.checks as { status: string; id: string }[];
    const small = (await run(['doctor', '--compact'])).out;
    for (const c of doctor.filter((x) => x.status !== 'ok'))
      expect(small).toContain(c.id === 'secret-protection' ? 'secret' : c.id);
  }, 60_000);
});
