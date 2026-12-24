#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import type { HostId } from '@foker/integrations';
import { resolveProjectRoot } from './environment.js';
import { cachedSession } from './fast.js';
import { nestedStart } from './nested.js';

// Modules that load the Foker engine are imported lazily: the unchanged-session path needs only built-ins.
const VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

const HELP = `foker-install ${VERSION}: set up Foker in this project with the existing engine.

Usage:
  npx @foker/install            one command, in a project of any language. With a package.json it adds
                                @foker/install and @foker/cli as devDependencies with the project's package
                                manager; without one it installs Foker for you, outside the project
  npx foker-install [command]   same engine, once the package is installed

Commands:
  setup (default)  Initialize or update: foker init on first run, incremental foker sync afterwards
  repair           Same as setup; completes an interrupted run
  status           Report hosts, language, trust, pending sync and interrupted runs (no writes)
  doctor           Run "foker doctor" (add --fix to repair)
  session          SessionStart hook: fast check, short context on stdout, never fails
  uninstall        Remove Foker-managed integration files and the hook (--purge: also unmodified config)

Options:
  --host <list>      Hosts to configure: claude-code, codex, opencode, antigravity (default: detected)
  --language <es|en> Framework language (also FOKER_LANGUAGE); never the language of your app
  --pm <manager>     npm, pnpm, yarn or bun (default: from the lockfile)
  --launcher <kind>  project: devDependencies of the project; external: a folder of yours, no npm files here
                     (default: external in a project without package.json)
  --cwd <dir>        Project directory
  --dry-run          Show what would change, write nothing
  --json             JSON output
  --non-interactive  Never prompt (also when stdin is not a TTY or CI=true)
`;

const { values, positionals } = parseArgs({
  // Explicit: under `node -e` (the runner of a host hook) the default would start one argument earlier.
  args: process.argv.slice(2),
  allowPositionals: true,
  strict: false,
  options: {
    host: { type: 'string' },
    language: { type: 'string' },
    pm: { type: 'string' },
    launcher: { type: 'string' },
    cwd: { type: 'string' },
    'dry-run': { type: 'boolean' },
    json: { type: 'boolean' },
    'non-interactive': { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
    ci: { type: 'boolean' },
    purge: { type: 'boolean' },
    fix: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean' },
  },
});
const command = positionals[0] ?? 'setup';
const json = Boolean(values.json);
const cwd = typeof values.cwd === 'string' ? values.cwd : process.cwd();
const out = (data: unknown, human: string) => process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : human);
const err = (line: string) => process.stderr.write(`${line}\n`);

/** One line per top-level entry with its file count; the full list is in --json. */
function summarize(paths: string[]): string {
  if (!paths.length) return 'none';
  const groups = new Map<string, number>();
  for (const p of paths) {
    const top = p.includes('/') ? `${p.slice(0, p.indexOf('/'))}/` : p;
    groups.set(top, (groups.get(top) ?? 0) + 1);
  }
  return `${paths.length} files (${[...groups].map(([k, n]) => (n > 1 ? `${k} ${n}` : k)).join(', ')})`;
}

/** Antigravity reads a JSON answer from its hook; the other hosts take the text as context. */
function sessionOutput(context: string): string {
  if (values.host !== 'antigravity') return context;
  return `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: context } }] })}\n`;
}

async function sessionCommand(): Promise<number> {
  // A hook must never block the user's first message: every failure becomes one line of context.
  try {
    // Claude Code loads the hook of the directory it started in; a parent project is a different root (#47).
    // Antigravity runs its hooks from `.agents/`, whatever directory the session started in.
    const started =
      values.host === 'claude-code'
        ? (process.env['CLAUDE_PROJECT_DIR'] ?? cwd)
        : values.host === 'antigravity' && basename(cwd) === '.agents'
          ? dirname(cwd)
          : cwd;
    const { root } = resolveProjectRoot(cwd, { configuredFirst: true });
    const nested = nestedStart(root, started);
    const note = nested
      ? `This session started in ${JSON.stringify(nested.directory)}, below the project root: ${nested.hosts[String(values.host)] ?? `the root is ${root}`}.\n`
      : '';
    const cached = cachedSession(root, process.env, VERSION);
    if (cached) {
      process.stdout.write(sessionOutput(cached + note));
      return 0;
    }
    const { session } = await import('./bootstrap.js');
    const { parseHosts } = await import('./hosts.js');
    const { context } = await session({
      root,
      env: process.env,
      ...(values.host ? { hosts: parseHosts(String(values.host)) } : {}),
    });
    process.stdout.write(sessionOutput(context + note));
  } catch (error) {
    process.stdout.write(
      sessionOutput(
        `Foker setup did not finish (${(error as Error).message}). Ask the user to run "npx @foker/install" in a terminal.\n`,
      ),
    );
  }
  return 0;
}

/**
 * `npx @foker/install` from a temporary cache: add the direct devDependencies with the project's package
 * manager, then hand over to the project's own copy so hooks and later runs use the pinned version.
 */
async function provisionAndHandOver(root: string, external: boolean): Promise<number | undefined> {
  if (external) return externalHandOver(root);
  const {
    localBin,
    nodeSupported,
    declaresCurrentCli,
    outdatedCli,
    OWN_VERSION,
    planProvision,
    provision,
    runsFromProject,
  } = await import('./provision.js');
  if (runsFromProject(root) || process.env['FOKER_INSTALL_CHILD'] === '1') return undefined;
  if (!nodeSupported()) throw new Error(`Node.js ${process.versions.node} is not supported: Foker needs >= 22.14`);
  const plan = planProvision(root, process.env, typeof values.pm === 'string' ? values.pm : undefined);
  const refuse = () => {
    const old = outdatedCli(root);
    if (old)
      throw new Error(
        `the project keeps @foker/cli ${old}, older than this installer (${OWN_VERSION}); its configuration was not changed. Update @foker/cli in package.json, or run the installer of that version`,
      );
  };
  // Known before anything is written, also in a dry run. An install brings a declared current version.
  if (plan.kept.includes('@foker/cli') && !(plan.add.length && declaresCurrentCli(root))) refuse();
  if (values['dry-run']) {
    if (!json)
      err(`would run: ${plan.add.length ? `${plan.pm} ${plan.args.join(' ')}` : 'nothing (already declared)'}`);
    return undefined;
  }
  if (plan.kept.length && !json) err(`kept as declared: ${plan.kept.join(', ')}`);
  if (plan.updated.length && !json) err(`updated to this version: ${plan.updated.join(', ')}`);
  await provision(root, plan, process.env, (line) => {
    if (!json) err(`> ${line}`);
  });
  refuse();
  const bin = localBin(root);
  if (!bin) {
    // Yarn Plug'n'Play and similar layouts have no node_modules entry: continue with this copy.
    err('note: the project copy of @foker/install is not resolvable from node_modules; continuing with this one');
    return undefined;
  }
  return handOver(bin, root);
}

/** The same for a project that is not of Node: Foker is installed for the person, and the project keeps its files. */
async function externalHandOver(root: string): Promise<number | undefined> {
  if (process.env['FOKER_INSTALL_CHILD'] === '1') return undefined;
  const { nodeSupported } = await import('./provision.js');
  if (!nodeSupported()) throw new Error(`Node.js ${process.versions.node} is not supported: Foker needs >= 22.14`);
  const { provisionRuntime } = await import('./runtime.js');
  if (values['dry-run']) {
    if (!json) err('would install Foker for this person, outside the project (no package.json or node_modules here)');
    return undefined;
  }
  const bin = await provisionRuntime(process.env, (line) => {
    if (!json) err(`> ${line}`);
  });
  return handOver(bin, root, ['--launcher', 'external']);
}

function handOver(bin: string, root: string, extra: string[] = []): number {
  const own = ['--cwd', ...(extra.length ? ['--launcher'] : [])];
  const args = process.argv.slice(2).filter((a, i, all) => !own.includes(a) && !own.includes(all[i - 1] ?? ''));
  const child = spawnSync(process.execPath, [bin, ...args, '--cwd', root, ...extra], {
    stdio: 'inherit',
    env: { ...process.env, FOKER_INSTALL_CHILD: '1' },
  });
  return child.status ?? 1;
}

async function run(): Promise<number> {
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (command === 'session') return sessionCommand();
  const interactive =
    !values['non-interactive'] &&
    !json &&
    Boolean(process.stdin.isTTY) &&
    !['1', 'true'].includes(process.env['CI'] ?? '');
  let rl: ReturnType<typeof createInterface> | undefined;
  const prompt = interactive
    ? (message: string) => {
        rl ??= createInterface({ input: process.stdin, output: process.stderr });
        return rl.question(message);
      }
    : undefined;
  try {
    const isSetup = command === 'setup' || command === 'repair';
    const { root } = resolveProjectRoot(cwd, { allowNew: isSetup });
    const { chooseLauncher } = await import('./runtime.js');
    const { launcher } = chooseLauncher(root, typeof values.launcher === 'string' ? values.launcher : undefined);
    if (isSetup) {
      const handed = await provisionAndHandOver(root, launcher === 'external');
      if (handed !== undefined) return handed;
    }
    const { setup, status, uninstall } = await import('./bootstrap.js');
    const { EXTERNAL_COMMAND } = await import('@foker/integrations');
    const { parseHosts } = await import('./hosts.js');
    const base = {
      root,
      cwd,
      env: process.env,
      ...(values.host ? { hosts: parseHosts(String(values.host)) } : {}),
      ...(values.language ? { language: String(values.language) as 'es' | 'en' } : {}),
      ...(values['dry-run'] ? { dryRun: true } : {}),
      ...(isSetup ? { launcher } : {}),
      ...(prompt ? { prompt } : {}),
    };
    switch (command) {
      case 'setup':
      case 'repair': {
        const r = await setup(base);
        const lines = [
          `Foker ${r.version} ${values['dry-run'] ? 'would update' : 'ready'} in ${r.root}`,
          `  hosts: ${r.targets.join(', ')} (${r.target_source}; active: ${r.hosts.active.join(', ') || 'none'})`,
          `  language: ${r.language ?? 'not set'}`,
          ...(r.launcher === 'external'
            ? [`  foker command: ${EXTERNAL_COMMAND} <command>   (no npm files in this project)`]
            : []),
          `  changes: ${summarize(r.writes)}`,
          ...(r.recovered ? ['  recovered an interrupted previous run'] : []),
          `  trust: ${r.trust.state}${r.trust.action ? ` — ${r.trust.action}` : ''}`,
          ...r.conflicts.map((c) => `  kept (edited by hand): ${c.path}`),
          ...r.warnings.map((w) => `  note: ${w}`),
          '',
          `Next: open your agent (${r.targets.map((t) => (t === 'claude-code' ? 'claude' : t)).join(', ')}) in this directory.`,
          ...(r.target_source !== 'explicit'
            ? [
                `Another agent later: ${r.launcher === 'external' ? `${EXTERNAL_COMMAND} installer` : 'npx foker-install'} --host <claude-code|codex|opencode|antigravity>`,
              ]
            : []),
          '',
        ];
        out(r, lines.join('\n'));
        // Offered to a person at a real terminal only; --yes/--ci/--json/--dry-run/agent sessions never grant.
        // The report is printed first; the offer then runs the existing `foker trust` flow in this terminal.
        if (r.trust.state === 'pending' && !values['dry-run']) {
          const { offerTrust } = await import('./bootstrap.js');
          await offerTrust({
            ...base,
            tty: { stdin: Boolean(process.stdin.isTTY), stdout: Boolean(process.stdout.isTTY) },
            suppress: json || Boolean(values['non-interactive'] || values.yes || values.ci),
          });
        }
        return r.conflicts.length ? 1 : 0;
      }
      case 'status': {
        const s = await status(base);
        out(s, `${JSON.stringify(s, null, 2)}\n`);
        return s.conflicts.length || s.interrupted ? 1 : 0;
      }
      case 'doctor': {
        const { main } = await import('@foker/cli');
        const { sessionHooks } = await import('./bootstrap.js');
        const { loadConfig } = await import('@foker/engine');
        const targets = await loadConfig(root).then(
          (l) => (l.config.integrations.targets ?? []) as HostId[],
          () => [],
        );
        // On stderr, so that --json keeps the doctor report alone on stdout.
        for (const hook of await sessionHooks(root, targets)) if (hook.approval) err(`note: ${hook.approval}`);
        const nested = nestedStart(root, cwd);
        if (nested) err(`note: run from ${JSON.stringify(nested.directory)}; ${nested.hosts['claude-code']}`);
        return main(
          ['doctor', '--cwd', root, ...(values.fix ? ['--fix'] : []), ...(json ? ['--json'] : [])],
          process.env,
          {
            stdout: (t) => process.stdout.write(t),
            stderr: (t) => process.stderr.write(t),
            isTTY: false,
          },
        );
      }
      case 'uninstall': {
        const u = await uninstall({ ...base, purge: Boolean(values.purge) });
        out(
          u,
          `${values['dry-run'] ? 'Would clean' : 'Cleaned'}: ${summarize(u.removed)}\n${u.kept.map((k) => `Kept: ${k.path} (${k.reason})`).join('\n')}${u.kept.length ? '\n' : ''}${launcher === 'external' ? 'Foker itself stays in your own folder, for your other projects' : 'Then remove the packages with your package manager (for example: npm uninstall @foker/install @foker/cli)'}\n`,
        );
        return 0;
      }
      default:
        err(`unknown command: ${command}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    err(`foker-install: ${(error as Error).message}`);
    return 1;
  } finally {
    rl?.close();
  }
}
process.exitCode = await run();
