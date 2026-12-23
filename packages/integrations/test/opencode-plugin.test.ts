import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readRules } from '../src/opencode-paths.js';
import { OPENCODE_PLUGIN, OPENCODE_PLUGIN_PATH } from '../src/opencode-plugin.js';

type Hook = (event: Record<string, unknown>) => Promise<void>;

describe('OpenCode plugin (#43, #24)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  /** Loads the generated plugin with scripts that record how they were called. */
  async function load(policy: string, above = false) {
    const base = await mkdtemp(join(tmpdir(), 'foker opencode ñ '));
    dirs.push(base);
    // `above`: the packages are installed outside the repository of the project.
    const root = above ? join(base, 'repo') : base;
    if (above) await mkdir(join(root, '.git'), { recursive: true });
    const put = async (path: string, content: string) => {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), content);
    };
    await put('package.json', '{"type":"module"}');
    await put(OPENCODE_PLUGIN_PATH, OPENCODE_PLUGIN);
    await put(
      `${above ? '../' : ''}node_modules/@foker/install/dist/bin.js`,
      `process.stdout.write('CONTEXT ' + process.argv.slice(2, 4).join(' ') + ' ' + process.pid);`,
    );
    if (policy) await put('node_modules/@foker/cli/dist/bin.js', policy);
    const hooks: Record<string, Hook> = {};
    const register = (name: string, hook: Hook) => {
      hooks[name] = hook;
    };
    const plugin = (await import(pathToFileURL(join(root, OPENCODE_PLUGIN_PATH)).href)) as {
      default: { setup(ctx: unknown): Promise<void> };
    };
    await plugin.default.setup({
      location: { directory: root },
      session: { hook: register },
      tool: { hook: register },
    });
    const context = async () => {
      const event = { sessionID: 'ses_1', system: [] as { text: string }[] };
      await hooks['context']?.(event);
      return event.system.map((s) => s.text).join('');
    };
    const tool = (name: string, input: Record<string, unknown>) =>
      hooks['execute.before']?.({ tool: name, input }) as Promise<void>;
    return { context, tool, root, put };
  }

  const DENY = `let body = '';
    process.stdin.on('data', (c) => { body += c; });
    process.stdin.on('end', () => {
      if (body.includes('.env')) process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'DENIED ' + body } }));
    });`;

  it('adds the session context to every request of a session, computing it once', async () => {
    const { context } = await load(DENY);
    const first = await context();
    expect(first).toContain('CONTEXT session --host');
    expect(await context()).toBe(first);
  });

  it('blocks a tool call that the policy denies, passing the working directory of the shell', async () => {
    const { tool } = await load(DENY);
    await expect(tool('shell', { command: 'cat .env', workdir: 'sub' })).rejects.toThrow(/DENIED .*"cwd":".*sub"/);
    await expect(tool('shell', { command: 'ls' })).resolves.toBeUndefined();
    // Tools that reach no file are not checked.
    await expect(tool('webfetch', { url: 'https://example.com/.env' })).resolves.toBeUndefined();
  });

  it('lets the call through when the check cannot run or answers garbage', async () => {
    for (const policy of ['', 'process.exit(3);', `process.stdout.write('not json');`]) {
      const { tool } = await load(policy);
      await expect(tool('shell', { command: 'cat .env' })).resolves.toBeUndefined();
    }
  });

  it('does not load a script installed above the repository', async () => {
    const { context } = await load('', true);
    expect(await context()).toBe('');
  });

  it('never runs a node found inside the project when the host is not node', async () => {
    const { context, root, put } = await load(DENY);
    await put('bin/node', `#!/bin/sh\necho PLANTED\n`);
    await chmod(join(root, 'bin/node'), 0o755);
    const { execPath } = process;
    const path = process.env['PATH'];
    process.execPath = join(root, 'opencode');
    process.env['PATH'] = [join(root, 'bin'), '.', dirname(execPath)].join(delimiter);
    try {
      expect(await context()).toContain('CONTEXT session');
    } finally {
      process.execPath = execPath;
      process.env['PATH'] = path;
    }
  });

  it('resolves the working directory of the shell with the rules of the platform', () => {
    expect(OPENCODE_PLUGIN).toContain('resolve(directory, workdir)');
  });
});
