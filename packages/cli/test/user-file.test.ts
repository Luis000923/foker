import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/main.js';

const VALUE = 'plainpass-zebra-42';
let base: string;
let root: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'foker-user-file-'));
  root = join(base, 'project');
  for (const dir of ['project/secrets', 'project/pkg', 'other/secrets'])
    mkdirSync(join(base, dir), { recursive: true });
  for (const file of ['project/.env', 'project/pkg/.env', 'project/secrets/token.txt', 'other/.env', 'other/secrets/a'])
    writeFileSync(join(base, file), `DB_PASS=${VALUE}\n`);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

async function cli(args: string[]) {
  let out = '';
  const write = (s: string) => {
    out += s;
  };
  const code = await main([...args, '--cwd', root], {}, { isTTY: false, stdout: write, stderr: write });
  return { code, out };
}

describe('files named on the command line', () => {
  const inputs: [string, (file: string) => string[]][] = [
    ['prompt --file', (f) => ['prompt', '--file', f, '--json']],
    ['autofoker --tasks-file', (f) => ['autofoker', '--tasks-file', f, '--scope', 'src/**', '--json']],
    ['autofoker --answers', (f) => ['autofoker', '--plan', '--answers', f, '--json']],
    ['spec --answers', (f) => ['spec', '--answers', f, '--json']],
    ['git-sanitizer test --path', (f) => ['git-sanitizer', 'test', '--path', f, '--json']],
    ['budget import', (f) => ['budget', 'import', f, '--json']],
  ];
  it.each(inputs)('%s refuses secret paths before it reads them', async (_, args) => {
    const paths = ['.env', './pkg/../.env', 'pkg/.env', 'secrets/token.txt', '../other/.env', '../other/secrets/a'];
    for (const path of [...paths, join(root, '.env')]) {
      const result = await cli(args(path));
      expect(result.out, path).toContain('FKR-POL-001');
      expect(result.code, path).not.toBe(0);
      expect(result.out, path).not.toContain(VALUE);
    }
  });

  it.skipIf(process.platform === 'win32')('a link does not hide a secret path', async () => {
    symlinkSync(join(root, 'secrets'), join(root, 'docs'));
    symlinkSync(join(root, '.env'), join(root, 'tasks.yaml'));
    for (const args of [
      ['prompt', '--file', 'docs/token.txt'],
      ['autofoker', '--tasks-file', 'tasks.yaml', '--scope', 'src/**'],
    ])
      expect((await cli(args)).out).toContain('FKR-POL-001');
  });

  it('applies the globs of the project in a folder below its root', async () => {
    writeFileSync(join(root, 'foker.config.yaml'), 'version: 1\npolicy:\n  secret_globs: ["vault/**"]\n');
    mkdirSync(join(root, 'vault'));
    writeFileSync(join(root, 'vault/a.json'), `{"idea":"${VALUE}"}`);
    root = join(root, 'vault');
    const result = await cli(['spec', '--answers', 'a.json']);
    expect(result.out).toContain('FKR-POL-001');
  });

  it('a project that lives under a folder called secrets still reads its own files', async () => {
    root = join(base, 'other/secrets/app');
    mkdirSync(root);
    writeFileSync(join(root, 'request.txt'), 'Add a page');
    expect((await cli(['prompt', '--file', 'request.txt'])).code).toBe(0);
  });
});
