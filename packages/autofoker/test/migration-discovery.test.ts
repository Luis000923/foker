import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  baselineMigration,
  beyond,
  buildRequest,
  cancelItem,
  characterize,
  createPlan,
  dependencyOrder,
  fieldsOf,
  type Migration,
  parseScenarios,
  readIntent,
  renderPlanDocument,
  repairTasks,
  StateStore,
  scenariosPath,
  scenarioTemplate,
  startMigration,
  traceMigration,
  tracePath,
  verifyMigration,
} from '../src/index.js';

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
function project(files: Record<string, string>): string {
  const base = mkdtempSync(join(tmpdir(), 'foker discovery '));
  dirs.push(base);
  const root = join(base, 'app');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const plan = (files: Record<string, string>, request = 'PHP a Laravel') =>
  createPlan(project(files), buildRequest(request, {}), { dryRun: true, mode: 'advanced' });
const id = (m: Migration, name: string) => m.inventory.components.find((c) => c.name === name)?.id;

/** Rental of tools: written for these tests, unlike any project used to develop the rules. */
const RENTAL = {
  'index.php': '<?php ?><h1>Tools</h1>',
  'rent.php': `<?php
require 'inc/fees.php';
require 'inc/lost.php';
if (!isset($_SESSION['clerk'])) { header('Location: /login.php'); exit; }
$days = (int) $_GET['days'];
if ($days > 30) { $error = 'Thirty days at most'; }
echo fee($days);
?>
<form method="post" action="rent.php">
<input type="hidden" name="csrf" value="x">
<select name="tool"><option value="saw">Saw</option><option value="drill">Drill</option></select>
<input name="days" type="number" min="1" max="30" required>
<input name="mail" type="email" maxlength="40">
<button name="go">Go</button>
</form>`,
  'inc/fees.php':
    "<?php\nrequire 'inc/db.php';\nfunction fee($days) {\n  $price = 700 * $days;\n  if ($days >= 7) return round($price * 0.85);\n  return $price;\n}\n",
  'inc/db.php': "<?php $db = new PDO('mysql:host=' . getenv('DB_HOST'));\n$db->query('SELECT * FROM rentals');\n",
  'db.sql':
    "CREATE TABLE rentals (id INT PRIMARY KEY, state ENUM('open','closed') NOT NULL, days INT CHECK (days > 0));",
};

describe('what the code says that a migration can lose', () => {
  it('finds rules of each kind with their place', async () => {
    const { inventory } = await plan(RENTAL);
    const rules = (inventory.rules ?? []).map((r) => `${r.kind} ${r.source}`);
    expect(rules).toEqual(
      expect.arrayContaining([
        'permission rent.php:4',
        'condition rent.php:6',
        'condition inc/fees.php:5',
        'calculation inc/fees.php:4',
        'field rent.php:9',
        'constraint db.sql:1',
      ]),
    );
    const text = (inventory.rules ?? []).map((r) => r.text).join('\n');
    expect(text).toContain('0.85');
    expect(text).toContain('days: required, min 1, max 30, number');
    expect(text).toContain('tool: one of saw, drill');
  });

  it('says what the project names and does not have, and what the server has to bring', async () => {
    const m = await plan(RENTAL);
    expect(m.inventory.needs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'file', name: 'inc/lost.php', source: 'rent.php:3', present: false }),
        expect.objectContaining({ kind: 'environment', name: 'DB_HOST', present: null }),
        expect.objectContaining({ kind: 'extension', name: 'pdo_mysql', present: null }),
      ]),
    );
    expect(m.plan.issues.find((i) => i.id === 'missing-dependencies')?.message).toContain('inc/lost.php');
    expect(renderPlanDocument(m)).toContain('## Rules found in the code');
  });

  it('tells a package that is used and not declared from one of Node', async () => {
    const m = await plan(
      {
        'package.json': '{"name":"x","dependencies":{"express":"5"}}',
        'server.js':
          "const express = require('express');\nconst fs = require('node:fs');\nconst dayjs = require('dayjs');\nconst app = express();\napp.get('/', (q, r) => r.send('x'));\n",
      },
      'Express a FastAPI',
    );
    expect(m.inventory.needs?.filter((n) => n.kind === 'package').map((n) => n.name)).toEqual(['dayjs']);
  });

  it('reads a file made to be slow in a time that grows with its size', async () => {
    const gap = ' '.repeat(100_000);
    const start = Date.now();
    await plan(
      {
        'package.json': '{"name":"x","dependencies":{"express":"5"}}',
        'a.js': `import${gap}x\nif (a * ${gap}b) {}\n`,
        'b.php': `<?php include${gap}x; if ($a % ${gap}b) {}\n`,
        'c.py': `${'\n'.repeat(100_000)}x = 1\n`,
      },
      'Express a FastAPI',
    );
    expect(Date.now() - start).toBeLessThan(15_000);
  }, 60_000);

  it('never writes a secret of the code in the plan', async () => {
    const key = ['AKIA', 'QW7RT2YP', 'LK5HG3FD'].join('');
    const m = await plan({ 'a.php': `<?php if ($role === 'admin' && $key === '${key}') { exit('no'); }` });
    expect(JSON.stringify(m.inventory.rules)).not.toContain(key);
  });

  it('orders the work by what it needs, also with a cycle and a long chain', () => {
    const link = (from: string, to: string) => ({ from, to, kind: 'include' as const });
    expect(dependencyOrder(['a', 'b', 'c'], [link('a', 'b'), link('b', 'c')])).toEqual(['c', 'b', 'a']);
    expect(dependencyOrder(['a', 'b'], [link('a', 'b'), link('b', 'a')]).sort()).toEqual(['a', 'b']);
    const ids = Array.from({ length: 20_000 }, (_, i) => `n${i}`);
    const chain = ids.slice(1).map((x, i) => link(ids[i] as string, x));
    expect(dependencyOrder(ids, chain)[0]).toBe('n19999');
  });

  it('an increment waits only for those that hold what it needs', async () => {
    const files: Record<string, string> = { 'index.php': '<?php ?>', 'lib/a.php': '<?php function a() {}' };
    for (let i = 0; i < 20; i++) files[`p${i}.php`] = i < 2 ? "<?php require 'lib/a.php';" : '<?php echo 1;';
    const m = await plan(files);
    const pages = m.plan.increments.filter((i) => i.title.startsWith('Move pages'));
    const server = m.plan.increments.find((i) => i.title.startsWith('Move server'))?.id;
    expect(pages.length).toBe(3);
    expect(pages.filter((i) => i.deps.includes(server ?? '-')).length).toBe(1);
  });
});

describe('characterization tests', () => {
  it('covers empty, outside each limit and accepted, without inventing results', async () => {
    const m = await plan(RENTAL);
    const form = characterize(m.inventory, () => true).find((s) => s.id.startsWith('form-'));
    const sent = form?.steps.flatMap((s) => (s.form ? [s.form] : [])) ?? [];
    expect(sent[0]).toEqual({ tool: '', days: '', mail: '' });
    expect(sent.map((s) => s['days'])).toEqual(expect.arrayContaining(['0', '31']));
    expect(sent.some((s) => s['mail']?.length === 41)).toBe(true);
    expect(sent.at(-1)).toEqual({ tool: 'saw', days: '1', mail: 'persona@example.test' });
    expect(sent.some((s) => 'csrf' in s || 'go' in s)).toBe(false);
    const parsed = parseScenarios(scenarioTemplate(m));
    expect(parsed.scenarios.map((s) => s.id)).toEqual(expect.arrayContaining([form?.id]));
  });

  it('takes a limit that is not a length as no limit', () => {
    for (const max of ['-2', '1.5', 'abc', '99999999999', '']) {
      const [field] = fieldsOf(`<input name="x" maxlength="${max}">`);
      if (!field) throw new Error('no field');
      expect(beyond(field).join('').length, max).toBeLessThan(3000);
    }
  });

  it('reads the fields as a browser does', () => {
    const fields = fieldsOf(
      `<input name=a><input type=radio name=r value=x><input type=radio name=r value=y><textarea name="t" maxlength="3"></textarea><input type="submit" name="s">`,
    );
    expect(fields.map((f) => [f.name, f.type, f.options.join()])).toEqual([
      ['a', 'text', ''],
      ['r', 'radio', 'x,y'],
      ['t', 'textarea', ''],
    ]);
    expect(beyond(fields[2] as never)).toEqual(['xxxx']);
  });
});

describe('what a person asks in their own words', () => {
  const kind = (text: string) => {
    const i = readIntent(text);
    return 'layer' in i && i.layer ? `${i.kind} ${i.layer}` : i.kind;
  };
  it.each([
    ['Quiero mejorar mi página PHP sin cambiar de tecnología.', 'maintain'],
    ['Quiero migrar mi página a Laravel y React conservando el diseño y la base de datos.', 'migrate'],
    ['Quiero actualizar únicamente el frontend.', 'maintain frontend'],
    ['Quiero continuar una migración interrumpida.', 'continue'],
    ['Quiero comprobar que ninguna funcionalidad se perdió.', 'verify'],
    ['Sigue con la migración donde la dejé', 'continue'],
    ['Pasa la web de WordPress a Next.js', 'migrate'],
    ['Migra a Laravel y comprueba que nada se pierde', 'migrate'],
    ['Quiero migrar mi tienda a algo más moderno', 'migrate_unnamed'],
    ['Resume my interrupted migration', 'continue'],
    ['Make sure no feature was lost', 'verify'],
    ['I want to update only the backend', 'maintain backend'],
    ['Convert this Express API to FastAPI', 'migrate'],
    ['Improve my old site without changing technology', 'maintain'],
    ['Añade un botón para exportar a CSV', 'other'],
    ['Termina el formulario de contacto', 'other'],
  ])('%s', (text, expected) => {
    expect(kind(text)).toBe(expected);
  });
});

describe('trace and corrections', () => {
  async function started() {
    const root = project({ 'index.php': '<?php ?><h1>Hi</h1>', 'about.php': '<?php ?><h1>About</h1>' });
    const m = await createPlan(root, buildRequest('PHP a Laravel', {}));
    const { migration } = await startMigration(root, m.id);
    const work = migration.workspace?.path as string;
    return { root, work, m: migration };
  }

  it('is complete only when each part has a target that exists and each new file belongs to one', async () => {
    const { work, m } = await started();
    expect((await traceMigration(work)).complete).toBe(false);
    mkdirSync(join(work, 'app'));
    writeFileSync(join(work, 'app/Home.php'), '<?php');
    writeFileSync(join(work, 'app/Extra.php'), '<?php');
    const [home, about] = [id(m, '/'), id(m, '/about.php')];
    const write = (lines: string) =>
      writeFileSync(join(work, tracePath(m.id)), `schema_version: 1\ncomponents:\n${lines}`);
    write(`  ${home}: [app/Home.php]\n  ${about}: [app/About.php]\n`);
    const partial = await traceMigration(work);
    expect(partial).toMatchObject({ complete: false, unclaimed: ['app/Extra.php'] });
    expect(partial.rows.find((r) => r.component === about)).toMatchObject({
      state: 'target_missing',
      missing: ['app/About.php'],
    });
    write(`  ${home}: [app/Home.php]\n  ${about}: [app/Home.php]\nsupport: [app/Extra.php]\n`);
    expect((await traceMigration(work)).complete).toBe(true);
    write(`  ${home}: ["../../secret"]\n`);
    await expect(traceMigration(work)).rejects.toThrow(/ruta relativa/);
    write('  C99: [app/Home.php]\n');
    await expect(traceMigration(work)).rejects.toThrow(/desconocidos/);
  });

  it('a snapshot that nobody took is not a failure and not a proof', async () => {
    const { work, m } = await started();
    const [home, about] = [id(m, '/'), id(m, '/about.php')];
    const server = createServer((_q, r) => r.setHeader('content-type', 'text/html').end('<h1>Hi</h1>'));
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    writeFileSync(
      join(work, scenariosPath(m.id)),
      `schema_version: 1\nscenarios:\n  - { id: pages, covers: [${home}, ${about}], steps: [{ path: "/" }] }\n  - { id: look, covers: [${home}], snapshot: { original: a.json, migrated: b.json } }\n`,
    );
    await baselineMigration(work, m.id, url);
    const verdicts = async () => {
      const v = (await verifyMigration(work, m.id, { targetUrl: url })).verification;
      return [v?.overall, v?.components.find((c) => c.component === home)?.verdict];
    };
    expect(await verdicts()).toEqual(['PARTIALLY_VERIFIED', 'NOT_TESTED']);
    writeFileSync(join(work, 'a.json'), '{"look":1}');
    expect(await verdicts()).toEqual(['PARTIALLY_VERIFIED', 'NOT_TESTED']);
    writeFileSync(join(work, 'b.json'), '{"look":2}');
    expect(await verdicts()).toEqual(['FAILED', 'FAILED']);
    writeFileSync(join(work, 'b.json'), '{"look":1}');
    expect(await verdicts()).toEqual(['VERIFIED', 'VERIFIED']);
  });

  it('a failed component becomes a task once, and another one when it fails again', async () => {
    const { work, m } = await started();
    const page = (text: string) =>
      new Promise<string>((done) => {
        const server = createServer((_q, r) => r.setHeader('content-type', 'text/html').end(`<h1>${text}</h1>`));
        servers.push(server);
        server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
      });
    const [original, wrong] = [await page('Hi'), await page('Bye')];
    writeFileSync(
      join(work, scenariosPath(m.id)),
      `schema_version: 1\nscenarios:\n  - { id: home, covers: [${id(m, '/')}], steps: [{ path: "/" }] }\n`,
    );
    await baselineMigration(work, m.id, original);
    const failed = await verifyMigration(work, m.id, { targetUrl: wrong });
    // While its unit is open, making it work is that unit: no second task for the same work.
    expect(await repairTasks(failed)).toEqual([]);
    await new StateStore(work).update(async (state) => {
      for (const i of state.items) i.status = 'done';
    });
    const first = await repairTasks(failed);
    expect(first).toHaveLength(1);
    expect(await repairTasks(failed)).toEqual([]);
    const store = new StateStore(work);
    const item = (await store.load()).items.find((i) => i.id === first[0]);
    expect(item?.title).toMatch(/^MIG-0001 fix C\d\d \(1\)/);
    // The number of the attempt changes the title, not what a person decided about it.
    await cancelItem(work, first[0] as string, { actor: 'cli:ana', origin: { kind: 'terminal' } });
    const [second] = await repairTasks(failed);
    const next = (await store.load()).items.find((i) => i.id === second);
    expect(next?.title).toMatch(/ \(2\)/);
    expect(next).toMatchObject({ status: 'paused', stop: { cause: 'person_request', actor: 'cli:ana' } });
    expect(await repairTasks(failed)).toEqual([]);

    // The same when the person cancelled the unit of the plan and not its correction.
    await store.update(async (state) => {
      state.items = state.items.filter((i) => !i.title.includes(' fix '));
      for (const i of state.items) Object.assign(i, { status: 'cancelled', stop: next?.stop });
    });
    const [instead] = await repairTasks(failed);
    expect((await store.load()).items.find((i) => i.id === instead)).toMatchObject({
      status: 'paused',
      stop: { cause: 'person_request' },
    });
  });
});

describe('the answer of a permission when the visitor has no form', () => {
  /** An application that asks for its token before the permission, as most frameworks do. */
  const app = (options: { token: boolean; allowed: boolean }) =>
    new Promise<string>((done) => {
      const server = createServer((request, response) => {
        if (request.method === 'GET') {
          if (options.token) response.setHeader('set-cookie', 'XSRF-TOKEN=abc%3D; path=/');
          response.setHeader('content-type', 'text/html').end('<h1>Panel</h1>');
        } else {
          request.resume();
          const refused = options.token && request.headers['x-xsrf-token'] !== 'abc=';
          response.statusCode = refused ? 419 : options.allowed ? 200 : 403;
          response.setHeader('content-type', 'text/html').end('<p>Answer</p>');
        }
      });
      servers.push(server);
      server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });
  const run = async (extra: string, allowed: boolean) => {
    const root = project({ 'index.php': '<?php ?><h1>Hi</h1>' });
    const m = await createPlan(root, buildRequest('PHP a Laravel', {}));
    const work = (await startMigration(root, m.id)).migration.workspace?.path as string;
    writeFileSync(
      join(work, scenariosPath(m.id)),
      `schema_version: 1\nscenarios:\n  - { id: refused, covers: [${id(m, '/')}], steps: [{ path: "/" }, { path: "/", form: { id: "1" }${extra} }] }\n`,
    );
    await baselineMigration(work, m.id, await app({ token: false, allowed: false }));
    const v = (await verifyMigration(work, m.id, { targetUrl: await app({ token: true, allowed }) })).verification;
    return v?.scenarios[0];
  };

  it('reaches the permission with the token of the session, and finds one that is missing', async () => {
    expect((await run('', false))?.differences[0]).toMatchObject({ original: '403', migrated: '419' });
    expect((await run(', without_form: true', false))?.verdict).toBe('VERIFIED');
    // The answer about the token hid this one: anybody could do it.
    expect((await run(', without_form: true', true))?.differences[0]).toMatchObject({
      original: '403',
      migrated: '200',
    });
  });
});
