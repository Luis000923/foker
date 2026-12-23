import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type IO, main } from '../src/main.js';

function io() {
  const out: string[] = [];
  const value: IO = {
    stdout: (t) => out.push(t),
    stderr: () => {},
    isTTY: false,
    prompt: async () => '',
    confirm: async () => false,
  };
  return { io: value, out };
}

describe('foker optimize', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'foker-optimize-'));
    await mkdir(join(root, 'public'));
    await writeFile(join(root, 'public/index.html'), '<html lang="en"><body><img src="a.png"></body></html>\n');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const run = async (...args: string[]) => {
    const { io: value, out } = io();
    const code = await main([...args, '--cwd', root], {}, value);
    return { code, text: out.join('') };
  };
  const data = (text: string) => (JSON.parse(text) as { data: Record<string, unknown> }).data;

  it('redacts passwords of the project in the report and in the stored baseline', async () => {
    const html =
      '<html lang="en"><body><img src="a.png" data-x="password=Zebra1234hidden"><input name="password=Zebra1234hidden">' +
      '<a href="postgres://u:Zebra1234hidden@h/db"></a></body></html>\n';
    await writeFile(join(root, 'public/index.html'), html);
    const report = await run('optimize', '--baseline', '--json');
    expect(report.text).toContain('[REDACTED]');
    expect(report.text).not.toContain('Zebra1234hidden');
    expect(await readFile(join(root, '.foker/performance/baseline.json'), 'utf8')).not.toContain('Zebra1234hidden');
  });

  it('exits 1 when thresholds fail, stores a baseline and compares against it', async () => {
    const first = await run('optimize', '--baseline', '--json');
    expect(first.code).toBe(1);
    expect(data(first.text)['schema']).toBe('foker.performance/1');
    await writeFile(
      join(root, 'public/index.html'),
      '<html lang="en"><head><title>T</title></head><body><img src="a.png" alt=""></body></html>\n',
    );
    const second = await run('optimize', '--compare');
    expect(second.code).toBe(0);
    expect(second.text).toContain('findings.error');
  });

  it('rejects unknown areas, --dry-run without --fix and --compare without baseline', async () => {
    for (const args of [['--area', 'nope'], ['--dry-run'], ['--compare']])
      expect((await run('optimize', ...args)).code).toBe(2);
    expect((await run('optimize', '--area', 'database')).code).toBe(0);
  });

  it('--dry-run writes nothing, whatever other flags are given (review 14)', async () => {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');
    await run('optimize', '--fix', '--dry-run', '--baseline', '--tasks');
    expect(existsSync(join(root, '.foker'))).toBe(false);
    expect(existsSync(join(root, 'foker'))).toBe(false);
  });

  it('autofoker --optimize analyses an existing project, saves a baseline and adds tasks', async () => {
    const result = await run('autofoker', '--optimize', '--json');
    expect(result.code).toBe(0);
    expect(existsSync(join(root, '.foker/performance/baseline.json'))).toBe(true);
    const tasks = data(result.text)['tasks'] as { added: { title: string }[] };
    expect(tasks.added.map((t) => t.title).join(' ')).toContain('PERF-A11Y-001');
    const status = await run('autofoker', '--status');
    expect(status.text).toContain('Performance (frontend)');
  });
});
