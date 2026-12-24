// Regression tests for the isolation of tests and smoke scripts (docs/development.md). Everything "real" here is a
// fake home inside the run directory, and every secret is synthetic.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  assertInsideSandbox,
  assertIsolated,
  createTripwire,
  isolatedEnv,
  realHome,
  realHomes,
  reportTripwire,
  tripwireStrict,
} from '../../../scripts/lib/isolation.mjs';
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

describe('scripts that start real host clients', () => {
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
