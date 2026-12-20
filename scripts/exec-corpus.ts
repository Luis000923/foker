#!/usr/bin/env node
/**
 * Genera el corpus de `pnpm bench:exec` (bench/exec-corpus/): salidas REALES de tsc, Biome, Vitest,
 * cargo check/clippy/test y de los checks integrados de seguridad, tal como las vería un agente
 * (stdout y stderr juntos), más el «gold» de diagnósticos esperados:
 *   - del formato máquina de la misma herramienta cuando existe (Biome --reporter=json,
 *     Vitest --reporter=json, cargo --message-format=json, hallazgos estructurados de Foker);
 *   - del formato canónico `--pretty false` en tsc;
 *   - anotado a mano en los casos sintéticos sin formato máquina estable (cargo test).
 * Rutas absolutas, $HOME y el usuario se sustituyen por marcadores. Se ejecuta una vez y el corpus
 * queda congelado en git; el benchmark no vuelve a ejecutar herramientas.
 *
 * Uso: node scripts/exec-corpus.ts [--only nombre]
 */
import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBuilt } from './lib/built.mjs';

interface Run {
  text: string;
  exit_code: number | null;
  signal: string | null;
}
interface Gold {
  code: string;
  key: string;
  severity?: string;
}
interface FindingLike {
  severity?: string;
  rule?: string;
  code?: string;
  file?: string;
  line?: number;
  message: string;
}

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(repo, 'bench/exec-corpus');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
const tmp = mkdtempSync(join(tmpdir(), 'foker-exec-corpus-'));
const bin = (name: string) => join(repo, 'node_modules/.bin', name);
const repoTarget = process.env['CARGO_TARGET_DIR'] || join(homedir(), '.cache/foker-wt/target-fsde');
mkdirSync(out, { recursive: true });

function sanitize(text: string): string {
  let s = text.replaceAll(tmp, '<tmp>').replaceAll(repo, '<repo>').replaceAll(homedir(), '~');
  const user = userInfo().username;
  if (user.length > 2) s = s.replaceAll(user, '<user>');
  return s;
}
// No shell: stdout and stderr share one file descriptor, so their interleaving is preserved.
let captureCounter = 0;
function sh(argv: string[], cwd: string, env: Record<string, string> = {}, timeoutKill?: number): Run {
  const [file, ...args] = argv as [string, ...string[]];
  // 'w+': the output is read back through the same descriptor, so the path is never reopened.
  const fd = openSync(join(tmp, `capture-${captureCounter++}.log`), 'w+');
  try {
    const r = spawnSync(file, args, {
      cwd,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', CI: 'true', ...env },
      stdio: ['ignore', fd, fd],
      ...(timeoutKill ? { timeout: timeoutKill * 1000, killSignal: 'SIGKILL' as const } : {}),
    });
    const buffer = Buffer.alloc(fstatSync(fd).size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    // A timeout kills the child with SIGKILL: the agent would see the child dead by SIGKILL.
    const killed = Boolean(timeoutKill) && r.signal === 'SIGKILL';
    return {
      text: buffer.toString('utf8', 0, offset),
      exit_code: killed ? null : r.status,
      signal: killed ? 'SIGKILL' : (r.signal ?? null),
    };
  } finally {
    closeSync(fd);
  }
}
function machine(argv: string[], cwd: string, env: Record<string, string> = {}): string {
  const [file, ...args] = argv as [string, ...string[]];
  return spawnSync(file, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, NO_COLOR: '1', CI: 'true', ...env },
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  }).stdout;
}
function save(name: string, meta: Record<string, string>, run: Run, gold: Gold[]) {
  if (only && only !== name) return;
  writeFileSync(join(out, `${name}.log`), sanitize(run.text));
  const entry = { name, ...meta, exit_code: run.exit_code, signal: run.signal, gold };
  writeFileSync(join(out, `${name}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  console.log(`${name}: exit=${run.exit_code} signal=${run.signal ?? '-'} ${run.text.length} B, gold ${gold.length}`);
}
const write = (dir: string, files: Record<string, string>) => {
  mkdirSync(dir, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};

// ---------- TypeScript ----------
const tsGold = (text: string): Gold[] =>
  text
    .split('\n')
    .filter((l) => l.includes(': error TS'))
    .map((l) => {
      const file = l.slice(0, l.indexOf('('));
      const line = l.slice(l.indexOf('(') + 1, l.indexOf(','));
      const code = l.slice(l.indexOf('error TS') + 6).split(':')[0] ?? '';
      return { code, key: `${sanitize(file)}:${line}` };
    });
const tsconfig = JSON.stringify({
  compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'NodeNext' },
});
{
  const dir = join(tmp, 'ts-fail');
  write(dir, {
    'tsconfig.json': tsconfig,
    'a.ts': [
      "export const n: number = 'x';",
      'export function f(s: string) { return s.toFixed(2); }',
      "import { nada } from './nope.js';",
      'export const u = nada + desconocida;',
      'export function g(x?: { a: number }) { return x.a; }',
      'export const arr: string[] = [1, 2];',
    ].join('\n'),
  });
  const run = sh([bin('tsc'), '-p', '.', '--pretty', 'false'], dir);
  save('tsc-fail', { tool: 'tsc', check: 'typecheck', case: 'fail' }, run, tsGold(run.text));
}
{
  const dir = join(tmp, 'ts-rep');
  const body = Array.from({ length: 400 }, (_, i) => `export const v${i}: number = 's${i}';`).join('\n');
  write(dir, { 'tsconfig.json': tsconfig, 'rep.ts': body });
  const run = sh([bin('tsc'), '-p', '.', '--pretty', 'false'], dir);
  save('tsc-repetitive', { tool: 'tsc', check: 'typecheck', case: 'repetitive' }, run, tsGold(run.text));
}
save(
  'tsc-pass-repo',
  { tool: 'tsc', check: 'typecheck', case: 'pass', source: 'pnpm typecheck' },
  sh(['pnpm', 'typecheck'], repo),
  [],
);

// ---------- Biome ----------
{
  const dir = join(tmp, 'biome-fail');
  write(dir, {
    'a.js': 'let a = 1;\nif (a == 2) { console.log(a) }\n',
    'b.js': 'export function f(x) {\n  debugger;\n  return x\n}\n',
    'c.js': 'var y = 2\nexport default y\n',
  });
  const run = sh([bin('biome'), 'check', '.'], dir);
  const json = JSON.parse(machine([bin('biome'), 'check', '--reporter=json', '.'], dir).trim());
  const gold: Gold[] = (
    json.diagnostics as { category: string; severity: string; location?: { path: string; start?: { line: number } } }[]
  ).map((d) => ({
    code: d.category,
    // `format` no tiene línea útil (Biome informa 0): la clave es el archivo.
    key:
      d.location?.start && d.category !== 'format'
        ? `${d.location.path}:${d.location.start.line}`
        : (d.location?.path ?? ''),
    severity: d.severity,
  }));
  save('biome-fail', { tool: 'biome', check: 'lint', case: 'fail' }, run, gold);
}
save(
  'biome-pass-repo',
  { tool: 'biome', check: 'lint', case: 'pass', source: 'pnpm lint' },
  sh(['pnpm', 'lint'], repo),
  [],
);

// ---------- Vitest ----------
{
  const dir = join(tmp, 'vt-fail');
  write(dir, {
    'package.json': '{"type":"module"}',
    'suma.test.js': [
      "import { describe, expect, test } from 'vitest';",
      "describe('suma', () => {",
      ...Array.from(
        { length: 12 },
        (_, i) => `  test('caso ${i}', () => { expect(${i} + 1).toBe(${i % 4 === 0 ? i + 2 : i + 1}); });`,
      ),
      '});',
    ].join('\n'),
    'otro.test.js': [
      "import { expect, test } from 'vitest';",
      "test('lanza', () => { throw new TypeError('valor indefinido'); });",
      "test('ok', () => { expect(true).toBe(true); });",
    ].join('\n'),
  });
  const run = sh([bin('vitest'), 'run', '--root', '.'], dir);
  machine([bin('vitest'), 'run', '--root', '.', '--reporter=json', `--outputFile=${join(tmp, 'vt.json')}`], dir);
  const json = JSON.parse(readFileSync(join(tmp, 'vt.json'), 'utf8')) as {
    testResults: { assertionResults: { status: string; title: string }[] }[];
  };
  const gold: Gold[] = json.testResults.flatMap((t) =>
    t.assertionResults.filter((a) => a.status === 'failed').map((a) => ({ code: 'vitest/fail', key: a.title })),
  );
  save('vitest-fail', { tool: 'vitest', check: 'test-ts', case: 'fail' }, run, gold);
}
{
  const dir = join(tmp, 'vt-hang');
  write(dir, {
    'package.json': '{"type":"module"}',
    'cuelga.test.js':
      "import { test } from 'vitest';\ntest('cuelga', async () => { console.log('esperando'); await new Promise(() => {}); }, 120000);\n",
  });
  save(
    'vitest-interrupted',
    { tool: 'vitest', check: 'test-ts', case: 'interrupted' },
    sh([bin('vitest'), 'run', '--root', '.'], dir, {}, 6),
    [],
  );
}
save(
  'vitest-pass-repo-verbose',
  { tool: 'vitest', check: 'test-ts', case: 'large-pass', source: 'pnpm exec vitest run --reporter=verbose' },
  sh(['pnpm', 'exec', 'vitest', 'run', '--reporter=verbose'], repo),
  [],
);

// ---------- Cargo ----------
const crate = (dir: string, lib: string) =>
  write(dir, {
    'Cargo.toml': '[package]\nname = "corpus"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n',
    'src/lib.rs': lib,
  });
interface CargoMessage {
  level: string;
  code?: { code: string } | null;
  spans: { is_primary: boolean; file_name: string; line_start: number }[];
}
const cargoGold = (dir: string, sub: string, levels: string[]): Gold[] =>
  machine(['cargo', sub, '--offline', '--message-format=json'], dir, { CARGO_TARGET_DIR: join(tmp, 'target') })
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as { reason: string; message: CargoMessage })
    .filter((m) => m.reason === 'compiler-message' && levels.includes(m.message.level))
    .map((m) => m.message)
    .flatMap((m) => {
      const span = m.spans.find((s) => s.is_primary);
      return span
        ? [{ code: m.code?.code ?? m.level, key: `${span.file_name}:${span.line_start}`, severity: m.level }]
        : [];
    });
{
  const dir = join(tmp, 'rs-check');
  crate(
    dir,
    [
      'pub fn a() -> u32 { "texto" }',
      'pub fn b() -> u32 { valor_inexistente }',
      'pub fn c(x: Option<u32>) -> u32 { x + 1 }',
      'pub fn d() { let v: Vec<u32> = Vec::new(); v.push(1); }',
    ].join('\n'),
  );
  const env = { CARGO_TARGET_DIR: join(tmp, 'target') };
  const run = sh(['cargo', 'check', '--offline'], dir, env);
  save(
    'cargo-check-fail',
    { tool: 'cargo-check', check: 'check-rust', case: 'fail' },
    run,
    cargoGold(dir, 'check', ['error']),
  );
}
{
  const dir = join(tmp, 'rs-clippy');
  const fns = Array.from({ length: 60 }, (_, i) => `pub fn f${i}(x: u32) -> u32 { return x + ${i}; }`);
  crate(
    dir,
    [...fns, 'pub fn g(v: &Vec<u32>) -> usize { v.len() }', 'pub fn h(s: String) -> String { s.clone() }'].join('\n'),
  );
  const env = { CARGO_TARGET_DIR: join(tmp, 'target') };
  const run = sh(['cargo', 'clippy', '--offline'], dir, env);
  save(
    'clippy-repetitive',
    { tool: 'clippy', check: 'clippy', case: 'repetitive' },
    run,
    cargoGold(dir, 'clippy', ['warning', 'error']),
  );
}
{
  const dir = join(tmp, 'rs-test');
  const failing = ['t02', 't05', 't09'];
  crate(
    dir,
    [
      'pub fn doble(x: i32) -> i32 { x * 2 }',
      '#[cfg(test)]',
      'mod tests {',
      '    use super::*;',
      ...Array.from(
        { length: 12 },
        (_, i) =>
          `    #[test] fn t${String(i).padStart(2, '0')}() { assert_eq!(doble(${i}), ${failing.includes(`t${String(i).padStart(2, '0')}`) ? i * 2 + 1 : i * 2}); }`,
      ),
      '}',
    ].join('\n'),
  );
  const run = sh(['cargo', 'test', '--offline'], dir, { CARGO_TARGET_DIR: join(tmp, 'target') });
  save(
    'cargo-test-fail',
    { tool: 'cargo-test', check: 'test-rust', case: 'fail', gold_source: 'manual' },
    run,
    failing.map((t) => ({ code: 'cargo-test/fail', key: `tests::${t}` })),
  );
}
const repoEnv = { CARGO_TARGET_DIR: repoTarget };
save(
  'cargo-check-pass-repo',
  { tool: 'cargo-check', check: 'check-rust', case: 'pass', source: 'cargo check --workspace' },
  sh(['cargo', 'check', '--workspace'], repo, repoEnv),
  [],
);
save(
  'clippy-pass-repo',
  { tool: 'clippy', check: 'clippy', case: 'pass', source: 'cargo clippy --workspace --all-targets' },
  sh(['cargo', 'clippy', '--workspace', '--all-targets'], repo, repoEnv),
  [],
);
save(
  'cargo-test-pass-repo',
  { tool: 'cargo-test', check: 'test-rust', case: 'large-pass', source: 'cargo test --workspace' },
  sh(['cargo', 'test', '--workspace'], repo, repoEnv),
  [],
);

// ---------- Checks integrados de seguridad (misma forma de línea que foker exec) ----------
// FSDE-P2-08: tipos del código fuente del candidato; en ejecución, `dist/` comprobado.
const engine = await loadBuilt<typeof import('../packages/engine/src/index.js')>('engine');
const policy = await loadBuilt<typeof import('../packages/policy/src/index.js')>('policy');
const findingLine = (f: FindingLike) =>
  `${f.severity === 'warning' ? 'warning' : 'error'} ${f.rule ?? f.code ?? 'finding'} ${f.file ? `${f.file}:${f.line ?? 1} ` : ''}${f.message}`;
const findingGold = (findings: FindingLike[]): Gold[] =>
  findings.map((f) => ({
    code: f.rule ?? f.code ?? 'finding',
    key: f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : f.message,
    ...(f.severity ? { severity: f.severity } : {}),
  }));
{
  // Secretos falsos construidos por concatenación: este script no contiene ninguno literal.
  const fake = ['AKIA', 'Z'.repeat(16)].join('');
  const gh = ['ghp', '_', 'a1B2'.repeat(9)].join('');
  const text = `const k = "${fake}";\nconst ok = 1;\nconst t = "${gh}";\n`;
  const findings = policy.scanText(text, { file: 'src/config.js' });
  const lines = [...findings.map(findingLine), `${findings.length} secretos detectados en 1 archivo.`];
  save(
    'secret-scan-fail',
    { tool: 'secret-scan', check: 'secrets', case: 'fail', source: 'scanText (mismo formato que foker exec)' },
    { text: `${lines.join('\n')}\n`, exit_code: findings.length ? 1 : 0, signal: null },
    findingGold(findings),
  );
}
{
  const dir = join(tmp, 'sec');
  write(dir, {
    'package.json': '{"name":"x","type":"module"}',
    'src/app.js': [
      "import { exec } from 'node:child_process';",
      // Interpolación construida por partes: es el código inseguro del fixture, no de este script.
      `export function run(req) { exec(\`ls $${'{'}req.query.dir}\`); }`,
      // Partido para que el análisis estático del propio repo no marque este script.
      `export function render(el, html) { el.inner${'HTML'} = html; }`,
      `export function calc(s) { return ev${'al'}(s); }`,
    ].join('\n'),
  });
  const report = await engine.checkSecurity(dir);
  const failed = report.findings.some((f) => f.severity === 'error');
  const lines = [
    ...report.findings.map(findingLine),
    `Static Automatable Security Controls (OWASP ASVS L2 Subset): ${report.scanned} archivos analizados.`,
  ];
  save(
    'static-security-fail',
    { tool: 'static-security', check: 'static-security', case: 'fail', source: 'checkSecurity' },
    { text: `${lines.join('\n')}\n`, exit_code: failed ? 1 : 0, signal: null },
    findingGold(report.findings),
  );
  const own = await engine.checkSecurity(repo);
  const ownLines = [
    ...own.findings.map(findingLine),
    `Static Automatable Security Controls (OWASP ASVS L2 Subset): ${own.scanned} archivos analizados.`,
  ];
  save(
    'static-security-repo',
    {
      tool: 'static-security',
      check: 'static-security',
      case: own.findings.length ? 'fail' : 'pass',
      source: 'checkSecurity(repo)',
    },
    {
      text: `${ownLines.join('\n')}\n`,
      exit_code: own.findings.some((f) => f.severity === 'error') ? 1 : 0,
      signal: null,
    },
    findingGold(own.findings),
  );
  const deps = await engine.runDependencyCheck(repo, 'dependency-security', undefined);
  save(
    'dependency-security-repo',
    {
      tool: 'dependency-security',
      check: 'dependency-security',
      case: deps.status === 'pass' ? 'pass' : 'fail',
      source: 'runDependencyCheck(repo)',
    },
    {
      text: `${[...deps.findings.map(findingLine), deps.output_tail].join('\n')}\n`,
      exit_code: deps.exit_code,
      signal: null,
    },
    findingGold(deps.findings),
  );
}
// Comando interrumpido por señal sin diagnósticos estructurados.
save(
  'killed-loop',
  { tool: 'generic', check: 'build', case: 'interrupted' },
  sh(['node', '-e', "let i=0;setInterval(()=>console.log('compilando paso '+(i++)),20)"], tmp, {}, 2),
  [],
);
// Formato del repo para los JSON del corpus (sin excepciones en biome.json).
spawnSync(bin('biome'), ['format', '--write', out]);
// El directorio temporal (proyectos y target de cargo) se deja en el tmp del sistema.
console.log(`corpus en ${out}; temporales en ${tmp}`);
