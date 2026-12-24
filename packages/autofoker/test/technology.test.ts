import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectTechnology,
  PROFILE_PATH,
  readTechnologyProfile,
  type TechnologyProfile,
  technologyIds,
  technologyProfile,
} from '../src/technology/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'technology-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const json = (value: unknown) => JSON.stringify(value);
/** No interpreter is found: the result does not depend on this machine. */
const env = { PATH: '' };
const detect = (files: Record<string, string>) => detectTechnology(fixture(files), { env });
const language = (p: TechnologyProfile, id: string) => p.languages.find((l) => l.id === id);
const technology = (p: TechnologyProfile, id: string) => p.technologies.find((t) => t.id === id);
const run = (p: TechnologyProfile, purpose: string) =>
  p.commands.filter((c) => c.purpose === purpose).map((c) => c.run.join(' '));

const LEGACY_PHP = {
  'index.php': '<?php include "inc/db.php"; $r = mysql_query("SELECT * FROM users WHERE id=" . $_GET["id"]); ?>',
  'inc/db.php': '<?php $link = mysql_connect("localhost", "root", "S3cretValue99"); mysql_select_db("shop");',
  'users.php': '<?php include "inc/db.php"; while (list($k, $v) = each($rows)) { echo $v; }',
  'schema.sql': 'CREATE TABLE users (id INT PRIMARY KEY);',
};

describe('technology profile of projects without Node', () => {
  it('describes PHP without Composer or any manifest', async () => {
    const profile = await detect({ 'index.php': '<?php echo "hi";', 'lib/util.php': '<?php function a() {}' });
    expect(profile.architecture.id).toBe('page-scripts');
    expect(language(profile, 'php')).toMatchObject({ files: 2, version: { value: null, status: 'unknown' } });
    expect(profile.package_managers).toEqual([]);
    expect(profile.unknown).toContainEqual({ id: 'language-version', subject: 'PHP', files: null });
    expect(profile.unknown.map((u) => u.id)).toContain('tests');
  });

  it('infers an old PHP from the functions that were removed, and says that it is inferred', async () => {
    const profile = await detect(LEGACY_PHP);
    expect(language(profile, 'php')?.version).toMatchObject({ status: 'inferred', value: '<7.0' });
    const legacy = profile.legacy.map((l) => l.id);
    expect(legacy).toEqual(expect.arrayContaining(['php-mysql-extension', 'php-each', 'sql-concatenation']));
    expect(technology(profile, 'mysql')?.kind).toBe('database');
  });

  it('describes a static site', async () => {
    const profile = await detect({ 'index.html': '<h1>x</h1>', 'css/a.css': 'a{}', 'js/a.js': 'let a = 1' });
    expect(profile.architecture.id).toBe('static-site');
    expect(profile.routes.items.map((r) => r.path)).toEqual(['/']);
    expect(language(profile, 'javascript')?.version.status).toBe('unknown');
    // A script of a page has no version to declare, so nothing is reported as missing.
    expect(profile.unknown.map((u) => u.id)).not.toContain('language-version');
  });

  it('recognises a WordPress theme and an installation', async () => {
    const theme = await detect({
      'style.css': '/*\nTheme Name: Demo\n*/',
      'functions.php': '<?php add_action("init", "demo");',
      'index.php': '<?php get_header(); ?>',
    });
    expect(theme.architecture).toMatchObject({ id: 'cms-extension', parts: ['WordPress', 'theme'] });
    const site = await detect({
      'wp-includes/version.php': "<?php $wp_version = '6.5.2';",
      'wp-config.php': '<?php define("DB_PASSWORD", "S3cretValue99");',
      'index.php': '<?php require "wp-blog-header.php";',
    });
    expect(site.architecture.id).toBe('cms');
    expect(technology(site, 'wordpress')?.version).toBe('6.5.2');
  });

  it('describes Laravel with MySQL: versions, routes and commands', async () => {
    const profile = await detect({
      'composer.json': json({
        require: { php: '^8.2', 'laravel/framework': '^11.0' },
        'require-dev': { 'phpunit/phpunit': '^11' },
      }),
      artisan: '#!/usr/bin/env php',
      'public/index.php': '<?php',
      'routes/web.php': "<?php Route::get('/users', [UserController::class, 'index']);",
      'config/database.php': "<?php return ['default' => 'mysql', 'connections' => ['mysql' => []]];",
      'package.json': json({ scripts: { test: 'vitest', dev: 'vite' }, devDependencies: { vite: '^5' } }),
    });
    expect(profile.architecture).toMatchObject({ id: 'server-framework', parts: ['Laravel'] });
    expect(language(profile, 'php')?.version).toMatchObject({ value: '^8.2', status: 'detected' });
    expect(technology(profile, 'laravel')).toMatchObject({ version: '^11.0', confidence: 'high' });
    expect(profile.routes.items).toContainEqual(expect.objectContaining({ method: 'GET', path: '/users' }));
    // The script of npm does not hide the command of PHP.
    expect(run(profile, 'test')).toEqual(expect.arrayContaining(['npm run test', 'php artisan test']));
  });

  it('describes Django with SQLite', async () => {
    const profile = await detect({
      'manage.py': 'import django',
      'requirements.txt': 'Django==4.2\n',
      'shop/settings.py': "DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3'}}",
      'shop/urls.py': "urlpatterns = [path('items/', views.items)]",
    });
    expect(profile.architecture.parts).toEqual(['Django']);
    expect(technology(profile, 'sqlite')?.kind).toBe('database');
    expect(run(profile, 'test')).toEqual(['python3 manage.py test']);
  });
});

describe('technology profile of mixed and unknown projects', () => {
  it('separates a React client from a PHP server', async () => {
    const profile = await detect({
      'api/users.php': '<?php echo json_encode([]);',
      'client/package.json': json({ dependencies: { react: '^18.2.0' } }),
      'client/src/App.jsx': 'export const App = () => <p>hi</p>;',
    });
    expect(profile.architecture).toMatchObject({ id: 'separate-front-back', parts: ['PHP', 'React'] });
    expect([...technologyIds(profile)]).toEqual(expect.arrayContaining(['php', 'react', 'javascript']));
  });

  it('describes Express in JavaScript', async () => {
    const profile = await detect({
      'package.json': json({
        engines: { node: '>=18' },
        dependencies: { express: '^4.18.0' },
        scripts: { test: 'echo "Error: no test specified" && exit 1', start: 'node app.js' },
      }),
      'app.js': "const app = require('express')(); app.get('/health', (q, r) => r.send('ok'));",
    });
    expect(profile.architecture.parts).toEqual(['Express']);
    expect(profile.routes.items).toContainEqual(expect.objectContaining({ method: 'GET', path: '/health' }));
    expect(run(profile, 'test')).toEqual([]);
    // Level 4 comes from the proven route of Express; the same language without it stays at level 3.
    expect(language(profile, 'javascript')).toMatchObject({
      level: 4,
      capabilities: { migration: { detail: 'express to fastapi' } },
    });
    const plain = await detect({ 'app.js': 'export const a = 1;' });
    expect(language(plain, 'javascript')).toMatchObject({
      level: 3,
      capabilities: { migration: { available: false } },
    });
  });

  it('finds services by the address in an attribute, not by any text with that host', async () => {
    const page = (src: string) => detect({ 'index.html': `<script src="${src}"></script>` });
    expect(technologyIds(await page('https://js.stripe.com/v3/')).has('stripe')).toBe(true);
    expect(technologyIds(await page('https://www.paypal.com/sdk/js?client-id=x')).has('paypal')).toBe(true);
    expect(technologyIds(await page('https://cdn.tailwindcss.com')).has('tailwind')).toBe(true);
    expect(technologyIds(await page('https://example.com/?u=//js.stripe.com/')).has('stripe')).toBe(false);
  });

  it('counts every language of a mixed repository', async () => {
    const profile = await detect({
      'svc/main.go': 'package main',
      'svc2/App.java': 'class App {}',
      'tools/a.py': 'print(1)',
      'web/index.php': '<?php',
    });
    expect(profile.languages.map((l) => l.id).sort()).toEqual(['go', 'java', 'php', 'python']);
    expect(language(profile, 'go')?.level).toBe(2);
  });

  it('does not claim support for a language it only recognises or does not know', async () => {
    const profile = await detect({ 'main.cob': 'IDENTIFICATION DIVISION.', 'rules.xyz1': 'when a then b' });
    expect(language(profile, 'cobol')).toMatchObject({ level: 1 });
    expect(language(profile, 'cobol')?.capabilities.symbols.available).toBe(false);
    expect(profile.unknown).toContainEqual({ id: 'language', subject: '.xyz1', files: 1 });
  });

  it('does not count what Foker writes for the hosts', async () => {
    const profile = await detect({
      'index.php': '<?php',
      '.opencode/plugins/foker.js': 'export default 1',
      '.claude/skills/x/run.py': 'print(1)',
    });
    expect(profile.languages.map((l) => l.id)).toEqual(['php']);
  });

  it('answers for an empty folder', async () => {
    const profile = await detect({});
    expect(profile).toMatchObject({ architecture: { id: 'unknown' }, languages: [], commands: [] });
  });
});

describe('stored profile', () => {
  it('stores no value of a credential, and names sensitive files without reading them', async () => {
    const root = fixture({ ...LEGACY_PHP, '.env': 'DB_PASSWORD=An0therSecret\n' });
    mkdirSync(join(root, '.foker'));
    const { profile } = await technologyProfile(root, { env });
    const stored = readFileSync(join(root, PROFILE_PATH), 'utf8');
    expect(stored).not.toMatch(/S3cretValue99|An0therSecret/);
    expect(profile.sensitive_skipped).toEqual(['.env']);
  });

  it('writes nothing in a project that does not use Foker', async () => {
    const root = fixture({ 'index.php': '<?php' });
    const before = readdirSync(root);
    expect(await technologyProfile(root, { env })).toMatchObject({ saved: false });
    expect(readdirSync(root)).toEqual(before);
    expect(existsSync(join(root, '.foker'))).toBe(false);
  });

  it('is reused until a file or a manifest changes', async () => {
    const root = fixture({ 'index.php': '<?php', '.foker/.keep': '' });
    await technologyProfile(root, { env });
    expect((await technologyProfile(root, { env })).cached).toBe(true);
    writeFileSync(join(root, 'composer.json'), json({ require: { php: '^8.3' } }));
    expect((await readTechnologyProfile(root))?.stale).toBe(true);
    expect((await technologyProfile(root, { env })).profile.languages[0]?.version.value).toBe('^8.3');
  });
});
