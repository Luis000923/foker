import { mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  expect(status).toMatchObject({ mode: 'off', usage: { runs: 1, shortened: 1 } });
});

it('no choice of an older version makes it run a program', async () => {
  const { root, base, run } = await setup();
  const bin = await mkdtemp(join(tmpdir(), 'foker-old-engine-'));
  const ran = join(bin, 'ran');
  await writeFile(join(bin, 'caveman-engine'), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
  const old = JSON.stringify({ path: join(bin, 'caveman-engine'), sha256: 'x', version: '1', approved_at: '' });
  await mkdir(join(base, 'foker'), { recursive: true });
  await writeFile(join(base, 'foker', 'caveman.json'), old);
  await mkdir(join(root, '.foker'));
  await writeFile(join(root, '.foker/personal.json'), '{"compact":"aggressive","caveman":true}');
  for (const args of [[], ['status'], ['--mode', 'adaptive']])
    expect((await run(args, noisy, { path: bin, yes: true })).code).toBe(0);
  expect((await run(['caveman', 'on'], noisy, { path: bin, yes: true })).code).toBe(2);
  await expect(stat(ran)).rejects.toThrow();
});

it('keeps logs for as long as the person says, and none is deleted before', async () => {
  const { root, run } = await setup();
  await run(['--mode', 'balanced']);
  await run(['--mode', 'balanced']);
  const log = join(root, '.foker/logs/LOG-0001.log');
  await utimes(log, 1, 1);
  await run(['--mode', 'balanced']);
  await stat(log);
  expect(await readFile(join(root, '.foker/logs/.gitignore'), 'utf8')).toBe('*\n');
  for (const bad of ['0', '-1', 'x', '4000']) expect((await run(['keep', bad])).code).toBe(2);
  const kept = await run(['keep', '30', '--json']);
  expect(JSON.parse(kept.stdout).data).toEqual({ log_days: 30, removed: ['LOG-0001'] });
  await expect(stat(log)).rejects.toThrow();
  await stat(join(root, '.foker/logs/LOG-0002.log'));
  await utimes(join(root, '.foker/logs/LOG-0002.log'), 1, 1);
  await run(['--mode', 'balanced']);
  await expect(stat(join(root, '.foker/logs/LOG-0002.log'))).rejects.toThrow();
  expect(JSON.parse((await run(['keep', 'always', '--json'])).stdout).data).toEqual({ log_days: null, removed: [] });
});
