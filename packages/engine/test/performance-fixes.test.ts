import { execFileSync } from 'node:child_process';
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
    p.save();
    const { restore_id } = await fix(p.root);
    const preview = await restorePerformance(p.root, { dryRun: true });
    expect(preview.restored).toEqual(['a.html', 'b.html']);
    expect(preview.diffs[0]?.diff).toContain('+<html>');
    expect(p.read('a.html')).not.toBe(PAGE);
    expect((await restorePerformance(p.root, { id: restore_id })).restored).toEqual(['a.html', 'b.html']);
    expect(p.read('a.html')).toBe(PAGE);
    expect(statSync(join(p.root, 'a.html')).mode & 0o777).toBe(0o755);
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
    const [id] = readdirSync(join(p.root, FIXES_DIR));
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
