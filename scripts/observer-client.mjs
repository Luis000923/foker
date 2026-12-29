#!/usr/bin/env node
// The experimental observer (ADR-081) with the real Claude Code and a false model service. No account and no paid model.
//   node scripts/observer-client.mjs prepare DIR          a project with this checkout installed from its packages
//   node scripts/observer-client.mjs run DIR CLIENT       the scenarios; CLIENT is its executable, or the folder where npm installed it
//   node scripts/observer-client.mjs sandbox DIR CLIENT   the same, inside the sandbox of this repository (Linux)
// `run` refuses to start outside the sandbox or a hosted runner, which is thrown away and has no account.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { assertInsideSandbox, runInSandbox } from './lib/isolation.mjs';

const repo = resolve(import.meta.dirname, '..');
const [mode, dirArgument, clientArgument] = process.argv.slice(2);
if (!mode || !dirArgument) throw new Error('usage: observer-client.mjs prepare|run|sandbox DIR [CLIENT]');
const dir = resolve(dirArgument);
/** @param {string} cwd @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
const git = (cwd, args, env = process.env) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    env,
    stdio: 'pipe',
  });

async function prepare() {
  const { packLocal } = await import('./pack-local.mjs');
  const packages = join(dir, 'packages');
  const project = join(dir, 'project');
  packLocal(packages);
  mkdirSync(join(project, 'src'), { recursive: true });
  const local = JSON.parse(readFileSync(join(packages, 'install-local.json'), 'utf8'));
  const cli = readdirSync(packages).find((f) => f.startsWith('foker-cli-0') && f.endsWith('.tgz'));
  const at = `file:${join(packages, /** @type {string} */ (cli))}`;
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({
      name: 'trial',
      private: true,
      devDependencies: { '@foker/cli': at },
      overrides: { ...local.overrides, '@foker/cli': at },
    }),
  );
  writeFileSync(join(project, '.gitignore'), 'node_modules/\n.foker/\n');
  writeFileSync(join(project, 'src/a.js'), 'export const a = 1;\n');
  // It fails while src/bad.js is there.
  writeFileSync(
    join(project, 'check.cjs'),
    "if (require('fs').existsSync('src/bad.js')) { console.log('BROKEN'); process.exit(1); }\n",
  );
  writeFileSync(
    join(project, 'foker.config.yaml'),
    'version: 1\nexperimental: { observer: true }\nintegrations: { targets: [claude-code] }\nvalidation: { profiles: { default: { checks: [t] } }, checks: { t: { run: [node, check.cjs] } } }\n',
  );
  execFileSync('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: project,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  execFileSync(process.execPath, [join(project, 'node_modules/@foker/cli/dist/bin.js'), 'sync'], {
    cwd: project,
    stdio: 'inherit',
  });
}

/** What the false model asks for in each scenario, one entry for each answer. `null` ends the turn. */
/** @param {string} root @returns {Record<string, ({ name: string, input: object } | null)[]>} */
const scripts = (root) => {
  const write = (/** @type {string} */ path) => ({
    name: 'Write',
    input: { file_path: join(root, path), content: 'export const x = 1;\n' },
  });
  const bash = (/** @type {string} */ command) => ({ name: 'Bash', input: { command } });
  return {
    normal: [write('src/new.js'), bash('echo "// more" >> src/a.js'), null],
    fails: [write('src/bad.js'), null, bash('rm src/bad.js && echo 1 > src/good.js'), null],
    cut: [write('src/cut.js'), bash('sleep 30'), null],
    after: [write('src/after.js'), null],
    one: [write('src/one.js'), bash('sleep 3'), null],
    two: [write('src/two.js'), bash('sleep 3'), null],
  };
};

async function run() {
  if (!(process.env['GITHUB_ACTIONS'] === 'true' && process.env['RUNNER_ENVIRONMENT'] === 'github-hosted'))
    assertInsideSandbox();
  if (!clientArgument) throw new Error('CLIENT is missing');
  let program = clientArgument;
  // A folder where npm installed it: its package says which file starts.
  const installed = join(program, 'node_modules/@anthropic-ai/claude-code');
  if (existsSync(installed)) {
    const { bin } = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
    program = join(installed, typeof bin === 'string' ? bin : bin.claude);
  }
  const client = /\.[cm]?js$/.test(program) ? [process.execPath, program] : [program];
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'observer-client-')));
  const home = join(work, 'home');
  mkdirSync(home);
  /** @type {string[]} */
  const problems = [];
  const expect = (/** @type {boolean} */ good, /** @type {string} */ what, /** @type {unknown} */ got) => {
    console.log(`  ${good ? 'ok  ' : 'FAIL'} ${what}${good ? '' : `: ${JSON.stringify(got)?.slice(0, 1500)}`}`);
    if (!good) problems.push(what);
  };
  /** @type {Map<string, any[]>} */
  const requests = new Map();
  let root = '';
  const server = createServer((question, answer) => {
    let body = '';
    question.on('data', (d) => {
      body += d;
    });
    question.on('end', () => {
      if (!question.url?.includes('/v1/messages') || question.url.includes('count_tokens')) {
        answer.writeHead(200, { 'content-type': 'application/json' });
        return answer.end('{"input_tokens":1}');
      }
      const message = JSON.parse(body);
      const name = /SCENARIO-(\w+)/.exec(JSON.stringify(message.messages))?.[1] ?? '';
      const main = (message.tools?.length ?? 0) > 3 && name in scripts(root);
      const step = message.messages.filter((/** @type {any} */ m) => m.role === 'assistant').length;
      if (main) requests.set(name, [...(requests.get(name) ?? []), message]);
      const use = main ? scripts(root)[name]?.[step] : null;
      const block = use
        ? { type: 'tool_use', id: `toolu_${name}_${step}`, name: use.name, input: {} }
        : { type: 'text', text: '' };
      const delta = use
        ? { type: 'input_json_delta', partial_json: JSON.stringify(use.input) }
        : { type: 'text_delta', text: 'done' };
      const usage = { input_tokens: 1, output_tokens: 1 };
      const start = {
        id: `msg_${name}_${step}`,
        type: 'message',
        role: 'assistant',
        model: message.model,
        content: [],
        stop_reason: null,
        usage,
      };
      const events = [
        { type: 'message_start', message: start },
        { type: 'content_block_start', index: 0, content_block: block },
        { type: 'content_block_delta', index: 0, delta },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: use ? 'tool_use' : 'end_turn' }, usage },
        { type: 'message_stop' },
      ];
      answer.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of events) answer.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      return answer.end();
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'a'),
    LOCALAPPDATA: join(home, 'l'),
    XDG_CONFIG_HOME: join(home, 'c'),
    XDG_DATA_HOME: join(home, 'd'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
    ANTHROPIC_API_KEY: 'false-key',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  delete env['CLAUDECODE'];
  const fresh = (/** @type {string} */ name) => {
    root = join(work, name);
    cpSync(join(dir, 'project'), root, { recursive: true, verbatimSymlinks: true });
    git(root, ['init', '-q'], env);
    git(root, ['add', '-A'], env);
    git(root, ['commit', '-qm', 'base'], env);
    execFileSync(process.execPath, [join(root, 'node_modules/@foker/cli/dist/bin.js'), 'trust', '--yes', '--ci'], {
      cwd: root,
      env: { ...env, CI: 'true' },
      stdio: 'pipe',
    });
  };
  const start = (/** @type {string} */ name) => {
    const args = [
      '-p',
      `SCENARIO-${name}`,
      '--setting-sources',
      'project',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Bash',
      'Write',
    ];
    const child = spawn(/** @type {string} */ (client[0]), [...client.slice(1), ...args], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    return {
      child,
      done: new Promise((r) =>
        child.on('close', () => {
          clearTimeout(timer);
          r(out);
        }),
      ),
    };
  };
  const lines = (/** @type {string} */ path) =>
    existsSync(join(root, path))
      ? readFileSync(join(root, path), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const ledger = () => lines('.foker/observe/ledger.jsonl');
  const origins = (/** @type {any} */ c) =>
    Object.fromEntries(Object.entries(c?.files ?? {}).map(([p, f]) => [p, /** @type {any} */ (f).origin]));
  const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => JSON.stringify(a) === JSON.stringify(b);
  const clean = () =>
    expect(lines('.foker/observe/errors.jsonl').length === 0, 'no hook failed', lines('.foker/observe/errors.jsonl'));

  console.log('normal: an edit and a command');
  fresh('normal');
  let out = String(await start('normal').done);
  console.log(`  client ${/"claude_code_version":"([^"]+)"/.exec(out)?.[1]} on ${process.platform} ${process.arch}`);
  expect(ledger()[0]?.verified === true && ledger().length === 1, 'closed once, verified', [ledger(), out.slice(-600)]);
  expect(
    same(origins(ledger()[0]), { 'src/a.js': 'uncertain', 'src/new.js': 'agent' }),
    'origins',
    origins(ledger()[0]),
  );
  expect(requests.get('normal')?.length === 3, 'no call to the model was added', requests.get('normal')?.length);
  // After the first answer: before it there are the client's own texts, which say `hook` in other senses.
  const sent = requests.get('normal')?.at(-1)?.messages ?? [];
  const later = JSON.stringify(sent.slice(sent.findIndex((/** @type {any} */ m) => m.role === 'assistant')));
  expect(
    !/hook|observer|tsk_|foker/i.test(later.replaceAll('observer-client-', '')),
    'no text was added to the conversation',
    later,
  );
  expect(
    !JSON.stringify(requests.get('normal')?.[0]?.tools ?? '').includes('foker_'),
    'no tool of Foker is offered',
    '',
  );
  clean();

  console.log('fails: the check fails, and the correction closes the same task');
  fresh('fails');
  out = String(await start('fails').done);
  expect(ledger().length === 1 && ledger()[0]?.verified === true, 'closed once, verified', [ledger(), out.slice(-600)]);
  expect(
    JSON.stringify(requests.get('fails')?.at(-1)?.messages ?? '').includes('BROKEN'),
    'the model saw the failure',
    requests.get('fails')?.length,
  );
  clean();

  console.log('cut: the client is killed, and another session goes on');
  fresh('cut');
  const cut = start('cut');
  const limit = performance.now() + 60_000;
  while ((requests.get('cut')?.length ?? 0) < 2 && performance.now() < limit)
    await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 2500));
  cut.child.kill('SIGKILL');
  await Promise.race([cut.done, new Promise((r) => setTimeout(r, 3000))]);
  expect(ledger().length === 0, 'nothing was closed by the session that was cut', ledger());
  out = String(await start('after').done);
  expect(
    JSON.stringify(requests.get('after')?.[0] ?? '').includes('src/cut.js'),
    'the new session was told',
    out.slice(-600),
  );
  expect(ledger().length === 1 && ledger()[0]?.verified === true, 'closed once, verified', [ledger(), out.slice(-600)]);
  expect(
    ledger()[0]?.files['src/cut.js']?.in_evidence === true && ledger()[0]?.files['src/after.js']?.origin === 'agent',
    'both parts of the work are in it',
    origins(ledger()[0]),
  );
  clean();

  console.log('two sessions at once');
  fresh('two');
  const both = await Promise.all([start('one').done, start('two').done]);
  const own = ledger()
    .map((c) =>
      Object.entries(origins(c))
        .filter(([, o]) => o === 'agent')
        .map(([p]) => p),
    )
    .sort();
  if (ledger().length !== 2)
    for (const key of readdirSync(join(root, '.foker/observe')).filter((k) => /^[0-9a-f]{32}$/.test(k)))
      console.log(
        key,
        readdirSync(join(root, '.foker/observe', key)),
        readFileSync(join(root, '.foker/observe', key, 'journal.jsonl'), 'utf8'),
      );
  if (ledger().length !== 2) console.log(both.map((o) => String(o).slice(-700)));
  expect(same(own, [['src/one.js'], ['src/two.js']]), 'each session has its own file only', ledger());
  expect(new Set(ledger().map((c) => c.task)).size === 2, 'two tasks', ledger().length);
  clean();

  console.log('time of a hook, median of 9');
  const hook = join(root, 'node_modules/@foker/cli/dist/observe/claude-code.js');
  for (const [moment, extra] of /** @type {[string, object][]} */ ([
    ['prompt', {}],
    ['after', { tool_name: 'Edit', tool_input: { file_path: join(root, 'src/a.js') } }],
  ])) {
    const times = Array.from({ length: 9 }, () => {
      const from = performance.now();
      spawnSync(process.execPath, [hook, moment], {
        cwd: root,
        env: { ...env, CLAUDE_PROJECT_DIR: root },
        input: JSON.stringify({ session_id: 'time', cwd: root, ...extra }),
      });
      return performance.now() - from;
    }).sort((a, b) => a - b);
    console.log(`  ${moment}: ${Math.round(times[4] ?? 0)} ms`);
  }
  server.close();
  console.log(problems.length ? `OBSERVER_CLIENT_FAILED: ${problems.length}` : 'OBSERVER_CLIENT_OK');
  process.exit(problems.length ? 1 : 0);
}

if (mode === 'prepare') await prepare();
else if (mode === 'run') await run();
else {
  if (!clientArgument) throw new Error('CLIENT is missing');
  const binary = realpathSync(clientArgument);
  const result = runInSandbox({
    args: [import.meta.filename, 'run', dir, binary],
    binaries: [binary],
    readonly: [repo, dir],
  });
  if (!result) throw new Error('the sandbox is not available here');
  process.exit(result.status ?? 1);
}
