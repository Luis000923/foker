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
import { writeIfUnchanged } from '../src/performance/fix.js';
import { fixPerformance, runPerformance } from '../src/performance/index.js';
import { parseLighthouse, parseMeasure } from '../src/performance/measure.js';
import { handlerBodies, lineAt, scanTags } from '../src/performance/scan.js';
import { evaluateThresholds } from '../src/performance/thresholds.js';
import { AREAS, type Metrics } from '../src/performance/types.js';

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
    evaluateThresholds(t, METRICS, measures, { areas: AREAS });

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

  it('refuses a malformed baseline with a clear error (review 15)', async () => {
    const shape = (part: string) => `{"schema":"foker.performance/1","areas":[],"measures":[],${part}}`;
    for (const bad of [
      '{',
      'null',
      '{"schema":"other"}',
      shape('"findings":[null],"metrics":{"findings":{}}'),
      shape('"findings":[],"metrics":{"findings":{}}'),
      shape('"findings":[],"metrics":{"images":{"total_bytes":0},"bundle":{}}'),
    ]) {
      const p = project({ '.foker/performance/baseline.json': bad });
      await expect(loadBaseline(p.root)).rejects.toMatchObject({ code: 'FKR-INP-001' });
    }
  });

  const commit = (root: string) => {
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'base');
  };
  const fix = async (root: string, options: { dryRun?: boolean } = {}) =>
    (await fixPerformance(root, await runPerformance(root), options)).applied;
  const read = (root: string, path: string) => readFileSync(join(root, path));
  const PNG = png(640, 480);
  const PAGE = '<!doctype html>\n<html><body><img src="p.png" alt=""></body></html>\n';
  const LANG = 'version: 1\nperformance:\n  lang: es\n';

  it('adds only lang, on a clean tree, and previews with dry-run', async () => {
    const p = project({
      'foker.config.yaml': LANG,
      Dockerfile: 'FROM node:22-slim\n',
      'p.png': PNG,
      'index.html': PAGE,
    });
    await expect(fix(p.root)).rejects.toThrow(/Git/);
    git(p.root, 'init', '-q');
    await expect(fix(p.root)).rejects.toThrow(/clean/);
    git(p.root, 'add', '-A');
    git(p.root, 'commit', '-qm', 'base');
    expect((await fix(p.root, { dryRun: true })).map((f) => f.id)).toEqual(['PERF-SEO-003']);
    expect(read(p.root, 'index.html').toString()).toBe(PAGE);
    expect(existsSync(join(p.root, '.foker'))).toBe(false);
    await fix(p.root);
    expect(read(p.root, 'index.html').toString()).toBe(PAGE.replace('<html>', '<html lang="es">'));
    expect(existsSync(join(p.root, '.dockerignore'))).toBe(false);
  });

  it('never writes dimensions, only suggests them (review 2: CSS comments, any stylesheet)', async () => {
    const page = PAGE.replace('<body>', '<head><style>.a{/* } */width:100%}</style></head><body>');
    const p = project({ 'foker.config.yaml': LANG, 'p.png': PNG, 'index.html': page });
    commit(p.root);
    const report = await runPerformance(p.root);
    const size = report.findings.find((f) => f.id === 'PERF-FE-003');
    expect(size).toMatchObject({ auto_fixable: false, fix: expect.stringContaining('width="640" height="480"') });
    expect((await fix(p.root)).map((f) => f.id)).toEqual(['PERF-SEO-003']);
    expect(read(p.root, 'index.html').toString()).not.toContain('width="640"');
  });

  it('works when the root is reached through a link', async () => {
    const p = project({ 'index.html': 'x' });
    const link = join(temp(), 'link');
    symlinkSync(p.root, link, 'junction');
    await saveBaseline(link, await runPerformance(link));
    expect(await loadBaseline(link)).not.toBeNull();
    expect(await writeIfUnchanged(link, 'index.html', 'x', 'y')).toBe(true);
  });

  it('does not overwrite a file changed since it was checked (review 6)', async () => {
    const p = project({ 'index.html': 'edited meanwhile' });
    expect(await writeIfUnchanged(p.root, 'index.html', 'checked', 'fixed')).toBe(false);
    expect(read(p.root, 'index.html').toString()).toBe('edited meanwhile');
    expect(await writeIfUnchanged(p.root, 'index.html', 'edited meanwhile', 'fixed')).toBe(true);
  });

  it('never edits markup inside script, style, comment, template or attribute strings (review 1)', async () => {
    const inert =
      '<script>const t = "<html><img src=\'p.png\'>";</script><!-- <img src="p.png"> -->' +
      '<template><img src="p.png"></template><div data-x="<img src=\'p.png\'>"></div>';
    const p = project({
      'foker.config.yaml': LANG,
      'p.png': PNG,
      'index.html': `<!doctype html>\n<html lang="en"><body>${inert}</body></html>\n`,
    });
    commit(p.root);
    expect(await fix(p.root)).toEqual([]);
  });

  it('never edits ignored, excluded or modified files (review 2)', async () => {
    const p = project({ 'foker.config.yaml': LANG, 'p.png': PNG, 'index.html': PAGE });
    commit(p.root);
    p.write('.git/info/exclude', 'local.html\n');
    p.write('local.html', PAGE);
    expect((await fix(p.root)).map((f) => f.path)).toEqual(['index.html']);
    expect(read(p.root, 'local.html').toString()).toBe(PAGE);
  });

  it('never rewrites a file that is not exact UTF-8 (review 3)', async () => {
    const latin1 = Buffer.from(PAGE.replace('alt=""', 'alt="año"'), 'latin1');
    const p = project({ 'foker.config.yaml': LANG, 'p.png': PNG, 'index.html': latin1 });
    commit(p.root);
    expect(await fix(p.root)).toEqual([]);
    expect(read(p.root, 'index.html').equals(latin1)).toBe(true);
  });

  it('never edits protected, vendored, generated or minified files (review 4)', async () => {
    const p = project({
      'foker.config.yaml': `${LANG}policy:\n  protected_paths: ["locked.html"]\n`,
      'p.png': PNG,
      'locked.html': PAGE,
      'vendor/a.html': PAGE.replace('p.png', '../p.png'),
      'gen.html': PAGE.replace('<html>', '<!-- @generated -->\n<html>'),
      'min.html': `<!doctype html><html><body><img src="p.png">${'<b></b>'.repeat(400)}</body></html>`,
    });
    commit(p.root);
    expect(await fix(p.root)).toEqual([]);
  });

  it('never edits CSS, so no font-display is ever duplicated (review 13)', async () => {
    const css = '@font-face {\n  font-family: x;\n}\n';
    const p = project({ 'foker.config.yaml': LANG, 'a.css': css });
    commit(p.root);
    expect(await fix(p.root)).toEqual([]);
    expect(read(p.root, 'a.css').toString()).toBe(css);
  });
});

describe('partial data never passes a configured threshold (review 6, 16)', () => {
  const config = (body: string) => ({ 'foker.config.yaml': `version: 1\nperformance:\n${body}` });
  const reasons = async (root: string, options: Parameters<typeof runPerformance>[1] = {}) =>
    (await runPerformance(root, options)).thresholds.failures.map((f) => [f.threshold, f.reason]);

  it('a file too large to read', async () => {
    const p = project({ ...config('  thresholds: { max_errors: 0 }\n'), 'big.html': 'x'.repeat(1024 * 1024 + 1) });
    expect(await reasons(p.root)).toContainEqual(['max_errors', 'partial']);
  });

  it('an area that was not analysed is listed as not evaluated', async () => {
    const p = project(config('  thresholds: { max_image_kb: 10, max_errors: 3 }\n'));
    expect(await reasons(p.root, { areas: ['infrastructure'] })).toEqual([
      ['max_errors', 'partial'],
      ['max_image_kb', 'not_evaluated'],
    ]);
  });

  it('counts errors beyond the cap of listed findings', async () => {
    const p = project({ 'index.html': html(GOOD_HEAD, '<img src="a.png">\n'.repeat(1100)) });
    const report = await runPerformance(p.root);
    expect(report.findings).toHaveLength(1000);
    expect(report.metrics.findings.error).toBe(1100);
  });

  it('one failed measure among several, and an untrusted requested measure', async () => {
    const p = project({
      ...config(
        '  measures:\n    a: { run: [node, a.mjs], parser: json, metrics: { performance: s } }\n' +
          '    b: { run: [node, b.mjs], parser: json, metrics: { performance: s } }\n' +
          '  thresholds: { min_scores: { performance: 1 } }\n',
      ),
      'a.mjs': 'console.log(JSON.stringify({ s: 5 }))',
      'b.mjs': 'process.exit(1)',
    });
    const trustBaseDir = temp('perf-trust-');
    const untrusted = await runPerformance(p.root, { measure: true, requireMeasures: true, trustBaseDir });
    expect(untrusted.thresholds.pass).toBe(false);
    expect(untrusted.thresholds.failures.map((f) => f.threshold)).toContain('measure:a');
    await approveLegacyTrust(p.root, { trustBaseDir });
    expect(await reasons(p.root, { measure: true, trustBaseDir })).toContainEqual([
      'min_scores.performance',
      'partial',
    ]);
  });
});

describe('markup reading (review 4, 5)', () => {
  const noAlt = async (path: string, text: string) =>
    (await analyze(project({ [path]: text }).root)).findings.filter((f) => f.id === 'PERF-A11Y-001').length;

  it('an apostrophe or a URL in JSX text hides no element', async () => {
    const jsx = (body: string) => `export const A = () => <p>${body}</p>;`;
    expect(await noAlt('src/A.tsx', jsx(`Don't <img src="a.png" /> won't`))).toBe(1);
    expect(await noAlt('src/T.tsx', 'export const t = html`<img src="a.png">`;')).toBe(0);
    expect(await noAlt('src/B.tsx', jsx('see http://x <img src="a.png" />'))).toBe(1);
    expect(await noAlt('src/C.tsx', `const s = '<img>'; const t = x ? "<img>" : y; const f = () => '<img>';`)).toBe(0);
  });

  it('bound alt attributes count as alt', async () => {
    for (const alt of ['[alt]="a"', '[attr.alt]="a"', ':alt="a"', 'v-bind:alt="a"'])
      expect(await noAlt('index.html', `<img src="a.png" ${alt}>`), alt).toBe(0);
  });
});

describe('noise (review 8, 11, 12)', () => {
  const run = async (files: Record<string, string | Buffer>) => (await analyze(project(files).root)).findings;
  const errors = async (files: Record<string, string | Buffer>) =>
    (await run(files)).filter((f) => f.severity === 'error').map((f) => `${f.id} ${f.path}`);

  it('reports errors only for real HTML files and real JSX', async () => {
    const img = '<img src="a.png">';
    expect(
      await errors({
        'src/a.ts': `const x = '${img}';`,
        'src/b.tsx': `const x = "${img}"; // ${img}\nexport const B = () => null;`,
        'index.html': html(GOOD_HEAD, `<script>const s = '${img}';</script>`),
        'tests/a.html': img,
        'fixtures/a.html': img,
        'bench/app/a.html': img,
        'docs/a.html': img,
        'vendor/a.html': img,
        'dist2/a.min.html': img,
        'gen/a.html': `<!-- DO NOT EDIT -->${img}`,
        'src/C.vue': `<template>${img}</template>`,
      }),
    ).toEqual([]);
    expect(await errors({ 'src/A.tsx': `export const A = () => ${img.slice(0, -1)} />;` })).toEqual([
      'PERF-A11Y-001 src/A.tsx',
    ]);
  });

  it('flags independent I/O only in handlers, as a note', async () => {
    const loop = 'for (const u of users) { await fetch(u); }';
    const handler = (body: string) => `export async function h(req: R, res: S) { ${body} }`;
    const found = async (text: string, path = 'src/routes/a.ts') =>
      (await run({ [path]: text })).filter((f) => f.id === 'PERF-BE-001');
    expect((await found(handler(loop)))[0]?.severity).toBe('info');
    expect(await found(`export async function job() { ${loop} }`, 'src/jobs/a.ts')).toEqual([]);
    expect(await found(handler('for (let attempt = 0; attempt < 3; attempt++) { await fetch(u); }'))).toEqual([]);
    expect(await found(handler('let next = url; for (const p of pages) { next = await fetch(next); }'))).toEqual([]);
  });

  it('accepts factories and module-level reads', async () => {
    const found = await run({
      'src/routes/a.ts':
        "const c = readFileSync('c');\nexport function makePool() {\n  return new Pool();\n}\n" +
        'export function h(req: R, res: S) {\n  res.send(c);\n}\n',
    });
    expect(found.filter((f) => ['PERF-DB-004', 'PERF-BE-002'].includes(f.id))).toEqual([]);
    expect(handlerBodies('function h(req, res) { x() }')).toHaveLength(1);
  });

  it('detects the N+1 shapes the review found missing', async () => {
    const found = await run({
      'src/a.ts':
        'export const a = (users: U[]) => Promise.all(users.map((u) => prisma.post.findMany({ where: { u } })));\n' +
        'export async function b(users: U[], db: D) {\n  for (const u of users) await db.post.create({ data: u });\n' +
        "  for (const u of users) await pool.query('select 1', [u]);\n}\n",
    });
    expect(found.filter((f) => f.id === 'PERF-DB-002').map((f) => f.line)).toEqual([1, 3, 4]);
  });

  it('a heavy image nobody serves is not an error', async () => {
    const image = png(10, 10, 1100 * 1024);
    expect(await errors({ 'assets/logo.png': image, 'docs/a.html': '<img src="../assets/logo.png" alt="">' })).toEqual(
      [],
    );
    expect(await errors({ 'public/a.png': image })).toEqual(['PERF-FE-001 public/a.png']);
  });
});

describe('speed (review 9, 10)', () => {
  it('is linear on inputs that made patterns quadratic', async () => {
    const p = project({
      'a.ts': `express.static(${'a'.repeat(400_000)}`,
      'b.html': '<a x="'.repeat(40_000),
      'c.sql': `CREATE TABLE t (${'(a '.repeat(60_000)}`,
      'd.ts': `${"'".repeat(1)}${'\n"'.repeat(100_000)}`,
    });
    const start = Date.now();
    await analyze(p.root);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(lineAt('a\nb\nc', 4)).toBe(3);
    expect(scanTags('<a x="<b>"><c>').tags.map((t) => t.name)).toEqual(['a', 'c']);
  }, 30_000);

  it('handles 5000 files and 150 dependencies under 10 seconds', async () => {
    const dependencies = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`dep-${i}`, '1']));
    const p = project({ 'package.json': JSON.stringify({ dependencies }) });
    // 40 lines with 10 symbols, about what real code has. All 40 exporting the same name was not valid TypeScript and
    // made a map of 200,000 symbols: on macOS Intel its memory, and not the files, took most of the time.
    const body = Array.from({ length: 40 }, (_, i) =>
      i % 4 ? `check(value${i - (i % 4)}, ${i});\n` : `export const value${i} = ${i};\n`,
    ).join('');
    for (let i = 0; i < 5000; i++) p.write(`src/m${i}.ts`, body);
    const start = Date.now();
    const report = await analyzePerformance(p.root, { secretGlobs: [], areas: ['dependencies'] });
    expect(report.findings.filter((f) => f.id === 'PERF-DEP-001')).toHaveLength(150);
    // About 5 s alone; the bound leaves room for a loaded machine running the whole suite.
    expect(Date.now() - start).toBeLessThan(30_000);
  }, 60_000);
});
