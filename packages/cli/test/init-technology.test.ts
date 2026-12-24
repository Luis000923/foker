import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { detectTechnology } from '@foker/autofoker';
import { findInterpreter } from '@foker/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { detectedChecks, RULES_TEMPLATE, rulesTemplate } from '../src/commands/init.js';
import { main } from '../src/main.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'init-technology-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
async function foker(root: string, ...args: string[]) {
  let out = '';
  const io = {
    stdout: (text: string) => {
      out += text;
    },
    stderr: () => {},
    isTTY: false,
  };
  const code = await main([args[0] ?? '', '--cwd', root, '--json', ...args.slice(1)], process.env, io);
  return { code, body: JSON.parse(out) };
}

describe('foker init in a project that is not Node', () => {
  it('writes rules, checks and skills for PHP, and no package.json', async () => {
    const root = fixture({ 'index.php': '<?php echo 1;' });
    const { code, body } = await foker(root, 'init', '--skip-spec', '--skip-attribution', '--targets', 'claude-code');
    expect(code).toBe(0);
    const rules = readFileSync(join(root, 'foker/rules.md'), 'utf8');
    expect(rules).toContain('- PHP:');
    expect(rules).not.toContain('TypeScript');
    expect(existsSync(join(root, 'package.json'))).toBe(false);
    expect(existsSync(join(root, '.claude/skills/react-component'))).toBe(false);
    expect(existsSync(join(root, '.claude/skills/secure-coding'))).toBe(true);
    const config = readFileSync(join(root, 'foker.config.yaml'), 'utf8');
    const php = await findInterpreter(root, ['php']);
    expect(config.includes('builtin: syntax')).toBe(php !== undefined);
    expect(body.warnings.some((w: { code: string }) => w.code === 'FKR-VAL-004')).toBe(php === undefined);
    expect((await foker(root, 'sync', '--check')).body.data.skills_not_applicable).toContain('ts-strict-change');
  });

  it('keeps every skill and the rules of the template in an empty folder', async () => {
    const root = fixture({});
    expect((await foker(root, 'init', '--skip-spec', '--skip-attribution', '--targets', 'claude-code')).code).toBe(0);
    expect(readFileSync(join(root, 'foker/rules.md'), 'utf8')).toBe(RULES_TEMPLATE);
    expect(existsSync(join(root, '.claude/skills/react-component'))).toBe(true);
  });

  it('leaves out a check whose program is missing, and says which', async () => {
    const root = fixture({ 'go.mod': 'module a\n\ngo 1.22\n', 'main.go': 'package main', 'a.py': 'print("x")' });
    const profile = await detectTechnology(root, { env: { PATH: '' } });
    const found = await detectedChecks(root, profile, { PATH: '' });
    expect(found.checks).toEqual({});
    expect(found.missing).toEqual(expect.arrayContaining(['go', 'python3']));
  });

  it('checks the scripts of a page without commands, and leaves a project with commands alone', async () => {
    const page = fixture({ 'index.html': '<script src="menu.js"></script>', 'menu.js': 'toggle();' });
    expect((await detectedChecks(page, await detectTechnology(page))).checks).toEqual({
      syntax: { builtin: 'syntax' },
    });
    const app = fixture({ 'package.json': '{"scripts":{"lint":"eslint ."}}', 'menu.js': 'toggle();' });
    expect((await detectedChecks(app, await detectTechnology(app))).checks).toEqual({});
  });

  it.skipIf(process.platform === 'win32')('compiles C# when there are no tests, and only then', async () => {
    const bin = fixture({ dotnet: '#!/bin/sh\n' });
    chmodSync(join(bin, 'dotnet'), 0o755);
    const env = { PATH: bin };
    const files = { 'Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk" />', 'A.cs': 'class A {}' };
    const plain = fixture(files);
    expect((await detectedChecks(plain, await detectTechnology(plain, { env }), env)).checks).toEqual({
      build: { run: ['dotnet', 'build'], timeout_s: 300 },
    });
    const tested = fixture({ ...files, 'Shop.Tests.csproj': '<Project Sdk="Microsoft.NET.Sdk" />' });
    expect(Object.keys((await detectedChecks(tested, await detectTechnology(tested, { env }), env)).checks)).toEqual([
      'test',
    ]);
  });

  it('writes the rules of every language in use', () => {
    const rules = rulesTemplate(new Set(['typescript', 'php']));
    expect(rules).toMatch(/Strict TypeScript[\s\S]*PHP:/);
    expect(rulesTemplate(new Set(['go']))).not.toMatch(/TypeScript|PHP/);
  });
});
