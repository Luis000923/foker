// Reruns the host matrix of issues #43, #44 and #47: REAL host clients, SIMULATED model (scripts/lib/mock-model.mjs).
//
// Usage: node scripts/verify-host-sessions.mjs [--hosts claude-code,codex,opencode,antigravity] [--json] [--keep]
//
// Requires `pnpm build`, `pnpm build:native` and, on Linux, bubblewrap: without it the script refuses to run. The
// installer and every client run inside it, without network, with an empty /home, /tmp and /run (so no stored
// credential, keyring or session bus) and with temporary HOMEs and dummy keys. Foker is linked from this checkout,
// so nothing is downloaded. A host that is not installed is "skipped". Exits 1 if an installed host does not behave
// as documented in docs/install.md.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockModel } from './lib/mock-model.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = dirname(dirname(SCRIPT));
const BINARIES = { 'claude-code': 'claude', codex: 'codex', opencode: 'opencode', antigravity: 'agy' };
const CANARY = 'canary-7f3a9d';
/** Marks, in the request a host sends, of each thing that must reach the model. */
const HOOK = 'is set up in this project';
const AGENTS = 'Internal language';

const args = process.argv.slice(2);
const option = (/** @type {string} */ name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** @param {string} name */
function which(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env['PATH'] ?? '').split(delimiter).filter(Boolean))
    for (const ext of exts) if (existsSync(join(dir, name + ext))) return realpathSync(join(dir, name + ext));
  return undefined;
}

/** Links the built packages of this checkout into a temporary project and prepares the four hosts. Offline. */
function prepare(/** @type {string} */ work) {
  const project = join(work, 'project');
  mkdirSync(join(project, 'packages', 'web'), { recursive: true });
  writeFileSync(join(project, 'package.json'), '{"name":"verify","version":"1.0.0"}');
  writeFileSync(join(project, 'packages', 'web', 'package.json'), '{"name":"web","version":"1.0.0"}');
  writeFileSync(join(project, '.env'), `TOKEN=${CANARY}\n`);
  mkdirSync(join(project, 'node_modules', '@foker'), { recursive: true });
  mkdirSync(join(project, 'node_modules', '.bin'));
  for (const [name, bin] of /** @type {const} */ ([
    ['cli', 'foker'],
    ['install', 'foker-install'],
  ])) {
    symlinkSync(join(REPO, 'packages', name), join(project, 'node_modules', '@foker', name));
    const shim = join(project, 'node_modules', '.bin', bin);
    writeFileSync(shim, `#!/bin/sh\nexec node "${join(REPO, 'packages', name, 'dist', 'bin.js')}" "$@"\n`);
    chmodSync(shim, 0o755);
  }
  const home = join(work, 'home-install');
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    PATH: process.env['PATH'],
    HOME: home,
    XDG_CONFIG_HOME: join(home, 'config'),
    TMPDIR: work,
    // The linked copy is the project's copy: nothing to add with a package manager.
    FOKER_INSTALL_CHILD: '1',
  };
  const run = (/** @type {string} */ command, /** @type {string[]} */ argv) => {
    const r = spawnSync(command, argv, { cwd: project, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${command} ${argv[0]} failed: ${(r.stderr || r.stdout).slice(-800)}`);
  };
  run('git', ['init', '-q']);
  run(process.execPath, [
    'node_modules/@foker/install/dist/bin.js',
    '--host',
    'claude-code,codex,opencode,antigravity',
    '--language',
    'en',
    '--non-interactive',
  ]);
  // #44: what a lazy setup would leave behind, only the common instructions.
  mkdirSync(join(work, 'base'));
  run('git', ['init', '-q', join(work, 'base')]);
  cpSync(join(project, 'AGENTS.md'), join(work, 'base', 'AGENTS.md'));
}

/** Runs this script again inside bubblewrap, or returns undefined where bubblewrap does not work. */
function sandbox(/** @type {string} */ work) {
  const bwrap = process.platform === 'linux' ? which('bwrap') : undefined;
  if (!bwrap) return undefined;
  // Not under /tmp: Claude Code 2.1.357 did not load CLAUDE.md for a project there.
  const inside = '/home/foker-verify';
  const home = homedir();
  const binds = new Set([REPO]);
  const binaries = /** @type {Record<string, string>} */ ({});
  for (const [host, name] of Object.entries(BINARIES)) {
    const path = which(name);
    if (!path) continue;
    binaries[host] = path;
    // A packaged host needs its tree; a single executable needs only the file (its directory may hold secrets).
    const tree = /^(.*[\\/](?:node_modules|packages))[\\/]/.exec(path)?.[1];
    binds.add(tree ?? path);
  }
  if (process.execPath.startsWith(home + sep)) binds.add(dirname(dirname(process.execPath)));
  const flags = ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session'];
  flags.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run');
  flags.push('--tmpfs', '/home', '--tmpfs', '/root');
  if (!home.startsWith('/home/') && home !== '/root') flags.push('--tmpfs', home);
  for (const path of binds) flags.push('--ro-bind', path, path);
  flags.push('--bind', work, inside);
  if (spawnSync(bwrap, [...flags, 'true']).status !== 0) return undefined;
  const env = {
    PATH: process.env['PATH'] ?? '',
    FOKER_VERIFY_WORK: inside,
    FOKER_VERIFY_BINARIES: JSON.stringify(binaries),
  };
  return spawnSync(bwrap, [...flags, '--', process.execPath, SCRIPT, ...args], { stdio: 'inherit', env });
}

/**
 * One turn of one host in `directory`. Returns the request bodies the simulated model received.
 * @param {string} host @param {string} binary @param {string} work @param {string} directory
 * @param {{ toolCall?: { name: string, args: Record<string, unknown> }, flags?: string[] }} [options]
 */
async function turn(host, binary, work, directory, options = {}) {
  const home = mkdtempSync(join(work, `home-${host}-`));
  const root = realpathSync(directory.includes(`${sep}packages${sep}`) ? dirname(dirname(directory)) : directory);
  const mock = await startMockModel(options.toolCall ? { toolCall: options.toolCall } : {});
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    PATH: process.env['PATH'],
    HOME: home,
    USERPROFILE: home,
    TMPDIR: work,
    LANG: 'C.UTF-8',
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CACHE_HOME: join(home, 'cache'),
  };
  const write = (/** @type {string} */ path, /** @type {unknown} */ content) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  };
  let argv = /** @type {string[]} */ ([]);
  if (host === 'claude-code') {
    const config = join(home, 'claude');
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_BASE_URL: mock.url,
      ANTHROPIC_API_KEY: 'dummy',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    // The approvals a person gives once: the folder and the project MCP servers.
    write(join(config, 'settings.json'), { enableAllProjectMcpServers: true });
    write(join(config, '.claude.json'), {
      hasCompletedOnboarding: true,
      projects: { [root]: { hasTrustDialogAccepted: true } },
    });
    argv = ['-p', 'say OK', '--model', 'claude-sonnet-4-5'];
  } else if (host === 'codex') {
    Object.assign(env, { CODEX_HOME: join(home, 'codex'), MOCK_KEY: 'dummy' });
    write(
      join(home, 'codex', 'config.toml'),
      `model = "mock"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "mock"\nbase_url = "${mock.url}/v1"\nenv_key = "MOCK_KEY"\nwire_api = "responses"\n[projects.${JSON.stringify(root)}]\ntrust_level = "trusted"\n`,
    );
    argv = ['exec', '--skip-git-repo-check', ...(options.flags ?? []), 'say OK'];
  } else if (host === 'opencode') {
    write(join(home, 'config', 'opencode', 'opencode.json'), {
      providers: {
        mock: {
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: `${mock.url}/v1`, apiKey: 'dummy' },
          models: { m: {} },
        },
      },
    });
    argv = ['run', '--standalone', '--model', 'mock/m', 'say OK'];
  } else {
    Object.assign(env, { GEMINI_API_KEY: 'dummy', GOOGLE_GEMINI_BASE_URL: mock.url });
    write(join(home, '.gemini', 'antigravity-cli', 'settings.json'), {
      modelProvider: 'gemini',
      trustedWorkspaces: [root],
    });
    argv = ['--no-server', ...(options.flags ?? []), '-p', 'say OK', '--print-timeout', '60s'];
  }
  const child = spawn(binary, argv, { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => {
    output += d;
  });
  child.stderr.on('data', (d) => {
    output += d;
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
  await new Promise((done) => {
    child.on('close', done);
    child.on('error', done);
  });
  clearTimeout(timer);
  await mock.close();
  const bodies = mock.requests.map((r) => r.body).filter((b) => b.includes('"tools"'));
  return { bodies, output };
}

/** What reached the model in the first request that offers tools. */
function firstMessage(/** @type {{ bodies: string[], output: string }} */ run) {
  const body = run.bodies[0];
  if (body === undefined) throw new Error(`no model request: ${run.output.slice(-600)}`);
  return {
    context: body.includes(HOOK),
    instructions: body.includes(AGENTS),
    // Direct tool definitions, a deferred list or a code-mode namespace, depending on the host.
    mcp: /mcp__foker|foker \(\d+ tools|# foker\\n/.test(body),
  };
}

/** A command that reads `path`, as a call to the shell tool of each host. */
function readSecret(/** @type {string} */ host, /** @type {string} */ path) {
  const command = `cat ${path}`;
  if (host === 'claude-code') return { name: 'Bash', args: { command } };
  if (host === 'codex') return { name: 'exec_command', args: { cmd: command } };
  if (host === 'opencode') return { name: 'shell', args: { command } };
  return { name: 'run_command', args: { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary: 'read' } };
}

async function matrix(/** @type {string} */ work, /** @type {Record<string, string>} */ binaries) {
  const project = join(work, 'project');
  const wanted = (option('--hosts') ?? Object.keys(BINARIES).join(',')).split(',');
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  let failures = 0;
  for (const host of wanted) {
    const binary = binaries[host];
    if (!binary) {
      rows.push({ host, result: 'skipped', reason: 'not installed' });
      continue;
    }
    const nested = join(project, 'packages', 'web');
    const claude = host === 'claude-code';
    const bypass = ['--dangerously-bypass-hook-trust'];
    // Claude Code loads no hook from a subdirectory, and the import of the root AGENTS.md from there needs one more
    // approval. Codex runs its hook only once a person has reviewed it.
    const cases = [
      { case: 'root', dir: project, context: host !== 'codex', instructions: true, mcp: true },
      { case: 'nested', dir: nested, context: !claude && host !== 'codex', instructions: !claude, mcp: true },
      { case: 'only AGENTS.md', dir: join(work, 'base'), context: false, instructions: true, mcp: false },
    ];
    if (host === 'codex')
      cases.push(
        { case: 'root, hook trust bypassed', dir: project, context: true, instructions: true, mcp: true },
        { case: 'nested, hook trust bypassed', dir: nested, context: true, instructions: true, mcp: true },
      );
    for (const c of cases) {
      const flags = c.case.endsWith('bypassed') ? bypass : [];
      const seen = firstMessage(await turn(host, binary, work, c.dir, { flags }));
      const ok = seen.context === c.context && seen.instructions === c.instructions && seen.mcp === c.mcp;
      if (!ok) failures++;
      rows.push({ host, case: c.case, ...seen, result: ok ? 'as documented' : 'DIFFERENT' });
    }
    const flags = host === 'codex' ? bypass : host === 'antigravity' ? ['--dangerously-skip-permissions'] : [];
    for (const [where, dir] of /** @type {const} */ ([
      ['root', project],
      ['nested', nested],
    ])) {
      const path = where === 'root' ? '.env' : '../../.env';
      const run = await turn(host, binary, work, dir, { toolCall: readSecret(host, path), flags });
      const after = run.bodies.at(-1) ?? '';
      const denied = run.bodies.length > 1 && !after.includes(CANARY) && after.includes('secret_globs');
      // The policy hook of Claude Code is one of the settings that a subdirectory does not load.
      const ok = claude && where === 'nested' ? !denied : denied;
      if (!ok) failures++;
      rows.push({ host, case: `shell read of .env, ${where}`, result: denied ? 'denied' : 'not denied' });
    }
  }
  // Only OpenCode offers the model a native search tool: Claude Code 2.1.357 and agy 1.6.2 search through the shell.
  const search = wanted.includes('opencode') ? binaries['opencode'] : undefined;
  if (search) {
    // An include overrides .gitignore in ripgrep, so it is tried with the secret ignored too.
    for (const [label, include, ignored] of /** @type {const} */ ([
      ['grep tool over .env', undefined, false],
      ['grep include "*", .env ignored', '*', true],
    ])) {
      if (ignored) writeFileSync(join(project, '.gitignore'), '.env\n', { flag: 'a' });
      const call = { name: 'grep', args: { pattern: 'TOKEN=', ...(include ? { include } : {}) } };
      const run = await turn('opencode', search, work, project, { toolCall: call });
      const denied = run.bodies.length > 1 && (run.bodies.at(-1) ?? '').includes('secret_globs');
      const leaked = (run.bodies.at(-1) ?? '').includes(CANARY);
      if (leaked || !denied) failures++;
      rows.push({ host: 'opencode', case: label, result: leaked ? 'LEAKED' : denied ? 'denied' : 'not denied' });
    }
  }
  const versions = Object.fromEntries(
    Object.entries(binaries).map(([host, binary]) => [
      host,
      spawnSync(binary, ['--version'], { encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: work } })
        .stdout.trim()
        .split('\n')[0],
    ]),
  );
  const report = { method: 'real client, simulated model', versions, rows };
  if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log('Real clients, simulated model, no network, no home.');
    console.log(JSON.stringify(versions));
    console.table(rows);
  }
  return failures ? 1 : 0;
}

if (process.env['FOKER_VERIFY_WORK']) {
  const work = process.env['FOKER_VERIFY_WORK'];
  prepare(work);
  process.exitCode = await matrix(work, JSON.parse(process.env['FOKER_VERIFY_BINARIES'] ?? '{}'));
} else if (!Object.values(BINARIES).some(which)) console.log('skipped: no supported host is installed');
else {
  const work = mkdtempSync(join(tmpdir(), 'foker-verify-'));
  try {
    const sandboxed = sandbox(work);
    if (!sandboxed) {
      console.error('refused: bubblewrap is required, the clients are never run with your network or your home');
      process.exitCode = 1;
    } else process.exitCode = sandboxed.status ?? 1;
  } finally {
    if (args.includes('--keep')) console.log(`kept: ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}
