import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
    expect(result.tests).toEqual([
      {
        framework: 'vitest',
        script: 'test',
        status: 'configured',
        evidence: ['package.json:scripts.test', 'package.json:devDependencies.vitest'],
        verified: false,
      },
    ]);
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
    expect(result.tests).toEqual([
      {
        framework: 'jest',
        script: 'test',
        status: 'configured',
        evidence: ['package.json:scripts.test', 'package.json:devDependencies.jest'],
        verified: false,
      },
    ]);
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
    expect(result.tests).toEqual([
      {
        framework: 'phpunit',
        script: null,
        status: 'detected',
        evidence: ['composer.json:require-dev.phpunit/phpunit'],
        verified: false,
      },
    ]);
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
    expect(result.tests).toEqual([
      {
        framework: 'cargo-test',
        script: null,
        status: 'detected',
        evidence: ['Cargo.toml', 'crates/a/Cargo.toml'],
        verified: false,
      },
    ]);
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

describe('node:test recognition', () => {
  const importLine = "import test from 'node:test';\n";
  const nodeTest = (result: ProjectRecognition) => result.tests.find((item) => item.framework === 'node-test');

  it('recognizes plain `node --test` as configured and never verified', async () => {
    const root = fixture({
      'package.json': pkg({ scripts: { test: 'node --test' } }),
      'test/cart.test.js': importLine,
    });
    const result = await recognizeProject(root);
    expect(nodeTest(result)).toEqual({
      framework: 'node-test',
      script: 'test',
      status: 'configured',
      evidence: ['package.json:scripts.test', 'test/cart.test.js'],
      verified: false,
    });
  });

  it.each([
    'node --test test/',
    "node --test 'src/**/*.test.ts'",
    'node --test --test-reporter=spec',
    'node --test-reporter spec --test',
    'node --experimental-test-coverage --test',
    'node --import tsx --test',
    'node --loader x --test',
    'node --watch --test',
    'node --test-only --test',
    'node --test-name-pattern=x --test',
    'NODE_OPTIONS=--no-warnings node --test',
    'cross-env A=1 node --test',
    'npx node --test',
    'npm exec -- node --test',
    'pnpm exec node --test',
    'yarn node --test',
    'bunx node --test',
    'npm run build && node --test',
    'echo a || node --test',
    'echo a; node --test',
    'echo a | node --test',
  ])('counts script %s', async (command) => {
    const result = await recognizeProject(fixture({ 'package.json': pkg({ scripts: { check: command } }) }));
    expect(nodeTest(result)).toMatchObject({ script: 'check', status: 'configured' });
  });

  it.each([
    'npm run node --test',
    'pnpm run node --test',
    'yarn run node --test',
    'npm test',
    'nodemon --test',
    'node-dev --test',
    'node app.js --test',
    'echo "node --test"',
    'node --test-only',
  ])('does not count script %s', async (command) => {
    const result = await recognizeProject(fixture({ 'package.json': pkg({ scripts: { test: command } }) }));
    expect(nodeTest(result)).toBeUndefined();
  });

  it('sees TypeScript test files only when a TS loader is evident', async () => {
    const files = { 'src/cart.test.ts': importLine };
    const plain = await recognizeProject(
      fixture({ ...files, 'package.json': pkg({ scripts: { test: 'node --test' } }) }),
    );
    expect(nodeTest(plain)?.evidence).toEqual(['package.json:scripts.test']);
    const tsx = await recognizeProject(
      fixture({ ...files, 'package.json': pkg({ scripts: { test: "node --import tsx --test 'src/**/*.test.ts'" } }) }),
    );
    expect(nodeTest(tsx)?.evidence).toEqual(['package.json:scripts.test', 'src/cart.test.ts']);
    const strip = await recognizeProject(
      fixture({ ...files, 'package.json': pkg({ scripts: { test: 'node --experimental-strip-types --test' } }) }),
    );
    expect(nodeTest(strip)?.evidence).toContain('src/cart.test.ts');
  });

  it('recognizes a workspace member that uses node:test', async () => {
    const root = fixture({
      'package.json': pkg({ workspaces: ['packages/*'] }),
      'packages/a/package.json': pkg({ scripts: { test: 'node --test' } }),
      'packages/a/test/a.js': importLine,
    });
    expect(nodeTest(await recognizeProject(root))).toMatchObject({
      script: 'test',
      status: 'configured',
      evidence: ['packages/a/package.json:scripts.test', 'packages/a/test/a.js'],
    });
  });

  it('reports Node default test file names without a script as detected', async () => {
    const root = fixture({
      'package.json': pkg({}),
      'lib/util.test.mjs': 'export {};\n',
      'lib/other-test.js': 'export {};\n',
      'lib/plain.js': 'export {};\n',
    });
    expect(nodeTest(await recognizeProject(root))).toEqual({
      framework: 'node-test',
      script: null,
      status: 'detected',
      evidence: ['lib/other-test.js', 'lib/util.test.mjs'],
      verified: false,
    });
  });

  it('does not report node-test for test files when another JS framework is present', async () => {
    const dep = await recognizeProject(
      fixture({ 'package.json': pkg({ devDependencies: { vitest: '^1' } }), 'src/a.test.js': 'export {};\n' }),
    );
    expect(nodeTest(dep)).toBeUndefined();
    const ava = await recognizeProject(
      fixture({ 'package.json': pkg({ devDependencies: { ava: '^6' } }), 'src/a.test.js': 'export {};\n' }),
    );
    expect(nodeTest(ava)).toBeUndefined();
    const script = await recognizeProject(
      fixture({ 'package.json': pkg({ scripts: { test: 'jest' } }), 'src/a.test.js': 'export {};\n' }),
    );
    expect(nodeTest(script)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('opens no test file: an unreadable one still yields detected', async () => {
    const root = fixture({ 'package.json': pkg({}), 'test/locked.js': "import 'node:test';\n" });
    chmodSync(join(root, 'test/locked.js'), 0o000);
    const result = await recognizeProject(root);
    expect(nodeTest(result)).toMatchObject({ status: 'detected', evidence: ['test/locked.js'] });
  });

  it('keeps vitest and node:test side by side', async () => {
    const root = fixture({
      'package.json': pkg({
        scripts: { test: 'vitest run', 'test:node': 'node --test' },
        devDependencies: { vitest: '^1' },
      }),
    });
    const result = await recognizeProject(root);
    expect(result.tests.map((item) => [item.framework, item.script, item.status])).toEqual([
      ['vitest', 'test', 'configured'],
      ['node-test', 'test:node', 'configured'],
    ]);
  });

  it('marks node-test as a JS test runner for the verifiable level', async () => {
    const root = fixture({
      'package.json': pkg({ scripts: { test: 'node --test' }, dependencies: { express: '^4' } }),
    });
    expect(tech(await recognizeProject(root), 'express')?.support).toBe('verifiable');
  });

  it('never executes the script and finds the runner in a chained command', async () => {
    const root = fixture({ 'package.json': pkg({ scripts: { test: 'node --test && touch PWNED' } }) });
    const result = await recognizeProject(root);
    expect(nodeTest(result)).toMatchObject({ script: 'test', status: 'configured' });
    expect(existsSync(join(root, 'PWNED'))).toBe(false);
  });

  it('tokenizes a 200 KB scripts value in linear time', async () => {
    const command = `${'echo a && '.repeat(20000)}node --test`;
    const root = fixture({ 'package.json': pkg({ scripts: { test: command, other: `${'a '.repeat(100000)}` } }) });
    const started = performance.now();
    const result = await recognizeProject(root);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(nodeTest(result)?.script).toBe('test');
  });

  it('loads old cached data without the new fields', async () => {
    const root = fixture({ 'package.json': pkg({ scripts: { test: 'vitest run' } }) });
    const first = await recognizeProject(root);
    const path = join(root, RECOGNITION_PATH);
    const old = JSON.parse(readFileSync(path, 'utf8'));
    old.tests = [{ framework: 'vitest', script: 'test' }];
    writeFileSync(path, JSON.stringify(old));
    const second = await recognizeProject(root);
    expect(second.cached).toBe(true);
    expect(second.tests[0]).toMatchObject({ status: 'configured', verified: false, evidence: [] });
    expect(first.tests[0]?.verified).toBe(false);
  });
});

describe('framework script invocation', () => {
  const find = (result: ProjectRecognition, framework: string) => result.tests.find((t) => t.framework === framework);

  it.each([
    ['vitest run', 'vitest'],
    ['npx jest --ci', 'jest'],
    ['pnpm exec vitest', 'vitest'],
    ['playwright test', 'playwright'],
    ['CI=1 cross-env A=1 ./node_modules/.bin/mocha', 'mocha'],
    ['cypress run', 'cypress'],
    ['npx vitest run', 'vitest'],
    ['pnpm vitest', 'vitest'],
    ['yarn jest', 'jest'],
  ])('script %s configures %s', async (command, framework) => {
    const result = await recognizeProject(fixture({ 'package.json': pkg({ scripts: { t: command } }) }));
    expect(find(result, framework)).toMatchObject({ script: 't', status: 'configured' });
  });

  it.each([
    ['echo vitest', 'vitest'],
    ['node scripts/check-jest.js', 'jest'],
    ['cat jest.config.js', 'jest'],
    ['playwright install', 'playwright'],
    ['yarn run vitest', 'vitest'],
    ['npm run vitest', 'vitest'],
    ['pnpm run jest', 'jest'],
  ])('script %s does not configure %s; the dependency only detects it', async (command, framework) => {
    const result = await recognizeProject(
      fixture({ 'package.json': pkg({ scripts: { t: command }, devDependencies: { [framework]: '^1' } }) }),
    );
    expect(find(result, framework)).toMatchObject({ script: null, status: 'detected' });
    const alone = await recognizeProject(fixture({ 'package.json': pkg({ scripts: { t: command } }) }));
    expect(find(alone, framework)).toBeUndefined();
  });
});
