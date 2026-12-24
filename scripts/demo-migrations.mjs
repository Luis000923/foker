// Runs the migrations that Foker claims as verified (`VERIFIED_ROUTES`), from the plan to the comparison, with
// synthetic data on this computer. The migrated code of `bench/migrations` stands for the work of the agent: what is
// proven is that the plan, the isolated workspace, the baseline and the comparison lead to an equivalent application,
// and that a defect put there on purpose is found.
//
// Usage: node scripts/demo-migrations.mjs [php-laravel] [jquery-react] [express-fastapi] [php-upgrade] [mysql-postgresql] [--keep]
// Needs PHP 8.3+ (pdo_mysql, mysqli), Composer, npm, Python 3 and Docker.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// `FOKER_CLI` runs it with an installed package instead of this checkout.
const cli = process.env['FOKER_CLI'] ?? join(root, 'packages/cli/dist/bin.js');
const args = process.argv.slice(2);
const wanted = args.filter((a) => !a.startsWith('--'));
const base = mkdtempSync(join(tmpdir(), 'foker-migrations-'));
/** @type {(() => unknown)[]} */
const closers = [];
/** @typedef {{ id: string, kind: string, name: string }} Component */
/**
 * @typedef {{ step: number, request: string, field: string, original: string, migrated: string }} Difference
 * @typedef {{ component: string, strategy: string }} Row
 * @typedef {{ id: string, overall: string, complete: boolean, verification_stale: boolean, kept: string,
 *   source_changed: string[], inventory: { components: Component[] },
 *   request: { to: Record<string, { id: string, source: string } | undefined> },
 *   plan: { scope: string, layers: string[], mapping: Row[], increments: unknown[], issues: { severity: string }[] },
 *   migration: { workspace: { path: string, kind: string, items: Record<string, string> } },
 *   scenarios: { id: string, verdict: string, differences: Difference[] }[],
 *   components: { component: string, verdict: string }[] }} Reply
 */
/** @typedef {{ allow?: number[], cwd?: string, env?: NodeJS.ProcessEnv, input?: string, shell?: boolean }} RunOptions */

/**
 * @param {string} command
 * @param {string[]} argv
 * @param {RunOptions} options
 */
function run(command, argv, options = {}) {
  const result = spawnSync(command, argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.error || !(options.allow ?? [0]).includes(result.status ?? -1))
    throw new Error(
      `${command} ${argv.join(' ').slice(0, 200)}: ${result.error?.message ?? `exit ${result.status}`}\n${`${result.stderr}${result.stdout}`.slice(0, 2000)}`,
    );
  return result.stdout;
}
/**
 * The reply is the JSON of the CLI; each mode fills its own fields.
 * @param {string} cwd
 * @param {string[]} argv
 * @returns {Reply}
 */
const foker = (cwd, argv, allow = [0]) => {
  const reply = JSON.parse(run(process.execPath, [cli, ...argv, '--json'], { cwd, allow }));
  return reply.data ?? reply;
};
/**
 * @param {boolean} ok
 * @param {string} message
 */
function check(ok, message) {
  if (!ok) throw new Error(`not as expected: ${message}`);
  console.log(`  ok  ${message}`);
}
/** @returns {Promise<number>} */
const freePort = () =>
  new Promise((done, fail) => {
    const server = createServer().once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      server.close(() => done(port));
    });
  });
/** @param {string} url */
async function ready(url) {
  for (let i = 0; i < 200; i++) {
    if (
      await fetch(url).then(
        () => true,
        () => false,
      )
    )
      return new URL(url).origin;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${url} did not start`);
}
/**
 * @param {string} command
 * @param {(port: number) => string[]} argv
 * @param {string} cwd
 * @param {(port: number) => Record<string, string>} env
 */
async function launch(command, argv, cwd, env = () => ({}), path = '/') {
  const port = await freePort();
  const child = spawn(command, argv(port), { cwd, env: { ...process.env, ...env(port) }, stdio: 'ignore' });
  closers.push(() => child.kill());
  return ready(`http://127.0.0.1:${port}${path}`);
}
/**
 * @param {string[]} argv
 * @param {string} cwd
 * @param {Record<string, string>} env
 */
const serve = (argv, cwd, env = {}) =>
  launch(
    'php',
    (port) => ['-d', 'display_errors=0', '-d', 'opcache.enable=0', '-S', `127.0.0.1:${port}`, ...argv],
    cwd,
    () => env,
  );
/** @param {string} dir */
function treeHash(dir) {
  const hash = createHash('sha256');
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter((p) => !/[\\/](\.git|\.foker|foker)[\\/]/.test(p))
    .sort())
    hash.update(file.slice(dir.length)).update(readFileSync(file));
  return hash.digest('hex');
}
/** A project of the person: the fixture under Git, as it would be found. */
/** @param {string} name */
function project(name) {
  const dir = join(base, name);
  cpSync(join(root, 'bench/migrations', name, 'original'), dir, { recursive: true });
  /** @param {string[]} a */
  const git = (...a) =>
    run('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.test', '-c', 'commit.gpgsign=false', ...a], {
      cwd: dir,
    });
  git('init', '--quiet');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Original');
  return dir;
}
/** Replaces kind:name in `covers` with the ids that the plan gave. */
/**
 * @param {string} text
 * @param {Component[]} components
 */
function covers(text, components) {
  return text.replace(/^(\s+covers: )(\[.*\])$/gm, (_, lead, list) => {
    const ids = /** @type {string[]} */ (JSON.parse(list)).map((wantedName) => {
      const found = components.find((c) => `${c.kind}:${c.name}` === wantedName);
      if (!found)
        throw new Error(
          `the plan has no ${wantedName}; it has ${components.map((c) => `${c.kind}:${c.name}`).join(', ')}`,
        );
      return found.id;
    });
    return `${lead}${JSON.stringify(ids)}`;
  });
}

/** The same MySQL for every demonstration: only on this computer and without a volume. */
async function database() {
  const password = randomBytes(12).toString('hex');
  const port = await freePort();
  const name = `foker-demo-${process.pid}`;
  run('docker', [
    'run',
    '--rm',
    '-d',
    '--name',
    name,
    '-e',
    `MYSQL_ROOT_PASSWORD=${password}`,
    '-p',
    `127.0.0.1:${port}:3306`,
    '--tmpfs',
    '/var/lib/mysql',
    'mysql:8.4',
  ]);
  closers.push(() => spawnSync('docker', ['stop', '-t', '1', name], { stdio: 'ignore' }));
  /** @param {string} text */
  const sql = (text, db = '') =>
    run(
      'docker',
      [
        'exec',
        '-i',
        '-e',
        `MYSQL_PWD=${password}`,
        name,
        'mysql',
        '--protocol=tcp',
        '-uroot',
        '-N',
        '--default-character-set=utf8mb4',
        ...(db ? [db] : []),
      ],
      { input: text },
    );
  for (let i = 0; ; i++) {
    try {
      sql('SELECT 1');
      break;
    } catch (error) {
      if (i > 90) throw error;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  /** @param {string} db */
  const env = (db) => ({
    DEMO_DB_HOST: '127.0.0.1',
    DEMO_DB_PORT: String(port),
    DEMO_DB_USER: 'root',
    DEMO_DB_PASSWORD: password,
    DEMO_DB_NAME: db,
  });
  return { sql, env, port, password };
}

async function phpLaravel() {
  const fixture = join(root, 'bench/migrations/php-laravel');
  const original = project('php-laravel');
  const before = treeHash(original);
  const plan = foker(original, ['migrate', 'Migra este PHP a Laravel conservando MySQL']);
  check(plan.plan.scope === 'full' && plan.plan.layers.join() === 'backend', 'the plan changes the back end only');
  check(plan.request.to['database']?.id === 'mysql' && plan.request.to['database'].source === 'kept', 'MySQL is kept');
  check(
    plan.plan.issues.every((i) => i.severity !== 'blocker'),
    'the plan has no blockers',
  );
  const start = foker(original, ['migrate', '--start']);
  const work = start.migration.workspace.path;
  check(
    start.migration.workspace.kind === 'worktree' &&
      Object.keys(start.migration.workspace.items).length === plan.plan.increments.length,
    'the workspace is a worktree with one task per increment',
  );

  // The work of the agent: the old pages are replaced in the workspace.
  for (const entry of readdirSync(work))
    if (!/^(\.git|\.foker|foker)$/.test(entry)) rmSync(join(work, entry), { recursive: true });
  cpSync(join(fixture, 'migrated'), work, { recursive: true });
  run('composer', ['install', '--no-interaction', '--no-progress', '--quiet', '--no-dev'], { cwd: work });
  for (const dir of ['bootstrap/cache', 'storage/framework/sessions', 'storage/framework/views', 'storage/logs'])
    mkdirSync(join(work, dir), { recursive: true });
  const file = join(work, 'foker/migrations', plan.id, 'scenarios.yaml');
  writeFileSync(
    file,
    `schema_version: 1\nmigration: ${plan.id}\n${covers(readFileSync(join(fixture, 'scenarios.yaml'), 'utf8'), plan.inventory.components)}`,
  );

  const db = await database();
  const hash = run('php', ['-r', 'echo password_hash("demo-only", PASSWORD_BCRYPT, ["cost" => 4]);']);
  const schema = readFileSync(join(original, 'schema.sql'), 'utf8').replaceAll('@ADMIN_HASH@', hash);
  /** @param {string} name */
  const reset = (name) => {
    db.sql(`DROP DATABASE IF EXISTS ${name}; CREATE DATABASE ${name} CHARACTER SET utf8mb4;`);
    db.sql(schema, name);
  };
  reset('original');
  reset('migrated');
  const source = await serve(['-t', original], original, db.env('original'));
  const app = { APP_KEY: `base64:${randomBytes(32).toString('base64')}`, APP_ENV: 'local', LOG_CHANNEL: 'errorlog' };
  const target = await serve(['-t', 'public', 'public/router.php'], work, { ...app, ...db.env('migrated') });
  reset('migrated');

  const result = foker(work, ['migrate', '--verify', '--source-url', source, '--target-url', target], [0, 1, 6]);
  for (const s of result.scenarios)
    for (const d of s.differences)
      console.log(`      ${s.id} #${d.step} ${d.request} ${d.field}: ${d.original} -> ${d.migrated}`);
  for (const c of result.components.filter((x) => x.verdict !== 'VERIFIED'))
    console.log(
      `      ${c.verdict} ${c.component} ${plan.inventory.components.find((x) => x.id === c.component)?.kind}`,
    );
  check(
    result.overall === 'VERIFIED' && result.complete,
    `every component is verified (${result.components.length} components, ${result.scenarios.length} scenarios)`,
  );
  /** @param {string} name */
  const dump = (name) =>
    ['users', 'books', 'loans'].map((t) => db.sql(`SELECT * FROM ${t} ORDER BY id`, name)).join('--\n');
  check(
    dump('original') === dump('migrated') && dump('migrated').includes('Persona <Prueba>'),
    'both databases hold the same rows',
  );
  /** @param {string} name */
  const tables = (name) => db.sql('SHOW TABLES', name);
  check(tables('original') === tables('migrated'), 'the framework added no table');

  // The comparison has to be able to fail.
  const controller = join(work, 'app/Http/Middleware/EnsureStaff.php');
  const good = readFileSync(controller, 'utf8');
  writeFileSync(controller, good.replace("=== 'admin'", "!== 'nobody'"));
  reset('migrated');
  const broken = foker(work, ['migrate', '--verify', '--target-url', target], [0, 1, 6]);
  const failed = broken.scenarios.filter((s) => s.verdict === 'FAILED').map((s) => s.id);
  check(
    broken.overall === 'FAILED' && failed.join() === 'reader',
    'a missing permission check is found, and only there',
  );
  writeFileSync(controller, good);
  check(foker(work, ['migrate', '--status']).verification_stale, 'the result is old as soon as the code changes');

  check(treeHash(original) === before, 'the original has the same files');
  const back = foker(original, ['migrate', '--rollback']);
  check(
    back.source_changed.length === 0 && back.kept === work,
    'the rollback leaves the original as it was and keeps the work',
  );
  return {
    route: 'php to laravel',
    components: result.components.length,
    scenarios: result.scenarios.length,
    verdict: result.overall,
  };
}

async function jqueryReact() {
  const fixture = join(root, 'bench/migrations/jquery-react');
  const tools = join(base, 'check');
  cpSync(join(fixture, 'check'), tools, { recursive: true });
  run('npm', ['ci', '--no-fund', '--no-audit', '--silent'], { cwd: tools, shell: process.platform === 'win32' });
  const original = project('jquery-react');
  cpSync(join(tools, 'node_modules/jquery/dist/jquery.min.js'), join(original, 'js/jquery-3.7.1.min.js'));
  const before = treeHash(original);
  const plan = foker(original, ['migrate', 'Migra las páginas de jQuery a React manteniendo el backend PHP']);
  check(plan.plan.scope === 'partial' && plan.plan.layers.join() === 'frontend', 'only the front end changes');
  /** @param {string} kind */
  const row = (kind) =>
    plan.plan.mapping.filter((r) => plan.inventory.components.find((c) => c.id === r.component)?.kind === kind);
  check(
    row('client').every((r) => r.strategy === 'reimplementation'),
    'the browser code is the part to write again',
  );
  const start = foker(original, ['migrate', '--start']);
  const work = start.migration.workspace.path;

  cpSync(join(fixture, 'migrated'), work, { recursive: true });
  rmSync(join(work, 'js/jquery-3.7.1.min.js'), { force: true });
  /** @param {string} from */
  const bundle = (from) =>
    run(process.execPath, [join(tools, 'build.mjs'), from, join(work, 'js/tasks.js')], { cwd: tools });
  bundle(join(work, 'js/tasks.jsx'));
  const folder = join(work, 'foker/migrations', plan.id);
  /**
   * @param {string} kind
   * @param {string} [name]
   */
  const id = (kind, name) =>
    plan.inventory.components.filter((c) => c.kind === kind && (!name || c.name === name)).map((c) => c.id);
  const pages = plan.inventory.components.filter((c) => c.kind === 'page');
  /** @param {string[][]} lists */
  const all = (...lists) => JSON.stringify([...new Set(lists.flat())]);
  writeFileSync(
    join(folder, 'scenarios.yaml'),
    `schema_version: 1\nmigration: ${plan.id}\nscenarios:\n` +
      pages
        .map(
          (p, i) =>
            `  - id: visit-${i}\n    covers: ["${p.id}"]\n    steps: [{ path: "${p.name}", compare: [status, type, title, text, json, seo] }]\n`,
        )
        .join('') +
      `  - id: use-the-list\n    covers: ${all(id('client'), id('form'))}\n    snapshot: { original: foker/migrations/${plan.id}/original.json, migrated: foker/migrations/${plan.id}/migrated.json }\n` +
      `  - id: look-in-a-browser\n    covers: ${all(id('client'), id('form'))}\n    snapshot: { original: foker/migrations/${plan.id}/original-browser.json, migrated: foker/migrations/${plan.id}/migrated-browser.json }\n` +
      `  - id: keyboard-place\n    covers: ${all(id('client'))}\n    snapshot: { original: foker/migrations/${plan.id}/original-browser-focus.json, migrated: foker/migrations/${plan.id}/migrated-browser-focus.json }\n    differences: [{ step: 1, field: json, reason: "jQuery draws the list again and the keyboard loses its place; React keeps it" }]\n`,
  );
  const source = await serve(['-t', original], original);
  const target = await serve(['-t', work], work);
  /**
   * @param {string} url
   * @param {string} name
   */
  const interact = (url, name) => {
    run(process.execPath, [join(tools, 'interact.mjs'), url, join(folder, `${name}.json`)], { cwd: tools });
    if (process.env['FOKER_DEMO_BROWSER'])
      run(process.execPath, [join(tools, 'browser.mjs'), url, join(folder, `${name}-browser.json`)], { cwd: tools });
  };
  interact(source, 'original');
  interact(target, 'migrated');
  const recorded = JSON.parse(readFileSync(join(folder, 'original.json'), 'utf8'));
  check(recorded.failures.length === 0 && recorded.seen.added.tasks.length === 4, 'the original answers to the visit');
  const result = foker(work, ['migrate', '--verify', '--source-url', source, '--target-url', target], [0, 1, 6]);
  for (const s of result.scenarios)
    for (const d of s.differences)
      console.log(`      ${s.id} #${d.step} ${d.request} ${d.field}: ${d.original} -> ${d.migrated}`);
  for (const c of result.components.filter((x) => x.verdict !== 'VERIFIED'))
    console.log(
      `      ${c.verdict} ${c.component} ${plan.inventory.components.find((x) => x.id === c.component)?.name}`,
    );
  if (process.env['FOKER_DEMO_BROWSER']) {
    const looked = JSON.parse(readFileSync(join(folder, 'original-browser.json'), 'utf8'));
    check(looked.failures.length === 0 && Object.keys(looked.seen).length === 6, 'a real browser visits the original');
    /** @param {string} name */
    const verdict = (name) => result.scenarios.find((/** @type {{id: string}} */ x) => x.id === name)?.verdict;
    check(verdict('use-the-list') === 'VERIFIED', 'the new front end behaves the same');
    check(verdict('look-in-a-browser') === 'VERIFIED', 'it looks the same: 36 equal pictures');
    // A real difference that only a browser shows. It is better, and even so it is a person who accepts it.
    check(
      verdict('keyboard-place') === 'REQUIRES_HUMAN_REVIEW' && result.overall === 'REQUIRES_HUMAN_REVIEW',
      'the keyboard keeps its place now, and that waits for a person',
    );
  } else {
    // Without a browser nobody looked at it, and the result has to say so.
    console.log('      TOOLCHAIN_MISSING: FOKER_DEMO_BROWSER names no browser; its aspect is not checked');
    check(
      result.scenarios.find((/** @type {{id: string}} */ x) => x.id === 'use-the-list')?.verdict === 'VERIFIED',
      'the new front end behaves the same',
    );
    check(result.overall !== 'VERIFIED', 'an aspect that nobody looked at is not verified');
  }

  const source2 = join(work, 'js/tasks.jsx');
  const good = readFileSync(source2, 'utf8');
  writeFileSync(source2, good.replace("filter === 'all' ||", 'true ||'));
  bundle(source2);
  interact(target, 'migrated');
  const broken = foker(work, ['migrate', '--verify', '--target-url', target], [0, 1, 6]);
  check(broken.overall === 'FAILED', 'a lost detail of the behaviour is found');
  check(treeHash(original) === before, 'the original has the same files');
  return {
    route: 'jquery to react',
    components: result.components.length,
    scenarios: result.scenarios.length,
    verdict: result.overall,
  };
}

/** The common path of a migration without a database: plan, workspace, comparison, planted defect, rollback. */
/**
 * @param {{ name: string, request: string, expect: string, route: string,
 *   install: (running: string, work: string) => void | Promise<void>, startOriginal: (cwd: string) => Promise<string>,
 *   startMigrated: (cwd: string) => Promise<string>, defect: { file: string, from: string, to: string } }} demo
 */
async function simple({ name, request, expect, route, install, startOriginal, startMigrated, defect }) {
  const fixture = join(root, 'bench/migrations', name);
  const original = project(name);
  const before = treeHash(original);
  const plan = foker(original, ['migrate', request]);
  check(plan.plan.layers.join() === expect, `the plan changes only: ${expect}`);
  const work = foker(original, ['migrate', '--start']).migration.workspace.path;
  for (const entry of readdirSync(work))
    if (!/^(\.git|\.foker|foker)$/.test(entry)) rmSync(join(work, entry), { recursive: true });
  cpSync(join(fixture, 'migrated'), work, { recursive: true });
  const every = JSON.stringify(plan.inventory.components.map((c) => c.id));
  writeFileSync(
    join(work, 'foker/migrations', plan.id, 'scenarios.yaml'),
    `schema_version: 1\nmigration: ${plan.id}\n${readFileSync(join(fixture, 'scenarios.yaml'), 'utf8').replaceAll('covers: ALL', `covers: ${every}`)}`,
  );
  // Dependencies stay out of the original, which must not change.
  const running = join(base, `${name}-running`);
  cpSync(original, running, { recursive: true });
  await install(running, work);
  const source = await startOriginal(running);
  const target = await startMigrated(work);
  /** @param {string} [url] */
  const verify = (url) =>
    foker(
      work,
      ['migrate', '--verify', ...(url ? ['--source-url', source] : []), '--target-url', url ?? again],
      [0, 1, 6],
    );
  let again = target;
  const result = verify(target);
  for (const s of result.scenarios)
    for (const d of s.differences)
      console.log(`      ${s.id} #${d.step} ${d.request} ${d.field}: ${d.original} -> ${d.migrated}`);
  check(result.overall === 'VERIFIED' && result.complete, `every component is verified (${result.components.length})`);
  const file = join(work, defect.file);
  const good = readFileSync(file, 'utf8');
  const bad = good.replace(defect.from, defect.to);
  check(bad !== good, 'a defect is written on purpose');
  writeFileSync(file, bad);
  again = await startMigrated(work);
  check(verify().overall === 'FAILED', 'the defect is found');
  check(treeHash(original) === before, 'the original has the same files');
  check(
    foker(original, ['migrate', '--rollback']).source_changed.length === 0,
    'the rollback leaves the original as it was',
  );
  return {
    route,
    components: result.components.length,
    scenarios: result.scenarios.length,
    verdict: result.overall,
  };
}

const expressFastapi = () =>
  simple({
    name: 'express-fastapi',
    request: 'Migrate this Express API to FastAPI',
    expect: 'backend,language',
    route: 'express to fastapi',
    install(running, work) {
      run('npm', ['install', '--ignore-scripts', '--no-fund', '--no-audit', '--silent'], { cwd: running });
      run('python3', ['-m', 'venv', join(base, 'venv')]);
      run(join(base, 'venv/bin/pip'), [
        'install',
        '--quiet',
        '--disable-pip-version-check',
        '-r',
        join(work, 'requirements.txt'),
      ]);
    },
    startOriginal: (cwd) =>
      launch(
        process.execPath,
        () => ['server.js'],
        cwd,
        (port) => ({ PORT: String(port) }),
        '/notes',
      ),
    startMigrated: (cwd) =>
      launch(
        join(base, 'venv/bin/uvicorn'),
        (port) => ['main:app', '--port', String(port)],
        cwd,
        () => ({ PYTHONDONTWRITEBYTECODE: '1' }),
        '/notes',
      ),
    defect: { file: 'main.py', from: 'if request.headers.get("x-api-key") != "demo-only":', to: 'if False:' },
  });

/** Each version runs in its own container, without a way out to other networks than this computer. */
/**
 * @param {string} tag
 * @param {string} cwd
 */
async function phpContainer(tag, cwd) {
  const port = await freePort();
  const name = `foker-demo-php-${process.pid}-${port}`;
  run('docker', [
    'run',
    '--rm',
    '-d',
    '--name',
    name,
    '-p',
    `127.0.0.1:${port}:8080`,
    '-v',
    `${cwd}:/app:ro`,
    '-w',
    '/app',
    `php:${tag}`,
    'php',
    '-d',
    'display_errors=0',
    '-d',
    'date.timezone=UTC',
    '-S',
    '0.0.0.0:8080',
  ]);
  closers.push(() => spawnSync('docker', ['stop', '-t', '1', name], { stdio: 'ignore' }));
  return ready(`http://127.0.0.1:${port}`);
}
const phpUpgrade = () =>
  simple({
    name: 'php-upgrade',
    request: 'Actualiza de PHP 5.6 a PHP 8.4',
    expect: 'language',
    route: 'php 5 to php 8',
    install() {},
    startOriginal: (cwd) => phpContainer('5.6-cli', cwd),
    startMigrated: (cwd) => phpContainer('8.4-cli', cwd),
    defect: { file: 'functions.php', from: "$a['price'] <=> $b['price']", to: "$b['price'] <=> $a['price']" },
  });

async function mysqlPostgresql() {
  const old = await database();
  const port = await freePort();
  const name = `foker-demo-pg-${process.pid}`;
  const target = `postgresql://postgres:${old.password}@127.0.0.1:${port}/postgres`;
  run('docker', [
    'run',
    '--rm',
    '-d',
    '--name',
    name,
    '-e',
    `POSTGRES_PASSWORD=${old.password}`,
    '-p',
    `127.0.0.1:${port}:5432`,
    '--tmpfs',
    '/var/lib/postgresql',
    'postgres:17-alpine',
  ]);
  closers.push(() => spawnSync('docker', ['stop', '-t', '1', name], { stdio: 'ignore' }));
  const bin = (/** @type {string} */ venv, /** @type {string} */ tool) => join(base, venv, 'bin', tool);
  const psql = (/** @type {string} */ input) =>
    run('docker', ['exec', '-i', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-q', '-v', 'ON_ERROR_STOP=1'], {
      input,
    });
  const env = {
    DEMO_DB_PORT: String(old.port),
    SOURCE_PORT: String(old.port),
    DEMO_DB_PASSWORD: old.password,
    TARGET: target,
    PYTHONDONTWRITEBYTECODE: '1',
  };
  /** @type {string} */
  let schema = '';
  const load = (/** @type {string} */ work) => {
    old.sql(`DROP DATABASE IF EXISTS club; CREATE DATABASE club CHARACTER SET utf8mb4;`);
    old.sql(schema, 'club');
    psql(`DROP TABLE IF EXISTS payments, members;\n${readFileSync(join(work, 'schema.sql'), 'utf8')}`);
    console.log(
      run(bin('new', 'python'), ['copy_data.py'], { cwd: work, env: { ...process.env, ...env } })
        .trim()
        .replace(/^/gm, '      '),
    );
  };
  let started = 0;
  return simple({
    name: 'mysql-postgresql',
    request: 'Change MySQL to PostgreSQL',
    expect: 'database',
    route: 'mysql to postgresql',
    async install(running, work) {
      schema = readFileSync(join(running, 'schema.sql'), 'utf8');
      for (const venv of ['old', 'new']) run('python3', ['-m', 'venv', join(base, venv)]);
      run(bin('old', 'pip'), [
        'install',
        '--quiet',
        '--disable-pip-version-check',
        '-r',
        join(running, 'requirements.txt'),
      ]);
      // The copy reads the original, so it needs both drivers.
      run(bin('new', 'pip'), [
        'install',
        '--quiet',
        '--disable-pip-version-check',
        '-r',
        join(work, 'requirements.txt'),
        'pymysql==1.1.2',
        'cryptography==51.0.1',
      ]);
      for (let i = 0; ; i++) {
        try {
          psql('SELECT 1');
          break;
        } catch (error) {
          if (i > 60) throw error;
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      load(work);
    },
    startOriginal: (cwd) =>
      launch(
        bin('old', 'flask'),
        (p) => ['run', '--port', String(p)],
        cwd,
        () => env,
        '/members',
      ),
    startMigrated(cwd) {
      // The second start is the one of the planted defect: it begins with the same rows.
      if (started++) load(cwd);
      return launch(
        bin('new', 'flask'),
        (p) => ['run', '--port', String(p)],
        cwd,
        () => env,
        '/members',
      );
    },
    // The usual mistake of this change: the email stops being unique without regard to case.
    defect: { file: 'schema.sql', from: 'email CITEXT', to: 'email VARCHAR(120)' },
  });
}

const demos = {
  'php-laravel': phpLaravel,
  'jquery-react': jqueryReact,
  'express-fastapi': expressFastapi,
  'php-upgrade': phpUpgrade,
  'mysql-postgresql': mysqlPostgresql,
};
try {
  const report = [];
  for (const [name, demo] of Object.entries(demos)) {
    if (wanted.length && !wanted.includes(name)) continue;
    console.log(name);
    const started = Date.now();
    report.push({ ...(await demo()), seconds: Math.round((Date.now() - started) / 1000) });
  }
  if (!report.length) throw new Error(`unknown demo; available: ${Object.keys(demos).join(', ')}`);
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  for (const close of closers.reverse()) close();
  if (args.includes('--keep')) console.log(`kept: ${base}`);
  else rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
