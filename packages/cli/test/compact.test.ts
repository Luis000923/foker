import { chmod, mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { runCaveman } from '@foker/engine';
import { expect, it } from 'vitest';
import { main } from '../src/main.js';

const noisy = Buffer.from(
  `${Array.from({ length: 90 }, (_, i) => ` ✓ src/m${i}.test.ts (3 tests) ${i + 1}ms`).join('\n')}\nerror: broken\n`,
);
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'foker-cli-compact-'));
  const base = await mkdtemp(join(tmpdir(), 'foker-cli-compact-user-'));
  await writeFile(join(root, 'foker.config.yaml'), 'version: 1\n');
  const run = async (args: string[], input: Buffer = noisy, extra: { path?: string; yes?: boolean } = {}) => {
    let stdout = '';
    let stderr = '';
    const raw: Buffer[] = [];
    const env: NodeJS.ProcessEnv = { PATH: extra.path ?? '' };
    const code = await main(['compact', ...args, '--cwd', root], env, {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
      bytes: { read: async () => input, write: (d) => raw.push(Buffer.from(d)) },
      ...(extra.yes === undefined ? {} : { confirm: async () => extra.yes as boolean }),
      isTTY: extra.yes !== undefined,
      trustBaseDir: base,
    });
    return { code, stdout, stderr, raw: Buffer.concat(raw) };
  };
  return { root, base, run };
}

it('is off until the person chooses, and off gives the same bytes', async () => {
  const { root, run } = await setup();
  const binary = Buffer.from([0xff, 0xfe, 0, 1, 10]);
  for (const input of [noisy, binary, Buffer.alloc(0)]) {
    const r = await run([], input);
    expect(r.code).toBe(0);
    expect(r.raw.equals(input)).toBe(true);
    expect(r.stdout).toBe('');
  }
  expect(await readdir(root)).toEqual(['foker.config.yaml']);
  expect((await run(['mode', 'balanced'])).code).toBe(0);
  const on = await run([]);
  expect(on.stdout).toContain('error: broken');
  expect(on.stdout.length).toBeLessThan(noisy.length / 3);
  expect((await run([], binary)).raw.equals(binary)).toBe(true);
  await run(['mode', 'off']);
  expect((await run([])).raw.equals(noisy)).toBe(true);
});

it('refuses what it does not know and tells its numbers', async () => {
  const { run } = await setup();
  for (const args of [['mode', 'max'], ['--mode', 'max'], ['mode'], ['enable'], ['caveman']])
    expect((await run(args)).code).toBe(2);
  await run(['--mode', 'aggressive']);
  const status = JSON.parse((await run(['status', '--json'])).stdout).data;
  expect(status).toMatchObject({ mode: 'off', caveman: { state: 'not_installed' }, usage: { runs: 1, shortened: 1 } });
});

// The programs of this test are scripts with a shebang, which Windows cannot start without a shell.
it.skipIf(process.platform === 'win32')(
  'Caveman: a person turns it on, and another program in its place is not used',
  async () => {
    const { root, base, run } = await setup();
    const bin = await mkdtemp(join(tmpdir(), 'foker-fake-caveman-'));
    const program = join(bin, 'caveman-engine');
    const seen = join(bin, 'seen.json');
    const write = async (answer: string) => {
      await writeFile(
        program,
        `#!${process.execPath}\nconst fs=require('fs');\nif(process.argv[2]==='version'){console.log(JSON.stringify({version:'9.9.9',schema:'caveman.engine.version.v1',capabilities:['compress']}));process.exit(0)}\nconst text=fs.readFileSync(0,'utf8');\nfs.writeFileSync(process.env.CAVEMAN_CCR_DB,text);\nfs.writeFileSync(${JSON.stringify(seen)},JSON.stringify({env:process.env,argv:process.argv.slice(2),cwd:process.cwd()}));\n${answer}\n`,
      );
      await chmod(program, 0o755);
    };
    await write("console.log('error: broken')");
    await run(['mode', 'balanced']);

    expect((await run(['caveman', 'on'], noisy, { path: bin })).code).toBe(6);
    expect((await run(['caveman', 'on'], noisy, { path: bin, yes: false })).code).toBe(6);
    const used = async () => JSON.parse((await run(['--json'], noisy, { path: bin })).stdout).data;
    expect((await used()).method).toBe('noise');

    expect((await run(['caveman', 'on'], noisy, { path: bin, yes: true })).code).toBe(0);
    expect((await used()).method).toBe('external');
    const { env, argv, cwd } = JSON.parse(await readFile(seen, 'utf8'));
    expect(argv).toEqual(['compress', '--type', 'log']);
    expect(env).toMatchObject({ DO_NOT_TRACK: '1', CAVEMAN_TELEMETRY: '0' });
    expect(env.PATH).toBeUndefined();
    expect(env.HOME).toBe(env.CAVEMAN_HOME);
    // What it kept of the original is gone.
    await expect(stat(cwd)).rejects.toThrow();
    await expect(stat(env.CAVEMAN_CCR_DB)).rejects.toThrow();

    for (const bad of ["console.log('fine')", 'process.exit(3)', 'process.stdout.write(Buffer.from([255]))']) {
      await write(bad);
      // Another program: not used until the person says so.
      expect((await used()).external_rejected).toBeUndefined();
      await run(['caveman', 'on'], noisy, { path: bin, yes: true });
      const r = await used();
      expect(r.method).toBe('noise');
      expect(r.external_rejected).toBeTruthy();
      expect(r.text).toContain('error: broken');
    }

    // The file that runs is the one that was checked, whatever happens to its path, and old leftovers go away.
    await expect(runCaveman({ path: program, sha256: 'other', version: '', approved_at: '' }, 'x')).rejects.toThrow(
      /changed/,
    );
    const old = await mkdtemp(join(tmpdir(), 'foker-caveman-'));
    await utimes(old, 1, 1);
    await used();
    await expect(stat(old)).rejects.toThrow();

    await run(['caveman', 'off'], noisy, { path: bin });
    expect(await readdir(join(base, 'foker'))).toEqual([]);
    // One that the project brings, or that a relative path finds, is not a candidate.
    await mkdir(join(root, 'bin'));
    await writeFile(join(root, 'bin/caveman-engine'), '#!/bin/sh\n', { mode: 0o755 });
    const path = [join(root, 'bin'), '.', 'bin'].join(delimiter);
    expect((await run(['caveman', 'on'], noisy, { path, yes: true })).code).not.toBe(0);
  },
);
