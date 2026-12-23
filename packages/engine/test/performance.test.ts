import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashCanonicalJson } from '@foker/core';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust, hasRunChecks, trustState } from '../src/authz/trust.js';
import { resolveCommandBinding } from '../src/command-binding.js';
import { loadConfig } from '../src/config.js';
import { analyzePerformance } from '../src/performance/analyze.js';
import { compareReports, loadBaseline, saveBaseline } from '../src/performance/baseline.js';
import { imageSize } from '../src/performance/files.js';
import { fixPerformance, runPerformance } from '../src/performance/index.js';
import { parseLighthouse, parseMeasure } from '../src/performance/measure.js';
import { evaluateThresholds } from '../src/performance/thresholds.js';
import type { Metrics } from '../src/performance/types.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function temp(prefix = 'perf-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function project(files: Record<string, string | Buffer> = {}) {
  const root = temp();
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const [path, content] of Object.entries(files)) write(path, content);
  return { root, write };
}

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'pipe' });

function png(width: number, height: number, size = 64): Buffer {
  const out = Buffer.alloc(size);
  out.writeUInt32BE(0x89504e47, 0);
  out.write('IHDR', 12);
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  return out;
}

const analyze = (root: string) => analyzePerformance(root, { secretGlobs: ['**/.env*', '**/secrets/**'] });
const ids = async (files: Record<string, string | Buffer>) =>
  new Set((await analyze(project(files).root)).findings.map((f) => f.id));

const html = (head: string, body = '', attrs = ' lang="en"') =>
  `<html${attrs}><head>${head}</head><body>${body}</body></html>`;
const GOOD_HEAD =
  '<meta name="viewport" content="x"><meta name="description" content="d"><link rel="canonical" href="/"><title>T</title>';
const big = (bytes: number) => {
  // Pseudo-random text so gzip cannot shrink it away.
  let seed = 1;
  let out = '';
  while (out.length < bytes) {
    seed = (seed * 48271) % 2147483647;
    out += seed.toString(36);
  }
  return out;
};

type Case = [rule: string, positive: Record<string, string | Buffer>, negative: Record<string, string | Buffer>];
const page = (body: string) => ({ 'index.html': html(GOOD_HEAD, body) });
const code = (text: string, path = 'src/api/a.ts') => ({ [path]: text });

const CASES: Case[] = [
  ['PERF-FE-001', { 'a.png': png(1, 1, 300 * 1024) }, { 'a.png': png(1, 1, 10 * 1024) }],
  ['PERF-FE-002', { 'a.png': png(1, 1, 150 * 1024) }, { 'a.webp': Buffer.alloc(150 * 1024) }],
  ['PERF-FE-003', page('<img src="x.png" alt="">'), page('<img src="x.png" alt="" width="1" height="1">')],
  ['PERF-FE-004', page('<img src="x.png" alt="">'), page('<img src="x.png" alt="" loading="lazy">')],
  ['PERF-FE-005', { 'dist/app.js': big(400 * 1024) }, { 'dist/app.js': 'ok()' }],
  [
    'PERF-FE-006',
    { 'index.html': html(`${GOOD_HEAD}<script src="a.js"></script>`) },
    { 'index.html': html(`${GOOD_HEAD}<script src="a.js" defer></script>`) },
  ],
  [
    'PERF-FE-007',
    { 'a.css': '@font-face { font-family: x; }' },
    { 'a.css': '@font-face { font-family: x; font-display: swap; }\n/* @font-face { } */' },
  ],
  ['PERF-FE-008', { 'a.ttf': 'x' }, { 'a.woff2': 'x' }],
  ['PERF-FE-009', code("import _ from 'lodash';"), code("import map from 'lodash/map';\n// from 'moment'")],
  [
    'PERF-BE-001',
    code('for (const u of list) {\n  await fetch(u);\n}'),
    code('await Promise.all(list.map((u) => fetch(u)));\n// for (;;) { await fetch(u) }'),
  ],
  [
    'PERF-BE-002',
    code('export async function GET() { return readFileSync("a"); }'),
    code('const boot = readFileSync("a");', 'tools/build.ts'),
  ],
  [
    'PERF-BE-003',
    code('export async function GET() { return db.user.findMany({ where }); }'),
    code('export async function GET() { return db.user.findMany({ take: 20 }); }'),
  ],
  [
    'PERF-BE-004',
    code("app.use(express.static('public'));"),
    code("app.use(express.static('public', { maxAge: 1 }));"),
  ],
  ['PERF-BE-005', code('await Promise.all(ids.map(load));'), code('await Promise.all([a(), b()]);')],
  [
    'PERF-DB-001',
    code('const q = "SELECT * FROM users";'),
    code('const q = "SELECT id FROM users"; // SELECT * FROM x'),
  ],
  [
    'PERF-DB-002',
    code('for (const id of ids) {\n  await db.user.findUnique({ where: { id } });\n}'),
    code('await db.user.findMany({ where: { id: { in: ids } }, take: 10 });'),
  ],
  [
    'PERF-DB-003',
    { 'm/1.sql': 'CREATE TABLE a (id int PRIMARY KEY, u int REFERENCES users(id));' },
    { 'm/1.sql': 'CREATE TABLE a (id int PRIMARY KEY, u int REFERENCES users(id));\nCREATE INDEX i ON a (u);' },
  ],
  [
    'PERF-DB-003',
    { 'schema.prisma': 'model Post {\n id Int @id\n uid Int\n u User @relation(fields: [uid], references: [id])\n}' },
    {
      'schema.prisma':
        'model Post {\n id Int @id\n uid Int\n u User @relation(fields: [uid], references: [id])\n @@index([uid])\n}',
    },
  ],
  [
    'PERF-DB-004',
    code('export async function GET() {\n  const db = new PrismaClient();\n}'),
    code('const db = new PrismaClient();\nexport async function GET() {}'),
  ],
  [
    'PERF-INF-001',
    { Dockerfile: 'FROM node:22-slim\nRUN npm run build\n', '.dockerignore': '' },
    { Dockerfile: 'FROM node:22-slim AS build\nRUN npm run build\nFROM node:22-slim\n', '.dockerignore': '' },
  ],
  ['PERF-INF-002', { Dockerfile: 'FROM node:22\n' }, { Dockerfile: 'FROM node:22-alpine\n' }],
  ['PERF-INF-003', { Dockerfile: 'FROM x-slim\n' }, { Dockerfile: 'FROM x-slim\n', '.dockerignore': '' }],
  [
    'PERF-INF-004',
    { Dockerfile: 'FROM node:22-slim\nRUN npm ci\n' },
    { Dockerfile: 'FROM node:22-slim\nRUN npm ci --omit=dev\n' },
  ],
  [
    'PERF-INF-005',
    { Dockerfile: 'FROM node:22-slim\nCOPY . .\nRUN npm ci --omit=dev\n' },
    { Dockerfile: 'FROM node:22-slim\nCOPY package*.json ./\nRUN npm ci --omit=dev\nCOPY . .\n' },
  ],
  [
    'PERF-INF-006',
    { 'compose.yaml': 'services:\n  a: { image: x }\n' },
    { 'compose.yaml': 'services:\n  a: { image: x, mem_limit: 1g }\n' },
  ],
  [
    'PERF-DEP-001',
    { 'package.json': '{"dependencies":{"left-pad":"1"}}' },
    { 'package.json': '{"dependencies":{"left-pad":"1"}}', 'a.js': "require('left-pad')" },
  ],
  [
    'PERF-DEP-002',
    { 'package.json': '{"dependencies":{"moment":"1","dayjs":"1"}}' },
    { 'package.json': '{"dependencies":{"dayjs":"1"}}' },
  ],
  [
    'PERF-DEP-003',
    { 'src/index.ts': 'export const a = 1;', 'src/orphan.ts': 'export const b = 1;' },
    { 'src/index.ts': "import { b } from './used.js';\nexport const a = b;", 'src/used.ts': 'export const b = 1;' },
  ],
  ['PERF-SEO-001', { 'index.html': html('') }, { 'index.html': html('<title>x</title>') }],
  ['PERF-SEO-002', { 'index.html': html('') }, page('')],
  ['PERF-SEO-003', { 'index.html': html(GOOD_HEAD, '', '') }, page('')],
  ['PERF-SEO-004', { 'index.html': html('') }, page('')],
  ['PERF-SEO-005', { 'index.html': html('') }, page('')],
  ['PERF-SEO-006', page(''), { ...page(''), 'robots.txt': '', 'sitemap.xml': '' }],
  ['PERF-A11Y-001', page('<img src="a">'), { 'a.tsx': '<div><img src={x} alt={y} /><img {...p} /></div>' }],
  [
    'PERF-A11Y-002',
    page('<input type="text">'),
    page('<label for="a">A</label><input id="a"><label>B <input></label><input type="hidden"><input aria-label="c">'),
  ],
  ['PERF-A11Y-003', page('<h1>a</h1><h3>b</h3>'), page('<h1>a</h1><h2>b</h2><h3>c</h3>')],
  [
    'PERF-A11Y-004',
    page('<button><span class="i"></span></button>'),
    { 'a.tsx': '<div><button>{label}</button><a href="/">Home</a><button aria-label="x"></button><Button /></div>' },
  ],
];

describe('performance rules', () => {
  it.each(CASES)('%s reports the defect and not the correct form', async (rule, positive, negative) => {
    expect(await ids(positive)).toContain(rule);
    expect(await ids(negative)).not.toContain(rule);
  });

  it('survives malformed input in every parser', async () => {
    const p = project({
      'index.html': '<html <img src="unterminated <!-- <div',
      'a.tsx': '<img {...{ {{{ alt="\n<button',
      'a.css': '@font-face {',
      'm.sql': 'CREATE TABLE ( REFERENCES ; "unclosed',
      'schema.prisma': 'model X { @relation(fields: [',
      Dockerfile: 'FROM\nRUN \\',
      'compose.yaml': 'services: [unclosed',
      'package.json': '{not json',
      'a.ts': 'for (const x of y) { "unclosed \n /* ',
      'a.png': Buffer.from([0x89, 0x50]),
      'bin.js': Buffer.from([0, 1, 2]),
    });
    const report = await analyze(p.root);
    expect(report.truncated.join('\n')).toContain('compose.yaml: not analysed');
    expect(report.truncated.join('\n')).toContain('package.json: not analysed');
    expect(report.truncated.join('\n')).toContain('bin.js: not read');
  });

  it('reads image sizes and refuses malformed headers', () => {
    expect(imageSize(png(640, 480))).toEqual({ width: 640, height: 480 });
    expect(imageSize(Buffer.from('GIF89a\x02\x00\x03\x00', 'latin1'))).toEqual({ width: 2, height: 3 });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 4, 0, 5, 1, 0, 0]);
    expect(imageSize(jpeg)).toEqual({ width: 5, height: 4 });
    for (const bad of [Buffer.alloc(0), Buffer.from([0xff, 0xd8, 0, 0, 0, 0]), png(0, 0)])
      expect(imageSize(bad)).toBeNull();
  });

  it('never opens secrets, ignored files or links that leave the project', async () => {
    const outside = project({ 'x.ts': "import _ from 'lodash';" });
    const p = project({
      '.gitignore': 'ignored/\n',
      'ignored/a.ts': "import _ from 'lodash';",
      'secrets/a.ts': "import _ from 'lodash';",
      'a.html': html(GOOD_HEAD),
    });
    symlinkSync(join(outside.root, 'x.ts'), join(p.root, 'link.ts'));
    symlinkSync(outside.root, join(p.root, 'dir'));
    for (const withGit of [false, true]) {
      if (withGit) git(p.root, 'init', '-q');
      const report = await analyze(p.root);
      expect(report.findings.filter((f) => f.id === 'PERF-FE-009')).toEqual([]);
    }
  });

  it('honours the area filter', async () => {
    const p = project({ 'index.html': html('', '<img src="a">'), Dockerfile: 'FROM node:22\n' });
    const report = await analyzePerformance(p.root, { secretGlobs: [], areas: ['infrastructure'] });
    expect([...new Set(report.findings.map((f) => f.area))]).toEqual(['infrastructure']);
  });
});

const METRICS: Metrics = {
  findings: { error: 0, warning: 3, info: 0 },
  files_scanned: 1,
  images: { count: 0, total_bytes: 0, largest_bytes: 0 },
  bundle: null,
};

describe('thresholds', () => {
  const run = (t: Parameters<typeof evaluateThresholds>[0], measures: Parameters<typeof evaluateThresholds>[2] = []) =>
    evaluateThresholds(t, METRICS, measures, { frontend: true });

  it('by default only error findings fail', () => {
    expect(run({}).pass).toBe(true);
    expect(run({ max_warnings: 2 }).failures[0]?.reason).toBe('exceeded');
  });

  it('a configured threshold without measurement fails as unmeasured', () => {
    const result = run({ max_bundle_gzip_kb: 100, min_scores: { performance: 90 }, max_lcp_ms: 2500 }, [
      { name: 'a', status: 'unavailable', metrics: {} },
    ]);
    expect(result.failures.map((f) => f.reason)).toEqual(['unmeasured', 'unmeasured', 'unmeasured']);
  });

  it('takes the worst measured value', () => {
    const measures = [
      { name: 'a', status: 'measured' as const, metrics: { performance: 95, lcp_ms: 3000 } },
      { name: 'b', status: 'measured' as const, metrics: { performance: 80, rps: 10 } },
    ];
    const result = run(
      { min_scores: { performance: 90 }, max_lcp_ms: 2500, metrics: { 'b.rps': { min: 20 } } },
      measures,
    );
    expect(result.failures.map((f) => [f.threshold, f.actual])).toEqual([
      ['min_scores.performance', 80],
      ['max_lcp_ms', 3000],
      ['metrics.b.rps.min', 10],
    ]);
  });
});

const LIGHTHOUSE = JSON.stringify({
  categories: {
    performance: { score: 0.91 },
    accessibility: { score: 1 },
    seo: { score: 0.8 },
    'best-practices': { score: null },
  },
  audits: {
    'largest-contentful-paint': { numericValue: 2400.6 },
    'cumulative-layout-shift': { numericValue: 0.01234 },
    'total-blocking-time': { numericValue: 150 },
    'first-contentful-paint': { numericValue: 900 },
  },
});

describe('measure parsers', () => {
  it('reads Lighthouse scores and vitals', () => {
    expect(parseLighthouse(LIGHTHOUSE)).toEqual({
      performance: 91,
      accessibility: 100,
      seo: 80,
      lcp_ms: 2401,
      cls: 0.012,
      tbt_ms: 150,
      fcp_ms: 900,
    });
  });

  it('rejects malformed reports', () => {
    for (const bad of ['', 'x', 'null', '{}', '{"categories":{},"runtimeError":{"code":"NO_FCP"}}'])
      expect(() => parseLighthouse(bad)).toThrow();
  });

  it('reads JSON paths and regex numbers, ignoring what is not a number', () => {
    expect(
      parseMeasure({ parser: 'json', metrics: { p: 'a.b', q: 'a.c', r: 'constructor.name' } }, '{"a":{"b":2,"c":"x"}}'),
    ).toEqual({ p: 2 });
    expect(() => parseMeasure({ parser: 'json', metrics: {} }, '{')).toThrow();
    expect(
      parseMeasure({ parser: 'regex-number', metrics: { rps: 'rps: (\\S+)' } }, 'rps: 10\nrps: 12.5\nrps: abc'),
    ).toEqual({ rps: 12.5 });
    expect(() => parseMeasure({ parser: 'regex-number', metrics: { x: '(' } }, '')).toThrow();
  });
});

const CONFIG = `version: 1
performance:
  thresholds: { min_scores: { performance: 90 } }
  measures:
    lighthouse: { run: [node, lh.mjs], parser: lighthouse }
`;
/** Writes `ran` so a test can prove whether the command was executed. */
const SCRIPT = `import { writeFileSync } from 'node:fs';
writeFileSync('ran', '');
console.log(${JSON.stringify(LIGHTHOUSE)});
`;

describe('measures and trust (ADR-056)', () => {
  it('adding no measure leaves the command hash, binding and subject of existing projects unchanged', async () => {
    const base = 'version: 1\nvalidation:\n  checks:\n    t: { run: [node, t.js] }\n';
    const plain = await loadConfig(project({ 'foker.config.yaml': base }).root);
    const withThresholds = await loadConfig(
      project({ 'foker.config.yaml': `${base}performance:\n  thresholds: { max_errors: 1 }\n` }).root,
    );
    expect(withThresholds.commandsHash).toBe(plain.commandsHash);
    expect('measures' in plain.config.validation).toBe(false);
    // The formula in force before ADR-059, over exactly the fields it hashed.
    const legacy = {
      profiles: {},
      checks: { t: { timeout_s: 300, network: false, parser: 'generic', run: ['node', 't.js'] } },
    };
    expect(plain.commandsHash).toBe(
      hashCanonicalJson(JSON.stringify({ validation: legacy, env_allowlist: plain.policy.env_allowlist })),
    );
    const measured = await loadConfig(
      project({ 'foker.config.yaml': `${base}performance:\n  measures:\n    m: { run: [node, m.js], parser: json }\n` })
        .root,
    );
    expect(measured.commandsHash).not.toBe(plain.commandsHash);
  });

  it('binds measures like checks', async () => {
    const p = project({ 'foker.config.yaml': CONFIG, 'lh.mjs': SCRIPT });
    const loaded = await loadConfig(p.root);
    expect(hasRunChecks(loaded.config.validation)).toBe(true);
    const before = await resolveCommandBinding(p.root, loaded.config.validation);
    expect(before.checks['measure:lighthouse']?.kind).toBe('local-file');
    p.write('lh.mjs', `${SCRIPT}//`);
    expect((await resolveCommandBinding(p.root, loaded.config.validation)).digest).not.toBe(before.digest);
  });

  it('runs a measure only while the trust covers it', async () => {
    const p = project({ 'foker.config.yaml': CONFIG, 'lh.mjs': SCRIPT });
    const trustBaseDir = temp('perf-trust-');
    const run = () => runPerformance(p.root, { measure: true, trustBaseDir });
    const ran = () => existsSync(join(p.root, 'ran'));

    let report = await run();
    expect(report.measures[0]?.status).toBe('untrusted');
    expect(report.thresholds.failures[0]?.reason).toBe('unmeasured');
    expect(ran()).toBe(false);

    await approveLegacyTrust(p.root, { trustBaseDir });
    report = await run();
    expect(report.measures[0]).toMatchObject({ status: 'measured', metrics: { performance: 91 } });
    expect(report.thresholds.pass).toBe(true);
    rmSync(join(p.root, 'ran'));

    p.write('lh.mjs', `${SCRIPT}//edited`);
    expect((await run()).measures[0]?.status).toBe('untrusted');
    p.write('lh.mjs', SCRIPT);
    p.write('foker.config.yaml', CONFIG.replace('[node, lh.mjs]', '[node, lh.mjs, --x]'));
    expect((await run()).measures[0]?.status).toBe('untrusted');
    expect(ran()).toBe(false);
    const loaded = await loadConfig(p.root);
    expect((await trustState(p.root, loaded.commandsHash, { trustBaseDir })).trusted).toBe(false);
  });

  it('never turns a missing, failing or silent tool into a pass, nor reads a stale report', async () => {
    const config = `version: 1
performance:
  measures:
    gone: { run: [foker-no-such-tool], parser: lighthouse }
    broken: { run: [node, -e, "process.exit(3)"], parser: lighthouse }
    stale: { run: [node, -e, "0"], parser: lighthouse, report: old.json }
    escape: { run: [node, -e, "0"], parser: lighthouse, report: ../x.json }
    written: { run: [node, w.mjs], parser: lighthouse, report: new.json }
`;
    const p = project({
      'foker.config.yaml': config,
      'old.json': LIGHTHOUSE,
      'w.mjs': `import { writeFileSync } from 'node:fs';\nwriteFileSync('new.json', ${JSON.stringify(LIGHTHOUSE)});\n`,
    });
    const trustBaseDir = temp('perf-trust-');
    await approveLegacyTrust(p.root, { trustBaseDir });
    const report = await runPerformance(p.root, { measure: true, trustBaseDir });
    expect(Object.fromEntries(report.measures.map((m) => [m.name, m.status]))).toEqual({
      broken: 'failed',
      escape: 'invalid',
      gone: 'unavailable',
      stale: 'invalid',
      written: 'measured',
    });
  });
});

describe('baseline and fixes', () => {
  it('compares before and after and flags regressions', async () => {
    const p = project({ 'index.html': html(GOOD_HEAD, '<img src="a.png">') });
    await saveBaseline(p.root, await runPerformance(p.root));
    const before = await loadBaseline(p.root);
    p.write('index.html', html(GOOD_HEAD, '<img src="a.png" alt=""><button></button>'));
    if (!before) throw new Error('no baseline');
    const comparison = compareReports(before, await runPerformance(p.root));
    expect(comparison.resolved_findings).toContain('PERF-A11Y-001 index.html');
    expect(comparison.new_findings).toContain('PERF-A11Y-004 index.html');
    expect(comparison.regressions).toContain('PERF-A11Y-004 index.html');
  });

  it('compares a filtered run only over the areas it analysed', async () => {
    const p = project({ 'index.html': html('', '<img src="a.png">'), Dockerfile: 'FROM node:22\n' });
    const full = await runPerformance(p.root);
    const comparison = compareReports(full, await runPerformance(p.root, { areas: ['infrastructure'] }));
    expect(comparison.regressions).toEqual([]);
    expect(comparison.resolved_findings).toEqual([]);
    expect(comparison.rows.filter((r) => r.before !== r.after)).toEqual([]);
  });

  it('refuses a malformed baseline', async () => {
    for (const bad of ['{', '{"schema":"other"}']) {
      const p = project({ '.foker/performance/baseline.json': bad });
      await expect(loadBaseline(p.root)).rejects.toThrow(/baseline/);
    }
  });

  const FILES = {
    'foker.config.yaml': 'version: 1\nperformance:\n  lang: es\n',
    Dockerfile: 'FROM node:22-slim\n',
    'a.css': '@font-face {\n  font-family: x;\n}\n',
    'p.png': png(640, 480),
    'index.html': '<html><body><img src="p.png" alt=""></body></html>\n',
  };

  it('applies only safe fixes, on a clean tree, and previews with dry-run', async () => {
    const p = project(FILES);
    await expect(fixPerformance(p.root, await runPerformance(p.root))).rejects.toThrow(/Git/);
    git(p.root, 'init', '-q');
    await expect(fixPerformance(p.root, await runPerformance(p.root))).rejects.toThrow(/clean/);
    git(p.root, 'add', '-A');
    git(p.root, 'commit', '-qm', 'base');
    const report = await runPerformance(p.root);
    const preview = await fixPerformance(p.root, report, { dryRun: true });
    expect(preview.applied.map((f) => f.id).sort()).toEqual([
      'PERF-FE-003',
      'PERF-FE-007',
      'PERF-INF-003',
      'PERF-SEO-003',
    ]);
    expect(existsSync(join(p.root, '.dockerignore'))).toBe(false);
    await fixPerformance(p.root, report);
    expect(readFileSync(join(p.root, 'index.html'), 'utf8')).toBe(
      '<html lang="es"><body><img width="640" height="480" src="p.png" alt=""></body></html>\n',
    );
    expect(readFileSync(join(p.root, 'a.css'), 'utf8')).toContain('@font-face {\n  font-display: swap;\n');
    expect(existsSync(join(p.root, '.foker/performance/fixes.json'))).toBe(true);
    const after = await runPerformance(p.root);
    expect(after.findings.filter((f) => f.auto_fixable)).toEqual([]);
  });

  it('does not add dimensions when a stylesheet sizes images, nor lang without configuration', async () => {
    const p = project({
      'a.css': 'img { max-width: 100%; }',
      'p.png': png(640, 480),
      'index.html': '<html><img src="p.png" alt=""></html>',
    });
    git(p.root, 'init', '-q');
    git(p.root, 'add', '-A');
    git(p.root, 'commit', '-qm', 'base');
    expect((await fixPerformance(p.root, await runPerformance(p.root))).applied).toEqual([]);
  });
});
