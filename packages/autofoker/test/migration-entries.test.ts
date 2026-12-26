import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRequest, createPlan } from '../src/index.js';
import { findEntries } from '../src/migration/entries.js';
import { routesIn } from '../src/technology/routes.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'foker-entries-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const entries = (files: Record<string, string>) => {
  const { entries: found } = findEntries(Object.keys(files), new Map(Object.entries(files)));
  return Object.fromEntries(found.map((e) => [e.file, e.kind]));
};

describe('where an application starts', () => {
  it.each<[string, Record<string, string>, string]>([
    [
      'a script',
      { 'package.json': '{"scripts":{"start":"NODE_ENV=x node ./raro/uno"}}', 'raro/uno.js': '1' },
      'raro/uno.js',
    ],
    ['main', { 'package.json': '{"main":"cosa.js"}', 'cosa.js': '1' }, 'cosa.js'],
    ['bin', { 'package.json': '{"bin":{"x":"./cli/x.js"}}', 'cli/x.js': '1' }, 'cli/x.js'],
    [
      'a compiled file',
      { 'package.json': '{"scripts":{"start":"node dist/boot.js"}}', 'src/boot.ts': '1' },
      'src/boot.ts',
    ],
    [
      'a package of a monorepo',
      { 'apps/a/package.json': '{"scripts":{"dev":"tsx watch nucleo.ts"}}', 'apps/a/nucleo.ts': '1' },
      'apps/a/nucleo.ts',
    ],
    ['Dockerfile', { Dockerfile: 'FROM node:22\nCMD ["node", "/app/k.js"]\n', 'k.js': '1' }, 'k.js'],
    [
      'Procfile with Python',
      { Procfile: 'web: gunicorn sitio.nucleo:app --bind x\n', 'sitio/nucleo.py': 'app = 1' },
      'sitio/nucleo.py',
    ],
    [
      'compose',
      { 'compose.yaml': 'services:\n  a:\n    command: uvicorn zeta:app\n', 'zeta.py': 'app = 1' },
      'zeta.py',
    ],
    [
      'systemd',
      { 'deploy/x.service': '[Service]\nExecStart=/usr/bin/node srv/uno.js\n', 'srv/uno.js': '1' },
      'srv/uno.js',
    ],
    ['PM2', { 'ecosystem.config.js': 'module.exports={apps:[{script:"./p.js"}]}', 'p.js': '1' }, 'p.js'],
    [
      'pyproject',
      { 'pyproject.toml': '[project.scripts]\nx = "pkg.orden:main"\n', 'src/pkg/orden.py': '1' },
      'src/pkg/orden.py',
    ],
    ['a front controller', { '.htaccess': 'RewriteRule ^ portal.php [L]\n', 'portal.php': '<?php' }, 'portal.php'],
    ['code without manifests', { 'x/y.js': 'require("http").createServer(f).listen(80)' }, 'x/y.js'],
    ['Go', { 'cmd/z/z.go': 'package main\nfunc main() {}\n' }, 'cmd/z/z.go'],
    ['Java', { 'src/Z.java': 'class Z { public static void main(String[] a) {} }' }, 'src/Z.java'],
    ['C#', { 'Z.cs': 'var b = WebApplication.CreateBuilder(args);' }, 'Z.cs'],
    ['Python', { 'z.py': 'if __name__ == "__main__":\n    pass\n' }, 'z.py'],
    ['Rust', { 'src/bin/z.rs': 'fn main() {}\n' }, 'src/bin/z.rs'],
    ['a program without extension', { 'bin/www': '#!/usr/bin/env node\nrequire("../app")', 'app.js': '1' }, 'bin/www'],
  ])('%s', (_, files, expected) => {
    expect(Object.keys(entries(files))).toContain(expected);
  });

  it('tests, tools and settings do not start anything', () => {
    expect(
      entries({
        'package.json': '{"scripts":{"test":"node t.js","build":"node b.js","start":"vite --config vite.config.js"}}',
        't.js': '1',
        'b.js': '1',
        'vite.config.js': '1',
        'tests/x.js': 'require("http").createServer(f).listen(0)',
      }),
    ).toEqual({});
  });
  it('names a file that a manifest runs and nobody has', () => {
    const files = { 'package.json': '{"scripts":{"start":"node falta.js"}}' };
    expect(findEntries(Object.keys(files), new Map(Object.entries(files))).absent).toEqual([
      { name: 'falta.js', evidence: 'package.json:scripts.start' },
    ]);
  });
  it('a manifest that cannot be read does not stop the reading', () => {
    expect(entries({ 'package.json': '{', 'compose.yaml': ':\n  - [', 'a.js': 'x.createServer(f)' })).toEqual({
      'a.js': 'server',
    });
  });
  it('reads the addresses that a server without a framework compares', () => {
    const code =
      "createServer((req, res) => {\n if (req.method === 'POST' && req.url === '/a') x();\n switch (pathname) { case '/b': y(); }\n});";
    expect(routesIn('s.js', code).map((r) => `${r.method} ${r.path}`)).toEqual(['POST /a', 'ANY /b']);
    expect(routesIn('client.js', "if (location.pathname === '/a') x();")).toEqual([]);
  });

  it('tells the code of the browser from the code of the server, and leaves no file out', async () => {
    const root = project({
      'package.json': '{"name":"x","scripts":{"start":"node nucleo/arriba.js"}}',
      'nucleo/arriba.js': "const s = require('../comun/suma');\nrequire('http').createServer(() => s(1, 2)).listen(1);",
      'comun/suma.js': 'module.exports = (a, b) => a + b;',
      'publico/index.html': '<script src="panel.js"></script>',
      'publico/panel.js': 'document.title = "x";',
      'herramientas/x.lua': 'print(1)',
      'www/bin': '#!/usr/bin/env node\nrequire("../nucleo/arriba")',
    });
    const { inventory, plan } = await createPlan(root, buildRequest('Node a NestJS', {}), { dryRun: true });
    const kind = (file: string) =>
      inventory.components.filter((c) => c.sources.some((s) => s.replace(/:\d+$/, '') === file)).map((c) => c.kind);
    expect(kind('nucleo/arriba.js')).toEqual(['module']);
    expect(kind('comun/suma.js')).toEqual(['module']);
    expect(kind('publico/panel.js')).toEqual(['client']);
    expect(kind('herramientas/x.lua')).toEqual(['module']);
    expect(kind('www/bin')).toEqual(['module']);
    expect(inventory.unassigned).toEqual([]);
    expect(plan.issues.filter((i) => i.id.startsWith('entry-'))).toEqual([]);
  });
  it('lists the data that the application needs to start as it was', async () => {
    const root = project({
      'package.json': '{"scripts":{"start":"node a.js"}}',
      'a.js': "const c = require('./datos/c.json');\nrequire('http').createServer(() => c).listen(1);",
      'datos/c.json': '[1]',
      'datos/nadie.json': '[2]',
      // Part of another name: `load('mis-datos.json')`.
      'b.js': "load('mis-datos.json')",
      'datos.json': '[3]',
      'sql/1.sql': 'CREATE TABLE t (id INT);',
      'sql/2.sql': 'INSERT INTO t VALUES (1);',
    });
    const { inventory } = await createPlan(root, buildRequest('Node a NestJS', {}), { dryRun: true });
    expect(inventory.components.filter((c) => c.kind === 'configuration').map((c) => c.name)).toEqual([
      'datos/c.json',
      'sql/2.sql',
    ]);
  });
  it('says when nothing tells how the application starts', async () => {
    const root = project({ 'package.json': '{"name":"x"}', 'a.js': 'module.exports = 1;' });
    const { plan } = await createPlan(root, buildRequest('Node a NestJS', {}), { dryRun: true });
    expect(plan.issues.map((i) => i.id)).toContain('entry-not-found');
  });
});
