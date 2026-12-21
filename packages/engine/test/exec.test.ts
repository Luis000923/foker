import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FokerError } from '@foker/core';
import { approveLegacyTrust, execCheck, execExitCode, LogWriter, pruneLogs, readLog } from '@foker/engine';
import { test } from 'vitest';

const node = process.execPath;
async function setup(checks: Record<string, unknown>, trusted = true) {
  const root = mkdtempSync(join(tmpdir(), 'foker-exec-'));
  const trustBaseDir = mkdtempSync(join(tmpdir(), 'foker-trust-'));
  const yaml = [
    'version: 1',
    'validation:',
    '  profiles:',
    `    default: { checks: [${Object.keys(checks).join(', ')}] }`,
    '  checks:',
    ...Object.entries(checks).map(([name, check]) => `    ${name}: ${JSON.stringify(check)}`),
  ].join('\n');
  writeFileSync(join(root, 'foker.config.yaml'), `${yaml}\n`);
  if (trusted) {
    await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  }
  return { root, trustBaseDir };
}

test('sin foker trust no ejecuta nada', async () => {
  const { root, trustBaseDir } = await setup({ t: { run: [node, '-e', 'process.exit(0)'] } }, false);
  await assert.rejects(execCheck(root, 't', { trustBaseDir }), (e: FokerError) => e.code === 'FKR-POL-010');
  assert.throws(() => lstatSync(join(root, '.foker/logs')));
});

test('solo checks definidos; secret-scan exige diff de tarea', async () => {
  const { root, trustBaseDir } = await setup({ s: { builtin: 'secret-scan' } });
  await assert.rejects(execCheck(root, 'nope', { trustBaseDir }), (e: FokerError) => e.code === 'FKR-VAL-001');
  await assert.rejects(execCheck(root, 's', { trustBaseDir }), (e: FokerError) => e.code === 'FKR-INP-001');
});

test('conserva el exit code, procesa stdout y stderr y guarda el log redactado', async () => {
  const fixture = await setup({ t: { run: [node, 's.js'] } });
  writeFileSync(
    join(fixture.root, 's.js'),
    [
      'for (let i = 0; i < 2000; i++) console.log(`progreso ${i}`);',
      // El hijo no recibe SECRETO_TOKEN (entorno filtrado); si su valor aparece en la salida, se redacta.
      'console.error("src/a.ts(3,4): error TS2322: Type mismatch with valor-super-secreto-123");',
      'process.exitCode = 3;',
    ].join('\n'),
  );
  const env = { ...process.env, SECRETO_TOKEN: 'valor-super-secreto-123' };
  const result = await execCheck(fixture.root, 't', { trustBaseDir: fixture.trustBaseDir, env });
  assert.equal(result.command.exit_code, 3);
  assert.equal(execExitCode(result), 3);
  assert.equal(result.command.status, 'fail');
  assert.equal(result.digest.lines_by_stream.stderr, 1);
  assert.equal(result.digest.lines_by_stream.stdout, 2000);
  assert.match(result.summary.text, /exit=3 fail/);
  assert.match(result.summary.text, /TS2322/);
  assert.doesNotMatch(result.summary.text, /progreso 1999/);
  const raw = readFileSync(join(fixture.root, '.foker/logs', `${result.ref}.log`), 'utf8');
  assert.doesNotMatch(raw, /valor-super-secreto-123/);
  assert.match(raw, /REDACTED/);
  assert.equal(raw.split('\n').filter(Boolean).length, 2001);
  // Los bits POSIX de permisos no existen en NTFS.
  if (process.platform !== 'win32')
    assert.equal(statSync(join(fixture.root, '.foker/logs', `${result.ref}.log`)).mode & 0o777, 0o600);
  const found = await readLog(fixture.root, result.ref, { grep: 'TS2322' });
  assert.equal(found.matched, 1);
  assert.equal(found.lines[0]?.stream, 'stderr');
});

test('éxito: resumen dentro del presupuesto y exit 0', async () => {
  const { root, trustBaseDir } = await setup({
    ok: { run: [node, '-e', 'for(let i=0;i<5000;i++)console.log(" ✓ t"+i)'] },
  });
  const result = await execCheck(root, 'ok', { trustBaseDir });
  assert.equal(execExitCode(result), 0);
  assert.ok(result.summary.tokens <= result.summary.budget_tokens, result.summary.text);
});

test('timeout: 124 y estado timeout, nunca éxito', async () => {
  const { root, trustBaseDir } = await setup({
    lento: { run: [node, '-e', 'console.log("inicio");setTimeout(()=>{},60000)'], timeout_s: 1 },
  });
  const result = await execCheck(root, 'lento', { trustBaseDir });
  assert.equal(result.command.status, 'timeout');
  assert.equal(execExitCode(result), 124);
  assert.match(result.summary.text, /^timeout timeout/m);
}, 20_000);

test('almacén: rechaza .foker/logs como enlace y ids con rutas', async () => {
  const root = mkdtempSync(join(tmpdir(), 'foker-store-'));
  const outside = mkdtempSync(join(tmpdir(), 'foker-fuera-'));
  mkdirSync(join(root, '.foker'));
  symlinkSync(outside, join(root, '.foker/logs'));
  await assert.rejects(LogWriter.create(root), (e: FokerError) => e.code === 'FKR-POL-001');
  await assert.rejects(readLog(root, '../../etc/passwd'), (e: FokerError) => e.code === 'FKR-INP-001');
  await assert.rejects(readLog(root, 'LOG-0001/../x'), (e: FokerError) => e.code === 'FKR-INP-001');
});

test('almacén: ids únicos en concurrencia, no sigue enlaces plantados y aplica retención', async () => {
  const root = mkdtempSync(join(tmpdir(), 'foker-store-'));
  const writers = await Promise.all(Array.from({ length: 20 }, () => LogWriter.create(root)));
  assert.equal(new Set(writers.map((w) => w.id)).size, 20);
  for (const w of writers) {
    await w.line('stdout', 'x'.repeat(100));
    await w.close({});
  }
  // Un enlace con el nombre del siguiente log no se sigue: se salta a otro id.
  const target = join(mkdtempSync(join(tmpdir(), 'foker-fuera-')), 'victima');
  writeFileSync(target, 'intacto');
  symlinkSync(target, join(root, '.foker/logs/LOG-0021.log'));
  const next = await LogWriter.create(root);
  assert.equal(next.id, 'LOG-0022');
  await next.close({});
  assert.equal(readFileSync(target, 'utf8'), 'intacto');
  const removed = await pruneLogs(root, 'LOG-0022', { maxLogs: 5, maxTotalBytes: 1e9, maxLogBytes: 1e9 });
  assert.equal(removed.length, 17); // 21 + LOG-0022 (el enlace plantado cuenta y se borra sin seguirlo)
  assert.ok(!removed.includes('LOG-0022'));
});

test('almacén: tope por log cuenta lo descartado', async () => {
  const root = mkdtempSync(join(tmpdir(), 'foker-store-'));
  const w = await LogWriter.create(root, { maxLogs: 10, maxTotalBytes: 1e9, maxLogBytes: 1000 });
  for (let i = 0; i < 100; i++) await w.line('stdout', 'y'.repeat(50));
  await w.close({});
  assert.ok(w.truncatedBytes > 0);
  assert.ok(statSync(join(root, '.foker/logs', `${w.id}.log`)).size <= 1000);
});

const noisy = 'for (let i = 0; i < 400; i++) console.log(`src/f${i}.ts(1,1): error TS${1000 + i}: failure ${i}`);\n';

test('maxBudgetTokens caps a passing summary and measures the uncapped render', async () => {
  const { root, trustBaseDir } = await setup({ audit: { run: [node, 's.js'] } });
  writeFileSync(join(root, 's.js'), noisy);
  const plain = await execCheck(root, 'audit', { trustBaseDir });
  const capped = await execCheck(root, 'audit', { trustBaseDir, maxBudgetTokens: 800 });
  assert.equal(plain.summary.budget_tokens, 2000);
  assert.equal(capped.summary.budget_tokens, 800);
  assert.equal(capped.summary.budget_uncapped_tokens, 2000);
  assert.equal(capped.summary.uncapped_summary_tokens, plain.summary.tokens);
  assert.ok(capped.summary.tokens < (capped.summary.uncapped_summary_tokens as number));
  assert.equal(capped.summary.cap_skipped, undefined);
});

test('maxBudgetTokens never caps a failed command nor a log that dropped bytes', async () => {
  const { root, trustBaseDir } = await setup({ audit: { run: [node, 's.js'] } });
  writeFileSync(join(root, 's.js'), `${noisy}process.exitCode = 2;\n`);
  const failed = await execCheck(root, 'audit', { trustBaseDir, maxBudgetTokens: 800 });
  assert.equal(failed.summary.budget_tokens, 2000);
  assert.equal(failed.summary.cap_skipped, 'command_not_passed');
  assert.equal(failed.summary.budget_uncapped_tokens, undefined);

  writeFileSync(join(root, 's.js'), noisy);
  const truncated = await execCheck(root, 'audit', {
    trustBaseDir,
    maxBudgetTokens: 800,
    limits: { maxLogs: 200, maxTotalBytes: 200 * 1024 * 1024, maxLogBytes: 2048 },
  });
  assert.ok(truncated.log.dropped_bytes > 0);
  assert.equal(truncated.summary.budget_tokens, 2000);
  assert.equal(truncated.summary.cap_skipped, 'log_truncated');

  const explicit = await execCheck(root, 'audit', { trustBaseDir, budgetTokens: 1900, maxBudgetTokens: 800 });
  assert.equal(explicit.summary.budget_tokens, 1900);
});
