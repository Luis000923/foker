import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import module from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// Start-up cost guard: informational and usage paths must not load the engine, policy, autofoker, integrations,
// devcmd, schema validators, ajv or yaml. The child records every module URL through a resolve/load hook.
const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'foker-startup-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const hook = join(scratch, 'record.mjs');
writeFileSync(
  hook,
  `import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const seen = [];
registerHooks({ load(url, context, next) { seen.push(url); return next(url, context); } });
process.on('exit', () => writeFileSync(process.env.FOKER_TEST_MODULES, seen.join('\\n')));
`,
);

const forbidden = [
  'packages/engine/',
  'packages/autofoker/',
  'packages/integrations/',
  'packages/devcmd/',
  'packages/policy/',
  'packages/schemas/dist/validate',
  '/ajv/',
  '/yaml/',
];

function loaded(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const out = join(scratch, `modules-${args.join('_').replace(/\W/g, '')}.txt`);
  const run = spawnSync(process.execPath, ['--import', hook, bin, ...args], {
    encoding: 'utf8',
    input: '',
    env: { ...process.env, CI: '', NO_COLOR: '1', FOKER_TEST_MODULES: out, ...extraEnv },
    timeout: 60_000,
  });
  const urls = readFileSync(out, 'utf8').split('\n').filter(Boolean);
  return { code: run.status, stdout: run.stdout, urls: urls.map((u) => u.split(sep).join('/')) };
}

describe.skipIf(typeof module.registerHooks !== 'function')('lazy start-up', () => {
  it('has a compiled CLI', () => {
    expect(existsSync(bin), 'run `pnpm build` first').toBe(true);
  });

  it.each([['--version'], ['--help'], ['task', '--help'], ['exec', '--help'], []])(
    'foker %s loads none of the heavy packages',
    (...args) => {
      const run = loaded(args);
      expect(run.code).toBe(0);
      expect(run.stdout.length).toBeGreaterThan(0);
      expect(run.urls.filter((u) => forbidden.some((f) => u.includes(f)))).toEqual([]);
    },
  );

  it('a real command still loads its own implementation', () => {
    const run = loaded(['language', '--help']);
    expect(run.code).toBe(0);
    const commandRun = loaded(['doctor', '--json', '--cwd', scratch]);
    expect(commandRun.urls.some((u) => u.includes('packages/engine/'))).toBe(true);
  });

  it('foker exec without a token budget loads neither autofoker nor the engine barrel, and enforces trust', () => {
    const project = join(scratch, 'exec-project');
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, 'foker.config.yaml'),
      'version: 1\nvalidation:\n  profiles:\n    default: { checks: [noop] }\n  checks:\n    noop: { run: [node, -e, "0"] }\n',
    );
    // An empty trust store: the check must be refused (FKR-POL-010), whatever is loaded lazily.
    const run = loaded(['exec', 'noop', '--json', '--cwd', project], { XDG_CONFIG_HOME: join(scratch, 'xdg-empty') });
    expect(run.code).not.toBe(0);
    expect(JSON.parse(run.stdout).errors[0].code).toBe('FKR-POL-010');
    expect(run.urls.some((u) => u.includes('packages/engine/dist/exec/index.js'))).toBe(true);
    // No .foker/budget/state.json: the adaptive plan is null, so @foker/autofoker (and the engine barrel it
    // needs) must not load; the runtime Ajv compiler never does (precompiled validators).
    expect(run.urls.filter((u) => u.includes('packages/autofoker/'))).toEqual([]);
    expect(run.urls.filter((u) => /packages\/engine\/dist\/index\.js$/.test(u))).toEqual([]);
    expect(run.urls.filter((u) => /\/ajv\/dist\/(2020|core|compile\/index)\.js$/.test(u))).toEqual([]);
  });
});
