// Regression tests for the isolation of tests and smoke scripts (docs/development.md). Everything "real" here is a
// fake home inside the run directory, and every secret is synthetic.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  assertInsideSandbox,
  assertIsolated,
  CLIENTS,
  createTripwire,
  findOnPath,
  isolatedEnv,
  protectedPaths,
  realHome,
  realHomes,
  reportTripwire,
  runInSandbox,
  sandboxFlags,
  tripwireStrict,
} from '../../../scripts/lib/isolation.mjs';
import { summarize } from '../../../scripts/lib/stats.mjs';
import setupTestHome from '../../../scripts/test-home.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const temp = () => mkdtempSync(join(tmpdir(), 'foker-isolation-'));
const PRINT = 'process.stdout.write(JSON.stringify({ env: process.env, home: require("node:os").homedir() }))';
const childOf = (env?: NodeJS.ProcessEnv) =>
  JSON.parse(spawnSync(process.execPath, ['-e', PRINT], { encoding: 'utf8', ...(env ? { env } : {}) }).stdout) as {
    env: Record<string, string>;
    home: string;
  };
const SECRETS = {
  ANTHROPIC_API_KEY: 'synthetic',
  OPENAI_API_KEY: 'synthetic',
  GITHUB_TOKEN: 'synthetic',
  NPM_TOKEN: 'synthetic',
  'npm_config_//registry.example.invalid/:_authToken': 'synthetic',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/synthetic',
  SSH_AUTH_SOCK: '/synthetic',
  GIT_CONFIG_PARAMETERS: "'user.name=synthetic'",
  CLAUDE_CONFIG_DIR: '/synthetic',
  CODEX_HOME: '/synthetic',
  HTTPS_PROXY: 'http://user:synthetic@proxy.example.invalid',
};

describe('the environment of a test', () => {
  it('has a temporary HOME and XDG, also in its children', () => {
    const child = childOf();
    expect(homedir()).toBe(process.env['HOME'] ?? process.env['USERPROFILE']);
    expect(realHomes()).toContain(realHome());
    expect(child.home).toBe(homedir());
    expect(child.home).not.toBe(realHome());
    for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'APPDATA'])
      expect(child.env[name]?.startsWith(child.home + sep), name).toBe(true);
    expect(child.env['GIT_CONFIG_GLOBAL']).toBe(join(child.home, '.gitconfig'));
    expect(child.env['DBUS_SESSION_BUS_ADDRESS']).toBeUndefined();
  });

  it('does not receive the secrets of the parent environment', () => {
    const { env } = isolatedEnv({ root: temp(), base: { ...process.env, ...SECRETS } });
    const seen = childOf(env).env;
    for (const name of Object.keys(SECRETS)) expect(seen[name], name).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain('synthetic');
  });

  it('finds the shared corepack cache under the named HOME, before the password database', () => {
    const home = temp();
    const cache = join(home, ...(process.platform === 'win32' ? ['AppData', 'Local'] : ['.cache']), 'node', 'corepack');
    mkdirSync(cache, { recursive: true });
    const { env } = isolatedEnv({ root: temp(), base: { HOME: home, USERPROFILE: home } });
    expect(env['COREPACK_HOME']).toBe(cache);
  });

  it('is what the vitest global setup installs, and it restores the previous one', () => {
    const before = { ...process.env };
    Object.assign(process.env, SECRETS);
    try {
      const teardown = setupTestHome();
      try {
        expect(process.env['ANTHROPIC_API_KEY']).toBeUndefined();
        expect(process.env['HOME']).not.toBe(before['HOME']);
      } finally {
        teardown();
      }
      expect(process.env['ANTHROPIC_API_KEY']).toBe('synthetic');
      expect(process.env['HOME']).toBe(before['HOME']);
    } finally {
      for (const name of Object.keys(SECRETS)) delete process.env[name];
      Object.assign(process.env, before);
    }
  });
});

describe('the guard', () => {
  const root = temp();
  const { home, env } = isolatedEnv({ root });

  it('accepts a redirected home', () => {
    expect(() => assertIsolated(env, home)).not.toThrow();
  });

  it('refuses a home that is, or contains, a real one', () => {
    expect(() => assertIsolated(env, home, { realHomes: [home] })).toThrow(/real home/);
    expect(() => assertIsolated(env, home, { realHomes: [join(home, 'me')] })).toThrow(/real home/);
  });

  it.skipIf(process.platform === 'win32')('recognises a real home that does not exist yet behind a link', () => {
    const link = join(temp(), 'link');
    symlinkSync(home, link);
    expect(() => assertIsolated(env, home, { realHomes: [join(link, 'me')] })).toThrow(/real home/);
  });

  it('refuses when a child does not see the new HOME', () => {
    expect(() => assertIsolated(env, home, { homedirOf: () => realHome() })).toThrow(/cannot be redirected/);
    expect(() => assertIsolated(env, home, { homedirOf: () => '' })).toThrow(/cannot be redirected/);
  });

  it('refuses a directory variable that leaves the temporary home', () => {
    expect(() => assertIsolated({ ...env, XDG_STATE_HOME: root }, home)).toThrow(/XDG_STATE_HOME/);
  });
});

describe('the tripwire', () => {
  const fake = () => {
    const home = temp();
    mkdirSync(join(home, '.config', 'foker'), { recursive: true });
    writeFileSync(join(home, '.npmrc'), 'a=1\n');
    writeFileSync(join(home, '.claude.json'), '{}');
    return home;
  };

  it('detects changed and new files, and cannot tell for the ones a running host rewrites', () => {
    const home = fake();
    const tripwire = createTripwire({ env: {}, homes: [home] });
    expect(tripwire.check()).toEqual({ changed: [], uncertain: [] });
    writeFileSync(join(home, '.npmrc'), 'a=22\n');
    writeFileSync(join(home, '.gitconfig'), '');
    writeFileSync(join(home, '.config', 'foker', 'trust.json'), '[]');
    writeFileSync(join(home, '.claude.json'), '{"changed":true}');
    expect(tripwire.check()).toEqual({
      changed: [join(home, '.config', 'foker', 'trust.json'), join(home, '.gitconfig'), join(home, '.npmrc')].sort(),
      uncertain: [join(home, '.claude.json')],
    });
  });

  it('watches the instructions, hooks and local settings of the hosts', () => {
    const home = temp();
    const watched = [...protectedPaths({}, [home]).keys()];
    for (const file of ['settings.json', 'settings.local.json', 'CLAUDE.md'])
      expect(watched).toContain(join(home, '.claude', file));
    for (const file of ['config.toml', 'hooks.json', 'AGENTS.md'])
      expect(watched).toContain(join(home, '.codex', file));
    expect(watched).toContain(join(home, '.config', 'opencode', 'AGENTS.md'));
    expect(watched).toContain(join(home, '.gemini', 'GEMINI.md'));
  });

  // Creating links needs a privilege on Windows that a test run does not have.
  it.skipIf(process.platform === 'win32')('sees a write through a linked file or directory, without looping', () => {
    const home = fake();
    const dotfiles = temp();
    writeFileSync(join(dotfiles, 'gitconfig'), 'a=1\n');
    symlinkSync(join(dotfiles, 'gitconfig'), join(home, '.gitconfig'));
    mkdirSync(join(dotfiles, 'trust'));
    writeFileSync(join(dotfiles, 'trust', 'trust.json'), '[]');
    symlinkSync(join(dotfiles, 'trust'), join(home, '.config', 'foker', 'linked'));
    symlinkSync(join(home, '.config', 'foker'), join(dotfiles, 'trust', 'loop'));
    const tripwire = createTripwire({ env: {}, homes: [home] });
    expect(tripwire.check()).toEqual({ changed: [], uncertain: [] });
    writeFileSync(join(home, '.gitconfig'), 'a=22\n');
    writeFileSync(join(dotfiles, 'trust', 'trust.json'), '[{}]');
    expect(tripwire.check().changed).toEqual(
      [join(home, '.config', 'foker', 'linked', 'trust.json'), join(home, '.gitconfig')].sort(),
    );
  });

  it('fails only in strict mode, and never for what it cannot tell', () => {
    const log: string[] = [];
    const options = { strict: true, log: (m: string) => log.push(m) };
    expect(reportTripwire({ changed: [], uncertain: ['x'] }, options)).toBe(false);
    expect(reportTripwire({ changed: ['y'], uncertain: [] }, options)).toBe(true);
    expect(reportTripwire({ changed: ['y'], uncertain: [] }, { ...options, strict: false })).toBe(false);
    expect(log[0]).toContain('cannot tell');
    expect(tripwireStrict({ CI: 'true' })).toBe(true);
    expect(tripwireStrict({ CI: 'true', FOKER_TEST_TRIPWIRE: 'warn' })).toBe(false);
    expect(tripwireStrict({ FOKER_TEST_TRIPWIRE: 'fail' })).toBe(true);
    expect(tripwireStrict({})).toBe(false);
  });

  it('is cheap', () => {
    const home = fake();
    const started = performance.now();
    createTripwire({ env: {}, homes: [home] }).check();
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('turns a smoke script that changed real configuration into a failure', () => {
    const home = fake();
    const script = join(temp(), 'smoke.mjs');
    const module = new URL('../../../scripts/lib/isolation.mjs', import.meta.url).href;
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs';
import { isolateProcess } from ${JSON.stringify(module)};
isolateProcess(${JSON.stringify(temp())});
if (process.env.ANTHROPIC_API_KEY || process.env.HOME === ${JSON.stringify(home)}) process.exit(3);
writeFileSync(${JSON.stringify(join(home, '.npmrc'))}, 'changed=1\\n');
process.exit(0);
`,
    );
    const run = (mode: string) => {
      writeFileSync(join(home, '.npmrc'), 'a=1\n');
      return spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: { ...process.env, ...SECRETS, HOME: home, USERPROFILE: home, FOKER_TEST_TRIPWIRE: mode },
      });
    };
    const strict = run('fail');
    expect(strict.status, strict.stderr).toBe(1);
    expect(strict.stderr).toContain(join(home, '.npmrc'));
    const warn = run('warn');
    expect(warn.status, warn.stderr).toBe(0);
    expect(warn.stderr).toContain('warning');
  });
});

describe('the clients of the person', () => {
  it('are absent from the PATH of a run, and the programs next to them are not', () => {
    const [mixed, plain, root] = [temp(), temp(), temp()];
    const program = (dir: string, name: string) => {
      const win = process.platform === 'win32';
      writeFileSync(join(dir, win ? `${name}.cmd` : name), win ? `@echo ${name}\r\n` : `#!/bin/sh\necho ${name}\n`, {
        mode: 0o755,
      });
    };
    for (const name of [...CLIENTS, 'tool']) program(mixed, name);
    program(plain, 'other');
    const base = { ...process.env };
    for (const name of Object.keys(base)) if (name.toUpperCase() === 'PATH') delete base[name];
    const { env } = isolatedEnv({ root, base: { ...base, PATH: [mixed, plain, ''].join(delimiter) } });
    const path = env['PATH'] ?? '';
    for (const name of CLIENTS) expect(findOnPath(name, path), name).toBeUndefined();
    expect(path.split(delimiter)).not.toContain(mixed);
    expect(path.split(delimiter)).toContain(plain);
    const tool = findOnPath('tool', path);
    expect(tool).toBeDefined();
    const run = spawnSync(`"${tool}"`, { shell: true, encoding: 'utf8' });
    expect(run.stdout.trim(), run.stderr).toBe('tool');
  });

  it.skipIf(process.platform === 'win32')('leave a neighbour that needs the files next to it working', () => {
    const [dir, root] = [temp(), temp()];
    writeFileSync(join(dir, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(dir, 'real.txt'), 'neighbour');
    writeFileSync(join(dir, "it's"), '#!/bin/sh\ncat "$(dirname "$0")/real.txt"; printf "[%s]" "$@"\n', {
      mode: 0o755,
    });
    const { env } = isolatedEnv({ root, base: { ...process.env, PATH: [dir, process.env['PATH']].join(delimiter) } });
    const run = spawnSync("it's", ['a b', '"c"'], { env, encoding: 'utf8' });
    expect(run.stdout, run.stderr).toBe('neighbour[a b]["c"]');
  });

  it('are not started on a project that is, or holds, a home directory', () => {
    const home = temp();
    mkdirSync(join(home, 'project'));
    for (const project of [home, join(home, '..')]) {
      const script = join(repo, 'scripts', 'host-sandbox.mjs');
      const run = spawnSync(process.execPath, [script, '--project', project, 'claude'], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        encoding: 'utf8',
      });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain('refused');
    }
  });

  it('are absent in this very run', () => {
    for (const name of CLIENTS) expect(findOnPath(name), name).toBeUndefined();
    expect(findOnPath('node') ?? findOnPath('pnpm')).toBeDefined();
  });
});

describe('scripts that start real host clients', () => {
  it('take a client from PATH only when it is a regular executable file', () => {
    const [directory, plain, good] = [temp(), temp(), temp()];
    mkdirSync(join(directory, 'codex'));
    writeFileSync(join(plain, 'codex'), '', { mode: 0o600 });
    writeFileSync(join(good, 'codex'), '', { mode: 0o700 });
    const path = (...dirs: string[]) => dirs.join(delimiter);
    expect(findOnPath('codex', directory)).toBeUndefined();
    // Windows has no execute bit: any regular file counts there.
    if (process.platform !== 'win32') {
      expect(findOnPath('codex', plain)).toBeUndefined();
      expect(findOnPath('codex', path(directory, plain, good))).toBe(join(good, 'codex'));
    }
  });

  /** A PATH with fakes of every client and package manager: each records its call. `bwrap` fails if present. */
  function fakes(bwrap: boolean) {
    const dir = temp();
    const calls = join(dir, 'calls');
    const names = ['claude', 'codex', 'devin', 'opencode', 'agy', 'npm', 'npx', 'pnpm', 'git'];
    for (const name of bwrap ? [...names, 'bwrap'] : names) {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\necho ${name} "$@" >> '${calls}'\nexit 1\n`);
      chmodSync(path, 0o755);
    }
    return { dir, calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '') };
  }
  const start = (script: string, path: string, env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [join(repo, script)], {
      encoding: 'utf8',
      env: { ...process.env, PATH: path, ...env },
      timeout: 60_000,
    });

  for (const script of ['scripts/verify-host-sessions.mjs', 'packages/cli/test/hosts.smoke.mjs']) {
    it(`${script} refuses without bubblewrap and starts nothing`, () => {
      const path = fakes(false);
      const run = start(script, path.dir);
      expect(run.status, run.stderr).toBe(1);
      expect(run.stderr).toContain('refused: bubblewrap is required');
      expect(path.calls()).toBe('');
    });

    it.skipIf(process.platform !== 'linux')(`${script} only probes a bubblewrap that does not work`, () => {
      const path = fakes(true);
      const run = start(script, path.dir);
      expect(run.status, run.stderr).toBe(1);
      expect(
        path
          .calls()
          .trim()
          .split('\n')
          .map((line) => line.split(' ')[0]),
      ).toEqual(['bwrap']);
      expect(path.calls().trim().endsWith(' true')).toBe(true);
    });
  }

  it('does not take an environment variable as proof of being sandboxed', () => {
    expect(() => assertInsideSandbox()).toThrow(/outside the bubblewrap sandbox/);
    for (const [script, env] of [
      ['scripts/verify-host-sessions.mjs', { FOKER_VERIFY_WORK: temp() }],
      ['packages/cli/test/hosts.smoke.mjs', { FOKER_SANDBOXED: '1' }],
    ] as const) {
      const path = fakes(false);
      const run = start(script, path.dir, env);
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('outside the bubblewrap sandbox');
      expect(path.calls()).toBe('');
    }
  });
});

describe.skipIf(process.platform !== 'linux')('a client installed as a link below an emptied directory', () => {
  /** `<dir>/bin/codex` -> `<dir>/lib/codex-real`, both under the temporary directory, which the sandbox empties. */
  function linked() {
    const dir = realpathSync(temp());
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'lib'));
    const target = join(dir, 'lib', 'codex-real');
    writeFileSync(target, '#!/bin/sh\nexit 7\n');
    chmodSync(target, 0o755);
    symlinkSync(target, join(dir, 'bin', 'codex'));
    return { dir, target, link: join(dir, 'bin', 'codex') };
  }

  it('is made again inside the sandbox', () => {
    const { dir, target, link } = linked();
    expect(findOnPath('codex', join(dir, 'bin'))).toBe(link);
    const flags = sandboxFlags({ binaries: [link], homes: [dir] }).join(' ');
    expect(flags).toContain(`--ro-bind ${target} ${target}`);
    expect(flags).toContain(`--symlink ${target} ${link}`);
  });

  // Real bubblewrap, where it works (not on the CI runners).
  const works = () => runInSandbox({ args: ['-e', ''] })?.status === 0;

  it('runs by name inside, and one missing inside fails instead of being skipped', (context) => {
    if (!works()) return context.skip();
    const { dir, link } = linked();
    const script = join(dir, 'call.cjs');
    writeFileSync(script, "process.exit(require('node:child_process').spawnSync('codex').status ?? 1);");
    const path = process.env['PATH'];
    try {
      // No directory with a real client: only the fake and the system tools.
      process.env['PATH'] = `${join(dir, 'bin')}:/usr/bin:/bin`;
      expect(runInSandbox({ args: [script], binaries: [link], readonly: [script] })?.status).toBe(7);
      // fkr070 was told `codex` is installed; inside this sandbox it is not.
      process.env['PATH'] = '/usr/bin:/bin';
      const project = join(dir, 'lib');
      const missing = runInSandbox({
        args: [join(repo, 'scripts', 'fkr070-prepare.mjs'), 'clients', project, 'codex'],
        readonly: [repo],
        writable: [[project, project]],
      });
      expect(missing?.status).toBe(1);
    } finally {
      process.env['PATH'] = path;
    }
  });
});

describe('the registry smoke statistics', () => {
  it('gives the median and the nearest-rank 95th percentile', () => {
    expect(summarize([3, 1, 2])).toEqual({ median: 2, p95: 3 });
    expect(summarize([4, 1, 3, 2])).toEqual({ median: 2.5, p95: 4 });
    expect(summarize(Array.from({ length: 20 }, (_, i) => i + 1))).toEqual({ median: 10.5, p95: 19 });
    expect(() => summarize([])).toThrow(/no values/);
  });

  it('refuses a repeat count that is not a positive integer, before touching the registry', () => {
    for (const repeat of ['0', '1.5', 'many']) {
      const run = spawnSync(
        process.execPath,
        [join(repo, 'scripts', 'smoke-registry-installer.mjs'), '1.0.0', '--repeat', repeat],
        { encoding: 'utf8' },
      );
      expect(run.status, repeat).toBe(2);
      expect(run.stderr).toContain('usage');
    }
  });
});
