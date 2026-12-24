import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { unifiedDiff } from '../src/performance/diff.js';
import { applyFixes, FIXES_DIR, restoreFixes } from '../src/performance/fix.js';
import { dockerignore, removeDependency } from '../src/performance/fixers.js';
import { fixPerformance, restorePerformance, runPerformance } from '../src/performance/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'pipe' });

function project(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'perf-fix-'));
  dirs.push(root);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const [path, content] of Object.entries(files)) write(path, content);
  const save = () => {
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'base', '--allow-empty');
  };
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  save();
  return { root, write, save, read: (path: string) => readFileSync(join(root, path), 'utf8') };
}

const fix = async (root: string, request: Parameters<typeof fixPerformance>[2] = {}) =>
  fixPerformance(root, await runPerformance(root), request);

const LANG = 'version: 1\nperformance:\n  lang: es\n';
const PAGE =
  '<!doctype html>\n<html>\n  <head>\n    <title>T</title>\n  </head>\n  <body>\n    <a href="https://example.com" target="_blank">x</a>\n  </body>\n</html>\n';
const META_VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">';

describe('markup fixers', () => {
  it('--fix applies only safe ones and lists the others with the way to select them', async () => {
    const p = project({ 'foker.config.yaml': LANG, 'index.html': PAGE });
    const result = await fix(p.root);
    expect(result.applied.map((f) => [f.id, f.class])).toEqual([
      ['PERF-SEO-003', 'safe'],
      ['PERF-FE-010', 'safe'],
    ]);
    expect(result.skipped.find((s) => s.id === 'PERF-SEO-005')?.reason).toContain('--only PERF-SEO-005');
    expect(p.read('index.html')).toBe(
      PAGE.replace('<html>', '<html lang="es">').replace('<a href', '<a rel="noopener" href'),
    );
    p.save();
    expect((await fix(p.root)).applied).toEqual([]);
  });

  it('adds charset before viewport when selected, keeping indentation, and is idempotent', async () => {
    const p = project({ 'index.html': PAGE });
    const only = ['PERF-SEO-005', 'PERF-SEO-007'];
    const result = await fix(p.root, { only });
    expect(result.applied.map((f) => f.id)).toEqual(['PERF-SEO-007', 'PERF-SEO-005']);
    expect(p.read('index.html')).toBe(
      PAGE.replace('<head>\n', `<head>\n    <meta charset="utf-8">\n    ${META_VIEWPORT}\n`),
    );
    p.save();
    expect((await fix(p.root, { only })).applied).toEqual([]);
  });

  it('keeps CRLF line endings and a byte order mark', async () => {
    const page = `\uFEFF${PAGE.replaceAll('\n', '\r\n')}`;
    const p = project({ 'foker.config.yaml': LANG, 'index.html': page });
    await fix(p.root, { only: ['PERF-SEO-003', 'PERF-SEO-007'] });
    expect(p.read('index.html')).toBe(
      page.replace('<html>', '<html lang="es">').replace('<head>\r\n', '<head>\r\n    <meta charset="utf-8">\r\n'),
    );
    await restorePerformance(p.root);
    expect(p.read('index.html')).toBe(page);
  });

  it('refuses templates, pages without head and links that already say something', async () => {
    const p = project({
      'foker.config.yaml': LANG,
      'template.html': '<html><head></head><body>{{ x }}<a href="/" target="_blank">x</a></body></html>\n',
      'nohead.html': '<html lang="en"><body></body></html>\n',
      'rel.html':
        '<html lang="en"><head></head><body><a href="/" target="_blank" rel="author">x</a>' +
        '<a href="/" target="_blank" rel="opener">y</a><!-- <a href="/" target="_blank"> --></body></html>\n',
    });
    const result = await fix(p.root, { only: ['PERF-SEO-003', 'PERF-FE-010', 'PERF-SEO-005'] });
    expect(result.applied.map((f) => `${f.id} ${f.path}`)).toEqual(['PERF-SEO-005 rel.html']);
    expect(result.skipped.map((s) => s.path)).toContain('nohead.html');
    expect(result.skipped.map((s) => s.path)).toContain('template.html');
    expect(p.read('rel.html')).toContain('rel="author"');
  });

  it('never edits protected, secret-bearing, untracked or linked files', async () => {
    const p = project({
      'foker.config.yaml': `${LANG}policy:\n  protected_paths: ["locked.html"]\n`,
      'locked.html': PAGE,
      'token.html': PAGE.replace('<title>T</title>', `<title>AKIA${'Q3ZT7XK9PL2MNB4V'}</title>`),
      '.gitignore': 'ignored.html\n',
    });
    symlinkSync('locked.html', join(p.root, 'link.html'));
    p.save();
    p.write('.git/info/exclude', 'local.html\n');
    p.write('ignored.html', PAGE);
    p.write('local.html', PAGE);
    const result = await fix(p.root);
    expect(result.applied).toEqual([]);
    expect(existsSync(join(p.root, FIXES_DIR))).toBe(false);
    expect(result.skipped.map((s) => s.path)).toContain('token.html');
  });

  it('--dry-run shows a unified diff per file and writes nothing', async () => {
    const p = project({ 'foker.config.yaml': LANG, 'index.html': PAGE });
    const result = await fix(p.root, { dryRun: true });
    expect(result.diffs).toHaveLength(1);
    expect(result.diffs[0]?.diff).toContain('--- a/index.html\n+++ b/index.html\n@@ -1,');
    expect(result.diffs[0]?.diff).toContain('-<html>\n+<html lang="es">');
    expect(p.read('index.html')).toBe(PAGE);
    expect(existsSync(join(p.root, '.foker'))).toBe(false);
  });

  it('rejects an id without a fixer', async () => {
    const p = project({ 'index.html': PAGE });
    await expect(fix(p.root, { only: ['PERF-A11Y-001'] })).rejects.toThrow(/no fixer/);
  });
});

describe('.dockerignore', () => {
  const DOCKERFILE = 'FROM node:22-slim\nCOPY . .\nRUN npm ci\n';

  it('is created only when selected, and restoring removes it', async () => {
    const p = project({ Dockerfile: DOCKERFILE });
    expect((await fix(p.root)).applied).toEqual([]);
    const result = await fix(p.root, { only: ['PERF-INF-003'] });
    expect(result.applied.map((f) => f.path)).toEqual(['.dockerignore']);
    expect(p.read('.dockerignore')).toBe('.git\n.env\n.env.*\nnode_modules\nnpm-debug.log\n');
    p.save();
    expect((await fix(p.root, { only: ['PERF-INF-003'] })).applied).toEqual([]);
    expect((await restorePerformance(p.root)).restored).toEqual(['.dockerignore']);
    expect(existsSync(join(p.root, '.dockerignore'))).toBe(false);
  });

  it('excludes only what the Dockerfile cannot need', () => {
    expect(dockerignore('FROM x\nCOPY . .\nRUN git rev-parse HEAD\n')).toMatchObject({ content: '.env\n.env.*\n' });
    for (const line of ['COPY node_modules ./node_modules', 'COPY .git .git', 'ADD .env /app/'])
      expect(dockerignore(`FROM x\n${line}\n`)).toHaveProperty('refused');
  });
});

describe('unused dependencies', () => {
  const manifest = (extra: Record<string, unknown> = {}) =>
    `${JSON.stringify({ name: 'a', dependencies: { 'left-pad': '1.0.0', used: '1.0.0' }, ...extra }, null, 4)}\n`;
  const installed = (name: string, more: Record<string, unknown> = {}) => ({
    [`node_modules/${name}/package.json`]: JSON.stringify({ name, ...more }),
  });
  const base = (extra: Record<string, string> = {}, pkg = manifest()) => ({
    '.gitignore': 'node_modules\n',
    'package.json': pkg,
    'index.js': "require('used');\n",
    ...installed('left-pad'),
    ...installed('used'),
    ...extra,
  });
  const remove = async (files: Record<string, string>) => {
    const p = project(files);
    return { p, result: await fix(p.root, { only: ['PERF-DEP-001'] }) };
  };

  it('removes it keeping format and order, names the install command and restores', async () => {
    const { p, result } = await remove(base({ 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }));
    expect(result.applied).toMatchObject([{ path: 'package.json', change: '- left-pad', class: 'review' }]);
    expect(result.install).toBe('pnpm install');
    expect(p.read('package.json')).toBe(manifest().replace('        "left-pad": "1.0.0",\n', ''));
    await restorePerformance(p.root);
    expect(p.read('package.json')).toBe(manifest());
  });

  it('reads installed manifests through the links of a pnpm layout', async () => {
    const stored = 'node_modules/.pnpm/store/node_modules';
    const p = project({
      '.gitignore': 'node_modules\n',
      'package.json': manifest(),
      'index.js': "require('used');\n",
      [`${stored}/left-pad/package.json`]: '{"name":"left-pad"}',
      ...installed('used'),
    });
    symlinkSync('.pnpm/store/node_modules/left-pad', join(p.root, 'node_modules/left-pad'), 'junction');
    expect((await fix(p.root, { only: ['PERF-DEP-001'] })).applied).toHaveLength(1);
  });

  it('plain --fix never removes a dependency', async () => {
    const p = project(base());
    expect((await fix(p.root)).applied).toEqual([]);
    expect(p.read('package.json')).toBe(manifest());
  });

  const excluding = 'version: 1\nperformance:\n  exclude: [ex/**]\n';
  it.each([
    ['it installs a command', installed('left-pad', { bin: { lp: 'x.js' } })],
    ['another package needs it as a peer', installed('used', { peerDependencies: { 'left-pad': '*' } })],
    ['a module is loaded by a computed name', { 'load.js': 'module.exports = (n) => require(n);\n' }],
    ['a file the analysis does not parse mentions it', { 'tool.py': '# left-pad\n' }],
    ['an excluded file mentions it', { 'ex/a.js': "require('left-pad');\n", 'foker.config.yaml': excluding }],
  ])('refuses when %s', async (_why, extra) => {
    const { p, result } = await remove(base(extra as Record<string, string>));
    expect(result.applied).toEqual([]);
    expect(p.read('package.json')).toBe(manifest());
  });

  it('refuses what is not installed, a workspace root and a plugin named by convention', async () => {
    const missing = await remove({ 'package.json': manifest(), 'index.js': "require('used');\n" });
    expect(missing.result.skipped[0]?.reason).toContain('not installed');
    const workspace = await remove(
      base({ 'packages/b/package.json': '{"name":"b"}' }, manifest({ workspaces: ['packages/*'] })),
    );
    expect(workspace.result.applied).toEqual([]);
    const plugin = `${JSON.stringify({ name: 'a', devDependencies: { 'some-loader': '1' } })}\n`;
    const convention = await remove({ 'package.json': plugin });
    expect(convention.result.applied).toEqual([]);
    expect(convention.result.skipped[0]?.reason).toContain('convention');
  });

  it('edits the last, the only and a one-line member', () => {
    const run = (text: string) => removeDependency(text, 'x');
    expect(run('{\n  "dependencies": {\n    "a": "1",\n    "x": "1"\n  }\n}\n')).toMatchObject({
      content: '{\n  "dependencies": {\n    "a": "1"\n  }\n}\n',
    });
    expect(run('{"dependencies":{"x":"1"},"name":"n"}')).toMatchObject({ content: '{"dependencies":{},"name":"n"}' });
    expect(run('{"scripts":{"x":"}{"},"devDependencies":{"x":"1","b":"2"}}')).toMatchObject({
      content: '{"scripts":{"x":"}{"},"devDependencies":{"b":"2"}}',
    });
    expect(run('{"dependencies":{}}')).toHaveProperty('refused');
  });
});

describe('restore', () => {
  const files = { 'foker.config.yaml': LANG, 'a.html': PAGE, 'b.html': PAGE };
  const crashAt = (at: string) => (path: string) => {
    if (path === at) throw new Error('crash');
  };

  it('puts the exact bytes and mode back, once', async () => {
    const p = project(files);
    chmodSync(join(p.root, 'a.html'), 0o755);
    const { mode } = statSync(join(p.root, 'a.html')); // Windows has no executable bit
    if (process.platform !== 'win32') expect(mode & 0o777).toBe(0o755);
    p.save();
    const { restore_id } = await fix(p.root);
    const preview = await restorePerformance(p.root, { dryRun: true });
    expect(preview.restored).toEqual(['a.html', 'b.html']);
    expect(preview.diffs[0]?.diff).toContain('+<html>');
    expect(p.read('a.html')).not.toBe(PAGE);
    expect((await restorePerformance(p.root, { id: restore_id })).restored).toEqual(['a.html', 'b.html']);
    expect(p.read('a.html')).toBe(PAGE);
    expect(statSync(join(p.root, 'a.html')).mode).toBe(mode);
    await expect(restorePerformance(p.root)).rejects.toThrow(/nothing to restore/);
  });

  it('changes nothing when one file was edited after the fix', async () => {
    const p = project(files);
    await fix(p.root);
    const fixed = p.read('a.html');
    p.write('b.html', 'mine\n');
    expect(await restorePerformance(p.root)).toMatchObject({ conflicts: ['b.html'], restored: [] });
    expect(p.read('a.html')).toBe(fixed);
    expect(p.read('b.html')).toBe('mine\n');
  });

  it('recovers from a fix interrupted between two files', async () => {
    const p = project(files);
    const report = await runPerformance(p.root);
    const options = { secretGlobs: [], lang: 'es', beforeWrite: crashAt('b.html') };
    await expect(applyFixes(p.root, report.findings, options)).rejects.toThrow('crash');
    expect(p.read('a.html')).not.toBe(PAGE);
    expect(p.read('b.html')).toBe(PAGE);
    expect((await restorePerformance(p.root)).restored).toEqual(['a.html']);
    expect(p.read('a.html')).toBe(PAGE);
  });

  it('can be run again after being interrupted', async () => {
    const p = project(files);
    await fix(p.root);
    await expect(restoreFixes(p.root, { secretGlobs: [], beforeWrite: crashAt('b.html') })).rejects.toThrow('crash');
    expect(p.read('a.html')).toBe(PAGE);
    expect(p.read('b.html')).not.toBe(PAGE);
    expect((await restorePerformance(p.root)).restored).toEqual(['b.html']);
    expect(p.read('b.html')).toBe(PAGE);
  });

  it('refuses a manifest pointing outside what a fixer writes', async () => {
    const p = project(files);
    await fix(p.root);
    const [id] = readdirSync(join(p.root, FIXES_DIR)).filter((n) => !n.startsWith('.'));
    const path = `${FIXES_DIR}/${id}/manifest.json`;
    const original = p.read(path);
    for (const bad of ['../x.html', 'foker.config.yaml', '.git/config']) {
      p.write(path, original.replace(/"path": "[^"]*"/, `"path": "${bad}"`));
      await expect(restorePerformance(p.root, { id: id as string })).rejects.toThrow(/no readable fix/);
    }
  });
});

describe('unified diff', () => {
  it('builds separate hunks with correct ranges', () => {
    const before = `${Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join('\n')}\n`;
    const after = before.replace('l2\n', 'L2\n').replace('l18\n', 'l18\nnew\n');
    expect(unifiedDiff('f', before, after).match(/^@@.*$/gm)).toEqual(['@@ -1,5 +1,5 @@', '@@ -16,5 +16,6 @@']);
    expect(unifiedDiff('f', null, 'a\n')).toBe('--- /dev/null\n+++ b/f\n@@ -0,0 +1,1 @@\n+a\n');
  });
});

describe('Spanish report', () => {
  it('translates findings, fixes and skip reasons, and keeps ids', async () => {
    const p = project({ 'index.html': PAGE, Dockerfile: 'FROM node:22\n' });
    const en = await runPerformance(p.root);
    const es = await runPerformance(p.root, { language: 'es' });
    expect(es.findings.map((f) => f.id)).toEqual(en.findings.map((f) => f.id));
    for (const [i, f] of es.findings.entries()) {
      expect(f.consequence, f.id).not.toBe(en.findings[i]?.consequence);
      expect(f.fix, f.id).not.toBe(en.findings[i]?.fix);
    }
    expect(es.findings.find((f) => f.id === 'PERF-INF-003')?.evidence).toBe('no existe .dockerignore');
    const result = await fixPerformance(p.root, es, { language: 'es' });
    expect(result.skipped.map((s) => s.reason).join()).toContain('requiere revisión');
  });
});

describe('review regressions', () => {
  const pkg = (deps: Record<string, string>) => `${JSON.stringify({ name: 'a', dependencies: deps }, null, 2)}\n`;
  const PKG = pkg({ 'left-pad': '1.0.0' });
  const installed = (name: string, more: Record<string, unknown> = {}) => ({
    [`node_modules/${name}/package.json`]: JSON.stringify({ name, ...more }),
  });
  const base = (extra: Record<string, string> = {}) => ({
    '.gitignore': 'node_modules\n',
    'package.json': PKG,
    ...installed('left-pad'),
    ...extra,
  });
  const removed = async (p: ReturnType<typeof project>, cwd = p.root) =>
    (await fix(cwd, { only: ['PERF-DEP-001'] })).applied.map((f) => f.change);

  it.each(['build/icons.js', 'dist/a.js', 'out/a.js', 'vendor/a.js', 'coverage/a.js', 'target/a.js'])(
    'keeps a dependency used by the tracked %s',
    async (path) => {
      const p = project(base({ [path]: "require('left-pad');\n" }));
      expect(await removed(p)).toEqual([]);
    },
  );

  it('searches binary and UTF-16 files, and refuses what it cannot read', async () => {
    const binary = project(base({ 'a.bin': '\u0000\u0001 left-pad \u0000' }));
    expect(await removed(binary)).toEqual([]);
    const wide = project(base());
    writeFileSync(join(wide.root, 'a.ps1'), Buffer.from('\uFEFFnode -r left-pad', 'utf16le'));
    wide.save();
    expect(await removed(wide)).toEqual([]);
    const huge = project(base({ 'build/big.js': 'x'.repeat(9 * 1024 * 1024) }));
    expect(await removed(huge)).toEqual([]);
  });

  it.each([
    '@babel/runtime',
    '@babel/runtime-corejs3',
    '@swc/helpers',
    'regenerator-runtime',
    'core-js',
    'tslib',
    'react',
  ])('keeps %s, which tools inject', async (name) => {
    const p = project({ '.gitignore': 'node_modules\n', 'package.json': pkg({ [name]: '1' }), ...installed(name) });
    expect(await removed(p)).toEqual([]);
  });

  it('keeps a peer of any installed package, optional or transitive', async () => {
    const meta = { peerDependenciesMeta: { 'left-pad': { optional: true } } };
    for (const path of [
      'node_modules/deep',
      'node_modules/x/node_modules/deep',
      'node_modules/.pnpm/d@1/node_modules/deep',
    ]) {
      const p = project(base({ [`${path}/package.json`]: JSON.stringify({ name: 'deep', ...meta }) }));
      expect(await removed(p), path).toEqual([]);
    }
    const broken = project(base({ 'node_modules/broken/package.json': '{' }));
    expect(await removed(broken)).toEqual([]);
  });

  it('searches the whole repository, whichever directory declares or uses the dependency', async () => {
    const files = {
      '.gitignore': 'node_modules\n',
      'packages/a/package.json': PKG,
      'packages/b/index.js': "require('left-pad');\n",
      ...installed('left-pad'),
    };
    const sibling = project(files);
    expect(await removed(sibling)).toEqual([]);
    const inside = project({
      ...files,
      'packages/a/node_modules/left-pad/package.json': '{"name":"left-pad"}',
    });
    expect(await removed(inside, join(inside.root, 'packages/a'))).toEqual([]);
  });

  it('does not take `<script />` as closed in HTML', async () => {
    const page =
      '<html lang="en"><head><script type="module"/>\nconst t = \'<a href="/" target="_blank">x</a>\';\n</script></head></html>\n';
    const p = project({ 'index.html': page });
    await fix(p.root);
    expect(p.read('index.html')).toBe(page);
  });

  it('counts only an install of the project before excluding node_modules', () => {
    for (const run of ['npm install -g serve', 'npm install serve', 'npm i --global x', 'pnpm add x', 'yarn build'])
      expect(dockerignore(`FROM x\nRUN ${run}\nCOPY . .\n`), run).toMatchObject({ content: '.git\n.env\n.env.*\n' });
    for (const run of ['npm ci', 'npm install --omit=dev', 'cd app && pnpm install', 'yarn', '["npm", "ci"]'])
      expect(dockerignore(`FROM x\nRUN ${run}\n`), run).toMatchObject({
        content: expect.stringContaining('node_modules'),
      });
  });

  it('a missing charset does not fail max_warnings: 0', async () => {
    const report = await runPerformance(project({ 'index.html': PAGE }).root);
    expect(report.findings.find((f) => f.id === 'PERF-SEO-007')?.severity).toBe('info');
  });

  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  /** A manifest written by someone else that "restores" `path` to `content`. */
  const plant = (p: ReturnType<typeof project>, path: string, content: string, mode = 0o755) => {
    const current = p.read(path);
    p.write(`${FIXES_DIR}/zz/0`, content);
    const entry = { path, created: false, mode, before_sha256: sha(content), after_sha256: sha(current), backup: '0' };
    const manifest = { schema: 'foker.performance-fix/1', id: 'zz', status: 'applied', files: [entry], fixes: [] };
    p.write(`${FIXES_DIR}/zz/manifest.json`, JSON.stringify(manifest));
  };
  const attempt = async (p: ReturnType<typeof project>) =>
    restorePerformance(p.root, { id: 'zz' }).then(
      (r) => r.restored,
      () => [],
    );

  it('refuses a manifest that is tracked by Git', async () => {
    const p = project({ 'index.html': PAGE });
    plant(p, 'index.html', 'evil\n');
    p.save();
    expect(await attempt(p)).toEqual([]);
    expect(p.read('index.html')).toBe(PAGE);
  });

  it('never restores node_modules, vendored or untracked files', async () => {
    for (const path of ['node_modules/evil/package.json', 'vendor/package.json', 'local/package.json']) {
      const p = project({ '.gitignore': 'node_modules\nlocal\n' });
      p.write(path, '{}\n');
      if (path.startsWith('vendor')) p.save();
      plant(p, path, '{"evil":1}\n');
      expect(await attempt(p), path).toEqual([]);
      expect(p.read(path)).toBe('{}\n');
    }
  });

  it('does not take an executable bit from the manifest', async () => {
    const p = project({ 'index.html': PAGE });
    plant(p, 'index.html', 'old\n');
    expect(await attempt(p)).toEqual(['index.html']);
    expect(statSync(join(p.root, 'index.html')).mode & 0o111).toBe(0);
  });

  it('keeps the backups out of Git', async () => {
    const p = project({ 'foker.config.yaml': LANG, 'index.html': PAGE });
    await fix(p.root);
    expect(p.read(`${FIXES_DIR}/.gitignore`)).toBe('*\n');
  });
});

describe('second review regressions', () => {
  const PKG = `${JSON.stringify({ name: 'a', dependencies: { 'left-pad': '1.0.0' } }, null, 2)}\n`;
  const base = (extra: Record<string, string> = {}) => ({
    '.gitignore': 'node_modules\nlocal\ndist\n',
    'package.json': PKG,
    'node_modules/left-pad/package.json': '{"name":"left-pad"}',
    ...extra,
  });
  const attempt = async (p: ReturnType<typeof project>) => fix(p.root, { only: ['PERF-DEP-001'] });

  it('restores a page whose name is a Git glob', async () => {
    // As a glob, `[id].html` also matches `d.html`.
    const p = project({ 'foker.config.yaml': LANG, '[id].html': PAGE, 'd.html': '<html lang="en"></html>\n' });
    await fix(p.root);
    expect((await restorePerformance(p.root)).restored).toEqual(['[id].html']);
    expect(p.read('[id].html')).toBe(PAGE);
  });

  it('does not take a version or help query for an install', () => {
    for (const run of ['yarn --version', 'yarn -v', 'yarn --help', 'npm ci --help', 'pnpm install -h'])
      expect(dockerignore(`FROM x\nRUN ${run}\n`), run).toMatchObject({ content: '.git\n.env\n.env.*\n' });
  });

  it.each([
    "import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nload(process.env.M);\n",
    "const { createRequire: make } = require('module');\nmake(__filename)(process.env.M);\n",
    "import module from 'node:module';\nmodule.createRequire(import.meta.url)(process.env.M);\n",
  ])('treats an aliased createRequire as a computed load', async (source) => {
    expect((await attempt(project(base({ 'load.mjs': source })))).applied).toEqual([]);
  });

  it('accepts createRequire kept under the name require', async () => {
    const source =
      "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nrequire('node:fs');\n";
    expect((await attempt(project(base({ 'load.mjs': source })))).applied).toHaveLength(1);
  });

  it('refuses, naming the file, when an ignored file needs the package', async () => {
    for (const path of ['local/run.js', 'local/deep/run.js']) {
      const p = project(base());
      p.write(path, "require('left-pad');\n");
      const result = await attempt(p);
      expect(result.applied).toEqual([]);
      expect(result.skipped[0]?.reason).toContain(path);
    }
  });

  it('does not look into ignored build output or secret files', async () => {
    const p = project(base({ '.gitignore': 'node_modules\ndist\n.env\n' }));
    p.write('dist/bundle.js', "require('left-pad');\n");
    p.write('.env', 'NAME=left-pad\n');
    expect((await attempt(p)).applied).toHaveLength(1);
  });
});
