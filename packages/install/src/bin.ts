#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { main } from '@foker/cli';
import { type Language, session, setup, status, uninstall, VERSION } from './bootstrap.js';
import { resolveProjectRoot } from './environment.js';
import { parseHosts } from './hosts.js';

const HELP = `foker-install ${VERSION}: prepare Foker in this project with the existing engine.

Usage: npx foker-install [command] [options]

Commands:
  setup (default)  Initialize or update: foker init on first run, incremental foker sync afterwards
  status           Report hosts, language, trust, pending sync and interrupted runs (no writes)
  doctor           Run "foker doctor" (add --fix to repair)
  session          Claude Code SessionStart hook: fast check, short context on stdout, never fails
  uninstall        Remove Foker-managed integration files and the hook (--purge: also unmodified config)

Options:
  --host <list>      Hosts to configure: claude-code, codex, opencode, antigravity (default: detected)
  --language <es|en> Framework language (also FOKER_LANGUAGE); never the language of your app
  --cwd <dir>        Project directory
  --dry-run          Show what would change, write nothing
  --json             JSON output
  --non-interactive  Never prompt (also when stdin is not a TTY or CI=true)
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  strict: false,
  options: {
    host: { type: 'string' },
    language: { type: 'string' },
    cwd: { type: 'string' },
    'dry-run': { type: 'boolean' },
    json: { type: 'boolean' },
    'non-interactive': { type: 'boolean' },
    purge: { type: 'boolean' },
    fix: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean' },
  },
});
const command = positionals[0] ?? 'setup';
const json = Boolean(values.json);
const out = (data: unknown, human: string) => process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : human);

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

async function run(): Promise<number> {
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const cwd = typeof values.cwd === 'string' ? values.cwd : process.cwd();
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
    if (command === 'session') {
      // A hook must never block the user's first message: every failure becomes one line of context.
      try {
        const { root } = resolveProjectRoot(cwd);
        const { context } = await session({
          root,
          env: process.env,
          ...(values.host ? { hosts: parseHosts(String(values.host)) } : {}),
        });
        process.stdout.write(context);
      } catch (error) {
        process.stdout.write(
          `Foker setup did not finish (${(error as Error).message}). Ask the user to run "npx foker-install" in a terminal.\n`,
        );
      }
      return 0;
    }
    const { root } = resolveProjectRoot(cwd);
    const base = {
      root,
      env: process.env,
      ...(values.host ? { hosts: parseHosts(String(values.host)) } : {}),
      ...(values.language ? { language: String(values.language) as Language } : {}),
      ...(values['dry-run'] ? { dryRun: true } : {}),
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
          `  changes: ${summarize(r.writes)}`,
          ...(r.recovered ? ['  recovered an interrupted previous run'] : []),
          `  trust: ${r.trust.state}${r.trust.action ? ` — ${r.trust.action}` : ''}`,
          ...r.conflicts.map((c) => `  kept (edited by hand): ${c.path}`),
          ...r.warnings.map((w) => `  note: ${w}`),
          '',
          'Next: open your agent (claude, codex, opencode) in this directory.',
          '',
        ];
        out(r, lines.join('\n'));
        return r.conflicts.length ? 1 : 0;
      }
      case 'status': {
        const s = await status(base);
        out(s, `${JSON.stringify(s, null, 2)}\n`);
        return s.conflicts.length || s.interrupted ? 1 : 0;
      }
      case 'doctor':
        return main(
          ['doctor', '--cwd', root, ...(values.fix ? ['--fix'] : []), ...(json ? ['--json'] : [])],
          process.env,
          {
            stdout: (t) => process.stdout.write(t),
            stderr: (t) => process.stderr.write(t),
            isTTY: false,
          },
        );
      case 'uninstall': {
        const u = await uninstall({ ...base, purge: Boolean(values.purge) });
        out(
          u,
          `Cleaned: ${summarize(u.removed)}\n${u.kept.map((k) => `Kept: ${k.path} (${k.reason})`).join('\n')}${u.kept.length ? '\n' : ''}Then remove the package: npm uninstall @foker/install\n`,
        );
        return 0;
      }
      default:
        process.stderr.write(`unknown command: ${command}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    process.stderr.write(`foker-install: ${(error as Error).message}\n`);
    return 1;
  } finally {
    rl?.close();
  }
}
process.exitCode = await run();
