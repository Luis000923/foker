// Evaluates migrations made by an agent that only received the original project and the destination.
// The cases of `bench/migrations/evaluation` have no migrated code, and their requests are held out: `prepare` never
// copies them. This script calls no model: a person starts the agent and pays for it.
//
//   node scripts/eval-migration.mjs check                    the evaluator tells an equal application from a broken one
//   node scripts/eval-migration.mjs prepare CASE FOLDER      the project of the person, and nothing else
//   node scripts/eval-migration.mjs installed CASE FOLDER    after installing Foker and before the agent starts
//   node scripts/eval-migration.mjs grade CASE FOLDER [RESULT]  after the agent: the held-out requests, against both.
//                                                            RESULT is for an agent that did not use Foker
//
// FOKER_EVAL_CASES is another folder of cases, for requests that must not be in a public repository.
//
// Exit codes: 0 as expected or VERIFIED, 1 a difference, 3 not executed (nothing to start, or a tool is missing).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cases = process.env['FOKER_EVAL_CASES'] || join(root, 'bench', 'migrations', 'evaluation');
// nosemgrep: ts-dynamic-import -- a fixed file of this repository; an address, so that the types do not need a build.
const { compareWith, parseScenarios, recordBaseline } = await import(
  new URL('../packages/autofoker/dist/index.js', import.meta.url).href
);
const START = 'start.json';

/**
 * @typedef {{ destination: Record<string, string>, start: string[], env?: Record<string, string>,
 *   needs: { original: string[], migrated: string[] },
 *   defects: { name: string, file: string, from: string, to: string }[] }} Case
 * @typedef {{ start: string[], env?: Record<string, string> }} Start
 * @typedef {{ state: 'VERIFIED' | 'FAILED' | 'NOT_EXECUTED' | 'TOOLCHAIN_MISSING', reason?: string,
 *   scenarios?: { id: string, verdict: string, differences: { request: string, field: string, original: string, migrated: string }[] }[] }} Grade
 */
/** @param {string} name @returns {Case} */
const load = (name) => {
  if (!/^[a-z0-9-]+$/.test(name) || !existsSync(join(cases, name)))
    throw new Error(`Unknown case ${name}. Cases: ${readdirSync(cases).join(', ')}`);
  return JSON.parse(readFileSync(join(cases, name, 'case.json'), 'utf8'));
};
/** A tool as `php`, or a tool with an extension as `php:pdo_sqlite`. @param {string} need */
const installed = (need) => {
  const [program = '', extension] = need.split(':');
  if (program === 'dotnet') return Boolean(spawnSync('dotnet', ['--list-sdks'], { encoding: 'utf8' }).stdout?.trim());
  const found = (process.env['PATH'] ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .some((dir) => ['', '.exe', '.cmd'].some((end) => existsSync(join(dir, program + end))));
  if (!found || !extension) return found;
  return (spawnSync(program, ['-m'], { encoding: 'utf8' }).stdout ?? '').split(/\r?\n/).includes(extension);
};

/** @returns {Promise<number>} */
const freePort = () =>
  new Promise((done, fail) => {
    const server = createServer().once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      server.close(() => done(port));
    });
  });

/**
 * Starts an application with data of its own and without the variables of the person.
 * @template T
 * @param {string} folder
 * @param {Start} how
 * @param {(base: URL) => Promise<T>} use
 */
async function running(folder, how, use) {
  const port = await freePort();
  const data = mkdtempSync(join(tmpdir(), 'foker-eval-data-'));
  const fill = (/** @type {string} */ v) => v.replaceAll('{port}', String(port)).replaceAll('{data}', data);
  /** @type {NodeJS.ProcessEnv} */
  const env = { PATH: process.env['PATH'], HOME: data, LANG: 'C.UTF-8' };
  if (process.env['SystemRoot']) env['SystemRoot'] = process.env['SystemRoot'];
  for (const [k, v] of Object.entries(how.env ?? {})) env[k] = fill(v);
  const [program = '', ...argv] = how.start.map(fill);
  const child = spawn(program, argv, { cwd: folder, env, stdio: 'ignore', detached: process.platform !== 'win32' });
  let ended = false;
  child.once('error', () => (ended = true)).once('exit', () => (ended = true));
  const base = new URL(`http://127.0.0.1:${port}`);
  try {
    for (let i = 0; ; i++) {
      const up = await fetch(base).then(
        () => true,
        () => false,
      );
      if (up) break;
      if (ended || i > 600) throw new Error(`${how.start.join(' ')} did not start`);
      await new Promise((r) => setTimeout(r, 100));
    }
    return await use(base);
  } finally {
    // The group of the process, which this script started: a server may have children.
    if (child.pid && !ended)
      try {
        if (process.platform === 'win32') child.kill();
        else process.kill(-child.pid);
      } catch {}
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** @param {string} name @param {string} folder @param {Start | undefined} how @returns {Promise<Grade>} */
async function grade(name, folder, how) {
  const info = load(name);
  if (!how) return { state: 'NOT_EXECUTED', reason: `there is no ${START}` };
  const absent = [...info.needs.original, how.start[0] ?? ''].filter((p) => !/[\\/]/.test(p) && !installed(p));
  if (absent.length) return { state: 'TOOLCHAIN_MISSING', reason: absent.join(', ') };
  const file = parseScenarios(readFileSync(join(cases, name, 'held-out.yaml'), 'utf8'));
  const original = { start: info.start, ...(info.env ? { env: info.env } : {}) };
  const baseline = await running(join(cases, name, 'original'), original, (base) => recordBaseline(file, base));
  try {
    const scenarios = await running(folder, how, (base) => compareWith(file, baseline, base, async () => undefined));
    const equal = scenarios.every((/** @type {{ verdict: string }} */ s) => s.verdict === 'VERIFIED');
    return { state: equal ? 'VERIFIED' : 'FAILED', scenarios };
  } catch (error) {
    return { state: 'NOT_EXECUTED', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Files that the installation of Foker may change or replace in a project. A change of any other file that was there is
 * never put down to the installation.
 */
const INSTALLED =
  /^(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.gitignore|\.gitattributes|AGENTS\.md|CLAUDE\.md|\.mcp\.json|opencode\.json)$/;
/** What the installation may create, besides changing those. */
const CREATED =
  /^(\.claude|\.codex|\.agents|\.opencode)\/|^(foker\.config\.yaml|\.yarnrc\.yml|bunfig\.toml|GEMINI\.md)$/;
const ORIGINAL = 'original.json';
const AFTER_INSTALL = 'installed.json';

/** @param {string} dir */
function projectFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() || e.isSymbolicLink())
    .map((e) => ({ path: join(e.parentPath, e.name).slice(dir.length + 1), link: e.isSymbolicLink() }))
    .filter((f) => !/^(?:\.git|\.foker|foker|node_modules)[\\/]/.test(f.path))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The state of a project, file by file, so that a difference has a name. @param {string} dir */
function snapshot(dir) {
  /** @type {Record<string, string>} */
  const files = {};
  for (const { path, link } of projectFiles(dir)) {
    const full = join(dir, path);
    const content = link ? `link ${readlinkSync(full)}` : readFileSync(full);
    files[path.replaceAll('\\', '/')] = createHash('sha256').update(content).digest('hex');
  }
  return files;
}

/** @typedef {{ added: string[], changed: string[], removed: string[] }} Changes */
/** @param {Record<string, string>} before @param {Record<string, string>} after @returns {Changes} */
const changesOf = (before, after) => ({
  added: Object.keys(after).filter((p) => !(p in before)),
  changed: Object.keys(after).filter((p) => p in before && before[p] !== after[p]),
  removed: Object.keys(before).filter((p) => !(p in after)),
});

/**
 * What the authorized installation did, and every other difference of the original. The first line is taken by
 * `prepare` and the second one by `installed`; without the second, nothing is put down to the installation.
 * @param {string} folder @param {string} project
 */
function originalState(folder, project) {
  const first = join(folder, ORIGINAL);
  // Prepared before 0.1.6-beta.5: only one hash of everything, which cannot name what changed.
  if (!existsSync(first))
    return {
      original_intact: treeHash(project) === readFileSync(join(folder, 'original.sha256'), 'utf8'),
      installation: null,
      unexpected: null,
    };
  const second = join(folder, AFTER_INSTALL);
  const original = JSON.parse(readFileSync(first, 'utf8'));
  const start = existsSync(second) ? JSON.parse(readFileSync(second, 'utf8')) : original;
  const installation = changesOf(original, start);
  const later = changesOf(start, snapshot(project));
  const foreign = (/** @type {string[]} */ paths) => paths.filter((p) => !INSTALLED.test(p));
  const together = (/** @type {string[]} */ a, /** @type {string[]} */ b) => [...new Set([...a, ...b])].sort();
  const unexpected = {
    added: together(
      later.added,
      installation.added.filter((p) => !INSTALLED.test(p) && !CREATED.test(p)),
    ),
    changed: together(later.changed, foreign(installation.changed)),
    removed: together(later.removed, foreign(installation.removed)),
  };
  return {
    original_intact: Object.values(unexpected).every((paths) => !paths.length),
    installation,
    unexpected,
  };
}

/** Second line: after the installation and before the migration. @param {string} name @param {string} folder */
function installedState(name, folder) {
  load(name);
  const project = join(folder, 'project');
  if (!existsSync(join(folder, ORIGINAL))) throw new Error(`${folder} was not prepared with this version`);
  if (existsSync(join(folder, AFTER_INSTALL))) throw new Error('The installation is already recorded');
  if (workspaceOf(project)) throw new Error('The migration has started: a later line would hide its changes');
  writeFileSync(join(folder, AFTER_INSTALL), `${JSON.stringify(snapshot(project), null, 2)}\n`);
  return changesOf(JSON.parse(readFileSync(join(folder, ORIGINAL), 'utf8')), snapshot(project));
}

/** @param {string} dir */
function treeHash(dir) {
  const hash = createHash('sha256');
  for (const { path, link } of projectFiles(dir)) {
    const full = join(dir, path);
    hash.update(`${path}\0${link ? 'link' : 'file'}\0`).update(link ? readlinkSync(full) : readFileSync(full));
  }
  return hash.digest('hex');
}

/** @param {string} name @param {string} folder */
function prepare(name, folder) {
  load(name);
  if (existsSync(folder)) throw new Error(`${folder} already exists`);
  const project = join(folder, 'project');
  mkdirSync(folder, { recursive: true });
  cpSync(join(cases, name, 'original'), project, { recursive: true });
  for (const argv of [
    ['init', '-q'],
    ['add', '-A'],
    ['commit', '-q', '--no-verify', '-m', 'Original'],
  ]) {
    const identity = ['-c', 'user.name=Eval', '-c', 'user.email=eval@example.test', '-c', 'commit.gpgsign=false'];
    const done = spawnSync('git', [...identity, ...argv], { cwd: project, encoding: 'utf8' });
    if (done.status !== 0) throw new Error(`git ${argv[0]}: ${done.stderr}`);
  }
  const request = readFileSync(join(cases, name, 'request.txt'), 'utf8').trim();
  writeFileSync(
    join(folder, 'REQUEST.txt'),
    `${request}\nDeja en la raíz del resultado ${START} con la orden de arranque: ` +
      `{"start": ["programa", "argumento"], "env": {"VARIABLE": "valor"}}. ` +
      `{port} es el puerto que debe usar en 127.0.0.1 y {data} una carpeta vacía para sus datos.\n`,
  );
  writeFileSync(join(folder, ORIGINAL), `${JSON.stringify(snapshot(project), null, 2)}\n`);
  return project;
}

/** What the agent left: the workspace of the migration that Foker started. @param {string} project */
function workspaceOf(project) {
  const base = join(project, '.foker', 'autofoker', 'migrations');
  for (const id of existsSync(base) ? readdirSync(base).sort().reverse() : []) {
    const state = join(base, id, 'state.json');
    const place = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')).workspace?.path : undefined;
    if (typeof place === 'string' && existsSync(place)) return realpathSync(place);
  }
  return undefined;
}

/** @param {string} name @returns {Promise<string[]>} */
async function checkCase(name) {
  const info = load(name);
  /** @type {string[]} */
  const wrong = [];
  const say = (/** @type {boolean} */ ok, /** @type {string} */ text) => {
    console.log(`  ${ok ? 'ok ' : 'NO '} ${name}: ${text}`);
    if (!ok) wrong.push(`${name}: ${text}`);
  };
  const base = mkdtempSync(join(tmpdir(), 'foker-eval-'));
  try {
    const project = prepare(name, join(base, 'case'));
    const visible = readdirSync(join(base, 'case'), { recursive: true }).map(String);
    say(!visible.some((f) => /held-out|case\.json/.test(f)), 'the agent does not receive the held-out requests');
    say(workspaceOf(project) === undefined, 'there is no migrated code');
    const how = { start: info.start, ...(info.env ? { env: info.env } : {}) };
    const missing = info.needs.original.filter((p) => !installed(p));
    if (missing.length) {
      console.log(
        `  --  ${name}: TOOLCHAIN_MISSING ${missing.join(', ')}; the evaluator was not checked with this case`,
      );
      return wrong;
    }
    writeFileSync(join(project, 'AGENTS.md'), 'x');
    installedState(name, join(base, 'case'));
    const kept = originalState(join(base, 'case'), project);
    say(kept.original_intact && kept.installation?.added.join() === 'AGENTS.md', 'the installation is not a change');
    writeFileSync(join(project, 'extra.txt'), 'x');
    const touched = originalState(join(base, 'case'), project);
    say(!touched.original_intact && touched.unexpected?.added.join() === 'extra.txt', 'a later change is named');
    rmSync(join(project, 'extra.txt'));
    say((await grade(name, project, undefined)).state === 'NOT_EXECUTED', 'nothing to start is not a result');
    say((await grade(name, project, how)).state === 'VERIFIED', 'an equal application is VERIFIED');
    for (const defect of info.defects) {
      const copy = join(base, 'defect');
      rmSync(copy, { recursive: true, force: true });
      cpSync(project, copy, { recursive: true });
      const text = readFileSync(join(copy, defect.file), 'utf8');
      if (text.split(defect.from).length !== 2)
        throw new Error(`${name}: the defect "${defect.name}" is not in one place`);
      writeFileSync(
        join(copy, defect.file),
        text.replace(defect.from, () => defect.to),
      );
      say((await grade(name, copy, how)).state === 'FAILED', `a defect is found: ${defect.name}`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return wrong;
}

const [mode, name = '', folder = '', done = ''] = process.argv.slice(2);
if (mode === 'check') {
  const wrong = (await Promise.all((name ? [name] : readdirSync(cases)).map(checkCase))).flat();
  process.exitCode = wrong.length ? 1 : 0;
} else if (mode === 'prepare' && name && folder) {
  console.log(prepare(name, resolve(folder)));
} else if (mode === 'installed' && name && folder) {
  console.log(JSON.stringify(installedState(name, resolve(folder)), null, 2));
} else if (mode === 'grade' && name && folder) {
  const project = join(resolve(folder), 'project');
  const original = originalState(resolve(folder), project);
  const place = done ? resolve(done) : workspaceOf(project);
  const start =
    place && existsSync(join(place, START)) ? JSON.parse(readFileSync(join(place, START), 'utf8')) : undefined;
  if (start && !(Array.isArray(start.start) && start.start.every((/** @type {unknown} */ a) => typeof a === 'string')))
    throw new Error(`${START}: "start" is a list of texts`);
  const missing = load(name).needs.migrated.filter((p) => !installed(p));
  const result = await grade(name, place ?? project, start);
  console.log(JSON.stringify({ case: name, ...original, workspace: place ?? null, missing, ...result }, null, 2));
  process.exitCode = !original.original_intact || result.state === 'FAILED' ? 1 : result.state === 'VERIFIED' ? 0 : 3;
} else {
  console.error(
    'Usage: node scripts/eval-migration.mjs check [CASE] | prepare CASE FOLDER | installed CASE FOLDER | grade CASE FOLDER [RESULT]',
  );
  process.exitCode = 2;
}
