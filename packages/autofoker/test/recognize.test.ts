import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type ProjectRecognition, RECOGNITION_PATH, recognizeProject } from '../src/recognize.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'recognize-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const pkg = (data: object): string => JSON.stringify(data);
const tech = (result: ProjectRecognition, id: string) => result.technologies.find((item) => item.id === id);

describe('recognizeProject', () => {
  it('recognizes React + Vite + vitest as verifiable', async () => {
    const root = fixture({
      'package.json': pkg({
        scripts: { test: 'vitest run' },
        dependencies: { react: '^18' },
        devDependencies: { vite: '^5', vitest: '^1', typescript: '^5' },
      }),
      'pnpm-lock.yaml': '',
      'vite.config.ts': 'export default {};',
      'tsconfig.json': '{}',
      'src/main.tsx': 'export {};',
      'src/App.tsx': 'export {};',
      'README.md': '# app',
    });
    const result = await recognizeProject(root);
    expect(tech(result, 'react')).toMatchObject({ kind: 'framework', support: 'verifiable' });
    expect(tech(result, 'react')?.evidence).toEqual(['package.json:dependencies.react']);
    expect(tech(result, 'vite')?.kind).toBe('build');
    expect(result.tests).toEqual([{ framework: 'vitest', script: 'test' }]);
    expect(result.package_managers).toEqual(['pnpm']);
    expect(result.languages).toEqual([{ name: 'TypeScript', files: 3 }]);
    expect(result.entry_points).toContain('src/main.tsx');
    expect(result.configs).toEqual(expect.arrayContaining(['vite.config.ts', 'tsconfig.json']));
    expect(result.docs).toEqual(['README.md']);
    expect(result.modules).toEqual(['src']);
    expect(result.cached).toBe(false);
  });

  it.each([
    ['Next.js', { next: '14' }, 'next'],
    ['Astro', { astro: '4' }, 'astro'],
    ['Vue', { vue: '3' }, 'vue'],
    ['Angular', { '@angular/core': '17' }, 'angular'],
    ['Express', { express: '4' }, 'express'],
  ])('detects %s from dependencies only', async (_name, dependencies, id) => {
    const root = fixture({ 'package.json': pkg({ dependencies }), 'src/index.js': '' });
    const result = await recognizeProject(root);
    expect(tech(result, id)).toMatchObject({ kind: 'framework', support: 'mapped' });
  });

  it('recognizes NestJS with jest as verifiable', async () => {
    const root = fixture({
      'package.json': pkg({
        scripts: { test: 'jest' },
        dependencies: { '@nestjs/core': '10' },
        devDependencies: { jest: '29' },
      }),
      'nest-cli.json': '{}',
      'src/main.ts': '',
    });
    const result = await recognizeProject(root);
    expect(tech(result, 'nestjs')?.support).toBe('verifiable');
    expect(result.tests).toEqual([{ framework: 'jest', script: 'test' }]);
    expect(result.configs).toContain('nest-cli.json');
  });

  it('keeps Laravel at detected with a limitation and eloquent persistence', async () => {
    const root = fixture({
      'composer.json': pkg({ require: { 'laravel/framework': '^11' }, 'require-dev': { 'phpunit/phpunit': '^10' } }),
      artisan: '#!/usr/bin/env php',
      'database/migrations/001_users.php': '<?php',
      'app/Models/User.php': '<?php',
    });
    const result = await recognizeProject(root);
    expect(tech(result, 'laravel')).toMatchObject({
      support: 'detected',
      evidence: ['composer.json:require.laravel/framework'],
    });
    expect(result.persistence).toContain('eloquent');
    expect(result.package_managers).toContain('composer');
    expect(result.entry_points).toEqual(expect.arrayContaining(['artisan', 'app']));
    expect(result.tests).toEqual([{ framework: 'phpunit', script: null }]);
    expect(result.limitations.some((item) => item.startsWith('PHP detected'))).toBe(true);
  });

  it('keeps Python FastAPI + pytest at detected with a limitation', async () => {
    const root = fixture({
      'pyproject.toml':
        '[project]\nname = "svc"\ndependencies = ["fastapi>=0.100", "sqlalchemy"]\n[tool.pytest]\n# pytest\n',
      'app/main.py': '',
    });
    const result = await recognizeProject(root);
    expect(tech(result, 'fastapi')).toMatchObject({ support: 'detected', evidence: ['pyproject.toml:fastapi'] });
    expect(result.persistence).toContain('sqlalchemy');
    expect(result.package_managers).toEqual(['pip']);
    expect(result.limitations.some((item) => item.startsWith('Python detected'))).toBe(true);
  });

  it('does not report pip when poetry owns the pyproject', async () => {
    const root = fixture({ 'pyproject.toml': '[tool.poetry]\nname = "x"\n', 'poetry.lock': '' });
    expect((await recognizeProject(root)).package_managers).toEqual(['poetry']);
  });

  it('recognizes a Rust Cargo workspace as verifiable through cargo-test', async () => {
    const root = fixture({
      'Cargo.toml': '[workspace]\nmembers = ["crates/a", "crates/b"]\n\n[workspace.dependencies]\ntokio = "1"\n',
      'Cargo.lock': '',
      'crates/a/Cargo.toml': '[package]\nname = "a"\n[dependencies]\naxum = "0.7"\n',
      'crates/a/src/lib.rs': '',
      'crates/b/src/main.rs': '',
    });
    const result = await recognizeProject(root);
    expect(result.workspaces).toEqual([{ tool: 'cargo', members: ['crates/a', 'crates/b'] }]);
    expect(tech(result, 'rust')?.support).toBe('verifiable');
    expect(tech(result, 'axum')).toMatchObject({ kind: 'library', support: 'verifiable' });
    expect(tech(result, 'tokio')).toBeDefined();
    expect(result.tests).toEqual([{ framework: 'cargo-test', script: null }]);
    expect(result.modules).toEqual(expect.arrayContaining(['crates', 'crates/a', 'crates/b']));
    expect(result.package_managers).toEqual(['cargo']);
  });

  it('handles a hybrid package.json + Cargo.toml project', async () => {
    const root = fixture({
      'package.json': pkg({ dependencies: { express: '4' } }),
      'Cargo.toml': '[package]\nname = "native"\n',
      'src/index.js': '',
      'native/src/lib.rs': '',
    });
    const result = await recognizeProject(root);
    expect(tech(result, 'express')?.support).toBe('mapped');
    expect(tech(result, 'rust')?.support).toBe('verifiable');
    expect(result.package_managers).toEqual(['cargo']);
    expect(result.languages.map((item) => item.name).sort()).toEqual(['JavaScript', 'Rust']);
  });

  it('reads pnpm and package.json workspaces', async () => {
    const root = fixture({
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
      'package.json': pkg({ workspaces: ['packages/*'], packageManager: 'pnpm@9.0.0' }),
      'packages/core/src/index.ts': '',
      'packages/cli/src/index.ts': '',
    });
    const result = await recognizeProject(root);
    expect(result.workspaces).toEqual(
      expect.arrayContaining([
        { tool: 'pnpm', members: ['packages/*'] },
        { tool: 'npm', members: ['packages/*'] },
      ]),
    );
    expect(result.modules).toEqual(['packages', 'packages/cli', 'packages/core']);
    expect(result.package_managers).toEqual(['pnpm']);
  });

  it('lists sensitive files without opening them or leaking their content', async () => {
    const secret = 'sk-test-SYNTHETIC-123';
    const root = fixture({
      '.env': `API_KEY=${secret}\n`,
      'config/server.pem': secret,
      'package.json': pkg({ name: 'x' }),
      'src/index.ts': '',
    });
    const result = await recognizeProject(root);
    expect(result.sensitive_skipped).toEqual(expect.arrayContaining(['.env', 'config/server.pem']));
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(readFileSync(join(root, RECOGNITION_PATH), 'utf8')).not.toContain(secret);
  });

  it('reports no technology for a lone tsconfig.json', async () => {
    const root = fixture({ 'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx"}}' });
    const result = await recognizeProject(root);
    expect(result.technologies).toEqual([]);
    expect(result.configs).toEqual(['tsconfig.json']);
    expect(result.tests).toEqual([]);
  });

  it('hits the cache, then misses after package.json changes', async () => {
    const root = fixture({ 'package.json': pkg({ dependencies: { react: '18' } }) });
    const first = await recognizeProject(root);
    const second = await recognizeProject(root);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.fingerprint).toBe(first.fingerprint);
    writeFileSync(join(root, 'package.json'), pkg({ dependencies: { vue: '3' } }));
    const third = await recognizeProject(root);
    expect(third.cached).toBe(false);
    expect(third.fingerprint).not.toBe(first.fingerprint);
    expect(tech(third, 'vue')).toBeDefined();
    expect(tech(third, 'react')).toBeUndefined();
  });

  it('skips the cache when disabled and uses the injected clock', async () => {
    const root = fixture({ 'package.json': pkg({}) });
    const result = await recognizeProject(root, { cache: false, clock: () => 0 });
    expect(result.generated_at).toBe('1970-01-01T00:00:00.000Z');
    expect(() => readFileSync(join(root, RECOGNITION_PATH))).toThrow();
  });

  it('ignores and overwrites a corrupt cache', async () => {
    const root = fixture({ 'package.json': pkg({ dependencies: { express: '4' } }), [RECOGNITION_PATH]: '{not json' });
    const result = await recognizeProject(root);
    expect(result.cached).toBe(false);
    expect(JSON.parse(readFileSync(join(root, RECOGNITION_PATH), 'utf8')).fingerprint).toBe(result.fingerprint);
    expect((await recognizeProject(root)).cached).toBe(true);
  });

  it('reports git.present false outside a repository', async () => {
    const root = fixture({ 'package.json': pkg({}) });
    expect((await recognizeProject(root)).git).toEqual({ present: false, branch: null, head: null, dirty: 0 });
  });

  it('reads branch, head and dirty count from git without invalidating its own cache', async () => {
    const root = fixture({ 'package.json': pkg({}), 'src/index.ts': '' });
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(root, 'extra.txt'), 'x');
    const first = await recognizeProject(root);
    expect(first.git).toMatchObject({ present: true, branch: 'main', dirty: 1 });
    expect(first.git.head).toMatch(/^[0-9a-f]{40}$/);
    expect((await recognizeProject(root)).cached).toBe(true);
  });

  it('ignores a symlinked manifest', async () => {
    const outside = fixture({ 'package.json': pkg({ dependencies: { react: '18' } }) });
    const root = fixture({});
    symlinkSync(join(outside, 'package.json'), join(root, 'package.json'));
    const result = await recognizeProject(root);
    expect(result.technologies).toEqual([]);
  });
});
