import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listenFetchable } from '../../../scripts/lib/listen.mjs';
import {
  baselineMigration,
  buildRequest,
  crashed,
  createPlan,
  decide,
  findMigration,
  legacyBrief,
  localBase,
  mapPath,
  migrationStatus,
  type Observed,
  parseMigrationText,
  parseScenarios,
  planMigration,
  resolveRequest,
  rollbackMigration,
  routeName,
  StateStore,
  scenariosPath,
  startMigration,
  tablesIn,
  takeInventory,
  technologyProfile,
  VERIFIED_ROUTES,
  verifyMigration,
  visibleText,
} from '../src/index.js';

const dirs: string[] = [];
const servers: Server[] = [];
function project(files: Record<string, string>, git = false): string {
  const base = mkdtempSync(join(tmpdir(), 'foker migration ñ '));
  dirs.push(base);
  const root = join(base, 'app');
  mkdirSync(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  if (git) {
    const run = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=T', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args],
        {
          cwd: root,
          stdio: 'pipe',
        },
      );
    run('init', '--quiet');
    run('add', '--all');
    run('commit', '--quiet', '-m', 'x');
  }
  return root;
}
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

const PHP = {
  'index.php': '<?php session_start(); include "lib/db.php"; ?><h1>Hi</h1><a href="book.php?id=1">x</a>',
  'book.php':
    '<?php include "lib/db.php"; $r = mysqli_query($db, "SELECT * FROM books WHERE id = 1"); ?><form method="post" action="book.php?id=<?php echo $id; ?>"><input name="reader"></form>',
  'lib/db.php': '<?php $db = mysqli_connect("localhost"); function h($t) { return htmlspecialchars($t); }',
  'schema.sql': "CREATE TABLE books (id INT PRIMARY KEY, price DECIMAL(8,2) DEFAULT 0, kind ENUM('a,b','c'));",
  'js/app.js': '$(function () { $("h1").hide(); });',
  'img/logo.png': 'binary',
};
const to = (text: string) =>
  Object.fromEntries(
    Object.entries(parseMigrationText(text).to).map(([layer, c]) => [layer, c.version ? `${c.id} ${c.version}` : c.id]),
  );
const from = (text: string) => parseMigrationText(text).from.map((f) => (f.version ? `${f.id} ${f.version}` : f.id));

describe('what the person asks for', () => {
  it.each([
    ['PHP → Laravel', ['php'], { backend: 'laravel' }],
    ['Migra mi WordPress a Next.js', ['wordpress'], { frontend: 'nextjs', backend: 'nextjs' }],
    ['convert the jQuery pages to React', ['jquery'], { frontend: 'react' }],
    ['Express a FastAPI', ['express'], { backend: 'fastapi' }],
    ['actualiza de PHP 5.6 a 8.4', ['php 5.6'], { language: 'php 8.4' }],
    ['PHP 5.6 -> PHP 8.4', ['php 5.6'], { language: 'php 8.4' }],
    ['Laravel to NestJS + React', ['laravel'], { backend: 'nestjs', frontend: 'react' }],
    ['from MySQL to PostgreSQL', ['mysql'], { database: 'postgresql' }],
    ['pasar la web a Vue y Django con PostgreSQL', [], { frontend: 'vue', backend: 'django', database: 'postgresql' }],
    ['I want to go to Laravel', [], { backend: 'laravel' }],
  ])('%s', (text, origin, target) => {
    expect(from(text)).toEqual(origin);
    expect(to(text)).toEqual(target);
  });

  it('separates what is kept', () => {
    const r = parseMigrationText('Migra las páginas de jQuery a React conservando el backend PHP y MySQL');
    expect(r.keep).toEqual(['php', 'mysql']);
    expect(Object.keys(r.to)).toEqual(['frontend']);
  });

  it('never replaces a technology: an unknown one and two for one layer are refused', () => {
    expect(() => buildRequest(undefined, { to: 'cobolweb' })).toThrow(/no lo sustituye/);
    expect(() => buildRequest('migra esto a CobolWeb', {})).toThrow(/CobolWeb/);
    expect(buildRequest(undefined, { to: '  laravel@v12.1 ' }).to.backend).toMatchObject({
      id: 'laravel',
      version: '12.1',
    });
    expect(buildRequest(undefined, { to: 'php   8.4' }).to.language).toMatchObject({ id: 'php', version: '8.4' });
    expect(() => buildRequest('PHP a CobolWeb', {})).toThrow(/CobolWeb/);
    expect(() => buildRequest('PHP a CobolWeb con MySQL', {})).toThrow(/CobolWeb/);
    expect(to('from React to React Native')).toEqual({ frontend: 'react-native' });
    expect(() => buildRequest('PHP a Laravel y Django', {})).toThrow(/misma capa/);
    expect(() => buildRequest(undefined, { frontend: 'mysql' })).toThrow(/--frontend/);
  });

  it('reads each layer from its flag, with a version', () => {
    const r = buildRequest(undefined, { frontend: 'react', backend: 'nestjs@11', db: 'mysql' });
    expect(r.to.backend).toMatchObject({ id: 'nestjs', version: '11', source: 'requested' });
    expect(r.to.frontend?.id).toBe('react');
    expect(r.to.database?.id).toBe('mysql');
  });

  it('lets a full stack framework share the project with a front end that was asked for', () => {
    expect(to('PHP a React y Next.js')).toEqual({ frontend: 'react', backend: 'nextjs' });
  });
});

describe('discovery and mapping', () => {
  const plan = async (files: Record<string, string>, text: string) => {
    const root = project(files);
    const { profile } = await technologyProfile(root, { save: false });
    const inventory = await takeInventory(root, profile);
    const request = resolveRequest(buildRequest(text, {}), profile);
    return { inventory, request, plan: planMigration(request, profile, inventory) };
  };

  it('reads tables with commas and parentheses inside their types', () => {
    expect(tablesIn(PHP['schema.sql'])[0]).toMatchObject({
      name: 'books',
      columns: ['id INT PRIMARY KEY', 'price DECIMAL(8,2) DEFAULT 0', "kind ENUM('a,b','c')"],
    });
  });

  it('accounts for every source file and orders the work', async () => {
    const { inventory, request, plan: p } = await plan(PHP, 'PHP a Laravel');
    const names = inventory.components.map((c) => `${c.kind}:${c.name}`);
    expect(names).toEqual(
      expect.arrayContaining([
        'page:/',
        'page:/book.php',
        'form:POST book.php?id=…',
        'table:books',
        'module:lib/db.php',
        'client:js/app.js',
        'assets:img',
        'auth:session and access',
      ]),
    );
    expect(inventory.unassigned).toEqual([]);
    expect(request.to.database).toMatchObject({ id: 'mysql', source: 'kept' });
    expect(p.scope).toBe('full');
    expect(p.verified_route).toBe('php to laravel');
    const seen = new Set<string>();
    for (const i of p.increments) {
      for (const dep of i.deps) expect(seen.has(dep)).toBe(true);
      seen.add(i.id);
    }
    const planned = new Set(p.increments.flatMap((i) => i.components));
    for (const row of p.mapping) if (row.target !== 'unchanged') expect(planned.has(row.component)).toBe(true);
  });

  it('a partial migration leaves the server alone', async () => {
    const { inventory, plan: p } = await plan(PHP, 'jQuery a React conservando PHP');
    expect(p.scope).toBe('partial');
    const table = inventory.components.find((c) => c.kind === 'table');
    expect(p.mapping.find((r) => r.component === table?.id)).toMatchObject({ target: 'unchanged' });
  });

  it('asks a person where a rule cannot decide', async () => {
    const weak = {
      ...PHP,
      'login.php': '<?php session_start(); if (md5($_POST["password"]) == $x) { $_SESSION["u"] = 1; }',
    };
    const { inventory, plan: p } = await plan(weak, 'PHP a Laravel');
    const auth = inventory.components.find((c) => c.kind === 'auth');
    expect(p.mapping.find((r) => r.component === auth?.id)?.strategy).toBe('human_decision');
  });

  it('stops on an origin that is not there, on a contradiction, and when nothing changes', async () => {
    const ids = async (text: string) =>
      (await plan(PHP, text)).plan.issues.filter((i) => i.severity === 'blocker').map((i) => i.id);
    expect(await ids('Django a Laravel')).toContain('origin-not-found');
    expect(await ids('PHP a Laravel con PostgreSQL conservando MySQL')).toContain('keep-conflict');
    expect(await ids('pasar a PHP')).toContain('nothing-changes');
  });

  it('claims a proven route only when it covers everything that changes', async () => {
    const route = async (text: string) => (await plan(PHP, text)).plan.verified_route;
    expect(await route('jQuery a React conservando PHP')).toBe('jquery to react');
    expect(await route('jQuery a React y NestJS')).toBeNull();
    expect(await route('PHP 5.6 a PHP 8.4')).toBe('php 5 to php 8');
    expect(await route('PHP 7.4 a PHP 8.4')).toBeNull();
    expect(await route('PHP a Laravel con PostgreSQL')).toBeNull();
    expect(await route('PHP a Symfony')).toBeNull();
  });

  it('claims only the routes that the demonstration script runs', () => {
    const script = readFileSync(new URL('../../../scripts/demo-migrations.mjs', import.meta.url), 'utf8');
    for (const r of VERIFIED_ROUTES) expect(script).toContain(`route: '${routeName(r)}'`);
    expect(VERIFIED_ROUTES).toHaveLength(5);
  });
});

/** A small application: a page, a form with a hidden token, a login and an address that can move. */
async function app(options: { token?: boolean; base?: string; broken?: boolean } = {}): Promise<string> {
  const { base = '/book.php?id=1' } = options;
  const create = () =>
    createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (c: Buffer) => chunks.push(c));
      request.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        const signed = /user=ana/.test(request.headers.cookie ?? '');
        const page = (status: number, body: string) => {
          response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
          response.end(`<html><head><title>T</title></head><body>${body}</body></html>`);
        };
        if (request.url === '/') return page(200, `<h1>Caf&eacute;</h1>\n<p>${options.broken ? 'Bye' : 'Hola'}</p>`);
        if (request.url === base && request.method === 'POST') {
          if (options.token && form.get('_token') !== 'abc') return page(419, 'expired');
          response.writeHead(302, {
            location: `http://${request.headers.host}/private`,
            'set-cookie': 'user=ana; HttpOnly',
          });
          return response.end('moved');
        }
        if (request.url === base)
          return page(
            200,
            `<form method="post">${options.token ? '<input type="hidden" name="_token" value="abc">' : ''}<input name="reader"></form>`,
          );
        if (request.url === '/private') return signed ? page(200, 'in') : page(403, 'out');
        if (request.url === '/book.php?id=1') {
          response.writeHead(301, { location: base });
          return response.end();
        }
        return page(404, 'none');
      });
    });
  const { server, port } = await listenFetchable(create);
  servers.push(server);
  return `http://127.0.0.1:${port}`;
}

/** An address where nothing listens, on a port that fetch can open. */
async function nobody(): Promise<string> {
  const { server, port } = await listenFetchable(() => createServer());
  await new Promise((done) => server.close(done));
  return `http://127.0.0.1:${port}`;
}

const scenarios = (id: string, covers: string[], extra = '') => `schema_version: 1
migration: ${id}
paths: [{ from: "/book.php?id={id}", to: "/books/{id}" }]
scenarios:
  - id: home
    covers: ${JSON.stringify(covers)}
    steps: [{ path: "/" }]
${extra}  - id: ask
    steps:
      - { path: "/book.php?id=1", redirects: true }
      - { path: "/book.php?id=1", form: { reader: "Ana" } }
      - { path: "/private" }
`;

describe('comparison', () => {
  it('reads what a visitor reads', () => {
    expect(visibleText('<p>a<b>b</b></p><script>x</script><p>c &amp; d</p><!-- e -->')).toBe('ab c & d');
    expect(mapPath('/a.php?id=7', [])).toBe('/a.php?id=7');
    expect(visibleText('<title>t</title><p title="a > b">1 < 2</p><SCRIPT>if (a<b) x</SCRIPT ><p>ok')).toBe('1 < 2 ok');
    expect(visibleText('<head><title>t</title><body>seen')).toBe('seen');
    expect(visibleText('a<!-- never closed <p>b</p>')).toBe('a');
  });

  it('takes time in proportion to the page, however broken it is', () => {
    const started = performance.now();
    for (const part of ['<a ', '<form ', '<!--', '<script>', '<p a="', '< ', '<title>', '&amp'])
      visibleText(part.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('refuses any address that is not this computer', () => {
    for (const url of [
      'https://example.com',
      'http://10.0.0.1',
      'http://127.0.0.1.example.com',
      'http://localhost.example',
      'file:///x',
    ])
      expect(() => localBase(url, 'target-url')).toThrow();
    expect(localBase('http://localhost:8000', 'target-url').port).toBe('8000');
    expect(localBase('http://[::1]:8000', 'target-url').port).toBe('8000');
  });

  it('refuses scenarios that leave the application or explain nothing', () => {
    const file = (step: string, more = '') => `schema_version: 1\n${more}scenarios: [{ id: a, steps: [${step}] }]`;
    expect(() => parseScenarios(file('{ path: "//evil.example/" }'))).toThrow();
    expect(() => parseScenarios(file('{ path: "http://evil.example/" }'))).toThrow();
    expect(() => parseScenarios(file('{ path: "/", compare: [colour] }'))).toThrow();
    expect(() => parseScenarios(file('{ path: "/" }', 'ignore: [{ pattern: "x" }]\n'))).toThrow(/reason/);
  });
});

describe('a migration from the plan to the rollback', () => {
  const request = () => buildRequest('PHP a Laravel', {});

  it('works in another folder and never changes the original', async () => {
    const root = project(PHP, true);
    const m = await createPlan(root, request());
    expect(m.id).toBe('MIG-0001');
    writeFileSync(join(root, 'img/logo.png'), 'changed');
    await expect(startMigration(root, undefined)).rejects.toThrow(/cambió desde el plan/);
    writeFileSync(join(root, 'img/logo.png'), PHP['img/logo.png']);
    await expect(startMigration(root, undefined, { targetDir: join(root, 'inside') })).rejects.toThrow(
      /fuera del proyecto/,
    );

    const { migration } = await startMigration(root, undefined);
    const work = migration.workspace?.path ?? '';
    expect(migration.workspace).toMatchObject({ kind: 'worktree', branch: 'foker/mig-0001' });
    expect(readFileSync(join(work, 'index.php'), 'utf8')).toBe(PHP['index.php']);
    const state = await new StateStore(work).load();
    expect(state.items).toHaveLength(m.plan.increments.length);
    expect(state.items.at(-1)?.deps).toHaveLength(1);
    // From either folder it is the same migration, and starting twice changes nothing.
    expect((await findMigration(root)).home).toBe(work);
    expect((await startMigration(root, undefined)).resumed).toBe(true);
    expect((await migrationStatus(work)).next).toBe('baseline');

    rmSync(join(work, 'index.php'));
    const back = await rollbackMigration(root);
    expect(back).toMatchObject({ already: false, source_changed: [], kept: work });
    expect(existsSync(work)).toBe(true);
    expect(readFileSync(join(root, 'index.php'), 'utf8')).toBe(PHP['index.php']);
    expect((await rollbackMigration(work)).already).toBe(true);
    await expect(startMigration(root, undefined)).rejects.toThrow(/se revirtió/);
  }, 60_000);

  it('recreates a lost worktree without touching the others', async () => {
    const root = project(PHP, true);
    const other = join(root, '..', 'other');
    execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'other', other], { cwd: root, stdio: 'pipe' });
    rmSync(other, { recursive: true });
    await createPlan(root, request());
    const work = (await startMigration(root, undefined)).migration.workspace?.path ?? '';
    rmSync(work, { recursive: true });
    await startMigration(root, undefined);
    expect(existsSync(join(work, 'lib/db.php'))).toBe(true);
    // Its folder is missing, perhaps on a disk that is not connected: the record stays.
    expect(execFileSync('git', ['worktree', 'list'], { cwd: root, encoding: 'utf8' })).toContain('[other]');
  }, 60_000);

  it('copies a project without Git, and leaves out what can hold secrets', async () => {
    const root = project({ ...PHP, '.env': 'KEY=synthetic' });
    await createPlan(root, request());
    const { migration } = await startMigration(root, undefined);
    const work = migration.workspace?.path ?? '';
    expect(migration.workspace?.kind).toBe('copy');
    expect(migration.workspace?.not_copied).toEqual(['.env']);
    expect(existsSync(join(work, '.env'))).toBe(false);
    expect(existsSync(join(root, '.git'))).toBe(false);
  }, 60_000);

  it('leaves out of a worktree the sensitive files that somebody committed, without a commit deleting them', async () => {
    const secrets = { '.env': 'KEY=synthetic', 'app/.env.production': 'KEY=synthetic' };
    const root = project({ ...PHP, ...secrets }, true);
    await createPlan(root, request());
    const { migration } = await startMigration(root, undefined);
    const work = migration.workspace?.path ?? '';
    const git = (...args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8' });
    expect(migration.workspace?.kind).toBe('worktree');
    expect(migration.workspace?.not_copied).toEqual(Object.keys(secrets));
    for (const path of Object.keys(secrets)) {
      expect(existsSync(join(work, path)), path).toBe(false);
      expect(readFileSync(join(root, path), 'utf8')).toBe('KEY=synthetic');
    }
    expect(git('status', '--porcelain')).not.toMatch(/\.env/);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'work', '--allow-empty');
    expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toContain('app/.env.production');
    // A test value that a person writes there stays, and starting again does not remove it.
    writeFileSync(join(work, '.env'), 'KEY=test');
    await startMigration(root, undefined);
    expect(readFileSync(join(work, '.env'), 'utf8')).toBe('KEY=test');
  }, 60_000);

  it('finishes a start that was interrupted, and recovers when the folder is gone', async () => {
    const root = project(PHP);
    const m = await createPlan(root, request());
    const place = join(root, '..', 'app-mig-0001');
    // What an interruption leaves: the state says starting, with part of the files.
    const file = join(root, '.foker/autofoker/migrations', m.id, 'state.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(
      file,
      JSON.stringify({
        ...state,
        stage: 'starting',
        workspace: { path: place, kind: 'copy', branch: null, items: {}, not_copied: [] },
      }),
    );
    mkdirSync(place);
    writeFileSync(join(place, 'index.php'), PHP['index.php']);
    expect((await migrationStatus(root)).next).toBe('restart');
    await startMigration(root, undefined);
    expect(readFileSync(join(place, 'lib/db.php'), 'utf8')).toBe(PHP['lib/db.php']);
    rmSync(place, { recursive: true });
    expect(await migrationStatus(root)).toMatchObject({ workspace_missing: true, next: 'restart' });
    await startMigration(root, undefined);
    expect(existsSync(join(place, 'lib/db.php'))).toBe(true);
    // The new folder has its tasks, and each increment points to one of them.
    const tasks = JSON.parse(readFileSync(join(place, '.foker/autofoker/state.json'), 'utf8')).items;
    expect(tasks).toHaveLength(m.plan.increments.length);
    expect(
      (await migrationStatus(root)).increments.every((i) => tasks.some((t: { id: string }) => t.id === i.item)),
    ).toBe(true);
  }, 60_000);

  it('links the tasks again when the interruption came after creating them', async () => {
    const root = project(PHP);
    const m = await createPlan(root, request());
    const started = (await startMigration(root, undefined)).migration;
    const place = started.workspace?.path ?? '';
    for (const stage of ['starting', 'started']) {
      for (const folder of [root, place]) {
        const file = join(folder, '.foker/autofoker/migrations', m.id, 'state.json');
        const state = JSON.parse(readFileSync(file, 'utf8'));
        writeFileSync(file, JSON.stringify({ ...state, stage, workspace: { ...state.workspace, items: {} } }));
      }
      const again = (await startMigration(root, undefined)).migration;
      expect(again.workspace?.items).toEqual(started.workspace?.items);
    }
    const tasks = JSON.parse(readFileSync(join(place, '.foker/autofoker/state.json'), 'utf8')).items;
    expect(tasks).toHaveLength(m.plan.increments.length);
  }, 60_000);

  it('verifies, fails and needs a person for the right reasons', async () => {
    const root = project(PHP);
    const m = await createPlan(root, request());
    const work = (await startMigration(root, undefined)).migration.workspace?.path ?? '';
    const home = m.inventory.components.find((c) => c.name === '/')?.id ?? '';
    const write = (text: string) => writeFileSync(join(work, scenariosPath(m.id)), text);
    write(scenarios(m.id, [home]));
    const sourceUrl = await app();
    const targetUrl = await app({ token: true, base: '/books/1' });
    await expect(verifyMigration(work, undefined, { targetUrl })).rejects.toThrow(/línea base/);
    const good = await verifyMigration(work, undefined, { sourceUrl, targetUrl });
    expect(good.verification?.scenarios.map((s) => [s.id, s.verdict, s.differences])).toEqual([
      ['home', 'VERIFIED', []],
      ['ask', 'VERIFIED', []],
    ]);
    // One page proves one page, never the whole migration.
    expect(good.verification?.overall).toBe('PARTIALLY_VERIFIED');
    expect(good.verification?.components.find((c) => c.component === home)?.verdict).toBe('VERIFIED');

    const bad = await verifyMigration(work, undefined, {
      targetUrl: await app({ token: true, base: '/books/1', broken: true }),
    });
    expect(bad.verification?.overall).toBe('FAILED');
    expect(bad.verification?.scenarios[0]?.differences[0]).toMatchObject({ field: 'text', accepted: null });

    write(scenarios(m.id, [home], '    differences: [{ step: 1, field: text, reason: "new greeting" }]\n'));
    const accepted = await verifyMigration(work, undefined, {
      targetUrl: await app({ token: true, base: '/books/1', broken: true }),
    });
    expect(accepted.verification?.scenarios[0]?.verdict).toBe('REQUIRES_HUMAN_REVIEW');
    expect(accepted.verification?.overall).not.toBe('VERIFIED');

    write(scenarios(m.id, ['C99']));
    await expect(verifyMigration(work, undefined, { targetUrl })).rejects.toThrow(/desconocidos/);
    write(`${scenarios(m.id, [home])}  - id: new\n    steps: [{ path: "/" }]\n`);
    await expect(verifyMigration(work, undefined, { targetUrl })).rejects.toThrow(/cambiaron/);
    write(scenarios(m.id, [home]));
    writeFileSync(join(work, 'index.php'), 'x');
    expect((await migrationStatus(work)).verification_stale).toBe(true);
    servers[0]?.close();
    await expect(baselineMigration(work, undefined, await nobody())).rejects.toThrow(/no responde/);
  }, 60_000);

  it('needs every equal file of the original, not only one of them', async () => {
    const root = project({ ...PHP, 'img/logo.svg': '<svg id="one"/>', 'icons/logo.svg': '<svg id="one"/>' });
    const m = await createPlan(root, request());
    const work = (await startMigration(root, undefined)).migration.workspace?.path ?? '';
    const home = m.inventory.components.find((c) => c.name === '/')?.id ?? '';
    mkdirSync(join(work, `foker/migrations/${m.id}`), { recursive: true });
    writeFileSync(join(work, `foker/migrations/${m.id}/scenarios.yaml`), scenarios(m.id, [home]));
    const url = await app();
    const verdictOf = async (folder: string) => {
      const done = await verifyMigration(work, undefined, { sourceUrl: url, targetUrl: target });
      const c = m.inventory.components.find((x) => x.sources.some((s) => s.startsWith(folder)));
      return done.verification?.components.find((v) => v.component === c?.id)?.verdict;
    };
    const target = await app({ token: true, base: '/books/1' });
    // Another folder is not a loss.
    mkdirSync(join(work, 'public'));
    renameSync(join(work, 'img/logo.svg'), join(work, 'public/logo.svg'));
    expect(await verdictOf('img')).toBe('VERIFIED');
    rmSync(join(work, 'public/logo.svg'));
    expect(await verdictOf('img')).toBe('NOT_TESTED');
    // The other one is still in its place.
    expect(await verdictOf('icons')).toBe('VERIFIED');
  }, 60_000);

  it('does not take two applications that crash for two that behave the same', async () => {
    const root = project(PHP);
    const m = await createPlan(root, request());
    const work = (await startMigration(root, undefined)).migration.workspace?.path ?? '';
    const home = m.inventory.components.find((c) => c.name === '/')?.id ?? '';
    const serve = async (healthy: string) => {
      const create = () =>
        createServer((req, res) => {
          const ok = req.url === healthy;
          res.writeHead(ok ? 200 : 500, { 'content-type': 'text/html' }).end(ok ? '<p>Hello</p>' : '');
        });
      const { server, port } = await listenFetchable(create);
      servers.push(server);
      return `http://127.0.0.1:${port}`;
    };
    writeFileSync(
      join(work, scenariosPath(m.id)),
      `schema_version: 1\nmigration: ${m.id}\nscenarios:\n  - id: home\n    covers: [${home}]\n    steps: [{ path: "/" }, { path: "/list" }]\n`,
    );
    await expect(baselineMigration(work, undefined, await serve('/none'))).rejects.toThrow(/falla en todos los pasos/);
    expect((await baselineMigration(work, undefined, await serve('/'))).failed).toEqual(['home #2']);
    const { verification } = await verifyMigration(work, undefined, { targetUrl: await serve('/') });
    expect(verification?.scenarios[0]).toMatchObject({
      verdict: 'REQUIRES_HUMAN_REVIEW',
      differences: [{ step: 2, field: 'status', original: '500', migrated: '500' }],
    });
    // Page errors that PHP sends with a 200 are failures too.
    expect(crashed({ status: 200, text: 'Fatal error: Uncaught Error in /a.php on line 3' } as Observed)).toBe(true);
    expect(crashed({ status: 404, text: 'No page' } as Observed)).toBe(false);
  }, 60_000);

  it('follows the declared addresses in the canonical one, and only in the name of the site', async () => {
    const root = project(PHP);
    const m = await createPlan(root, request());
    const work = (await startMigration(root, undefined)).migration.workspace?.path ?? '';
    const serve = async (canonical: string) => {
      const create = () =>
        createServer((_req, res) => {
          res
            .writeHead(200, { 'content-type': 'text/html' })
            .end(`<title>B</title><link rel="canonical" href="${canonical}"><p>Book</p>`);
        });
      const { server, port } = await listenFetchable(create);
      servers.push(server);
      return `http://127.0.0.1:${port}`;
    };
    writeFileSync(
      join(work, scenariosPath(m.id)),
      `schema_version: 1\nmigration: ${m.id}\npaths: [{ from: "/book.php?id={id}", to: "/books/{id}" }]\nscenarios:\n  - id: book\n    steps: [{ path: "/book.php?id=7", compare: [seo] }]\n`,
    );
    const sourceUrl = await serve('https://site.example.test/book.php?id=7');
    const verdict = async (canonical: string) =>
      (await verifyMigration(work, undefined, { sourceUrl, targetUrl: await serve(canonical) })).verification
        ?.scenarios[0]?.verdict;
    expect(await verdict('https://site.example.test/books/7')).toBe('VERIFIED');
    expect(await verdict('https://site.example.test/books/8')).toBe('FAILED');
    expect(await verdict('https://other.example.test/books/7')).toBe('FAILED');
    expect(await verdict('https://site.example.test/book.php?id=7')).toBe('FAILED');
  }, 60_000);

  it('only a person drops a component or settles what was left to a person', async () => {
    const root = project(PHP);
    const m = await createPlan(root, request());
    const id = m.inventory.components[0]?.id ?? '';
    await expect(decide(root, undefined, id, 'obsolete', 'unused', { kind: 'agent' } as never)).rejects.toThrow(
      /persona/,
    );
    await expect(decide(root, undefined, id, 'obsolete', '', { kind: 'terminal' } as never)).rejects.toThrow(/reason/);
    const done = await decide(root, undefined, id, 'obsolete', 'unused', { kind: 'terminal' } as never);
    expect(done.plan.mapping[0]).toMatchObject({ strategy: 'obsolete', decided: { by: 'user' } });
  }, 60_000);

  it('a dry run writes nothing', async () => {
    const root = project(PHP);
    const m = await createPlan(root, request(), { dryRun: true });
    expect(m.plan.increments.length).toBeGreaterThan(0);
    expect(existsSync(join(root, '.foker'))).toBe(false);
    expect(existsSync(join(root, 'foker'))).toBe(false);
  });
});

describe('legacy work', () => {
  it('explains the code and records its behaviour before the change, without proposing a migration', async () => {
    const root = project({
      ...PHP,
      'old.php': '<?php include "lib/db.php"; $a = split(",", $x); mysql_query("SELECT 1");',
    });
    const brief = await legacyBrief(root, 'Corrige el total de préstamos');
    expect(brief.shared[0]).toEqual({ path: 'lib/db.php', used_by: 3 });
    expect(brief.relations).toContainEqual({ from: 'index.php', to: 'book.php', kind: 'link' });
    expect(brief.has_tests).toBe(false);
    expect(brief.findings.length).toBeGreaterThan(0);
    expect(brief.tasks).toHaveLength(2);
    expect(brief.tasks[1]?.deps).toEqual([brief.tasks[0]?.title]);
    expect(JSON.stringify(brief.tasks)).not.toMatch(/migra/i);
  });
});
